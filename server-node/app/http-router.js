import fs from 'node:fs';
import path from 'node:path';
import KoaRouter from '@koa/router';
import { koaBody } from 'koa-body';
import koaWebsocket from 'koa-websocket';

import config from './config.js';
import messageQueue from './message.js';
import {
    UploadedFile,
    uploadFileMap,
    storageFolder,
} from './uploaded-file.js';
import {
    writeJSON,
    wsBoardcast,
    createThumbnail,
} from './util.js';
import {createAuthService} from './auth.js';

const historyPath = config.server.historyFile || path.join(process.cwd(), 'history.json');
const authService = createAuthService(config.server);

let saveHistoryPromise = Promise.resolve();
const saveHistory = () => {
    saveHistoryPromise = saveHistoryPromise.then(() => fs.promises.writeFile(historyPath, JSON.stringify({
        file: Array.from(uploadFileMap.values()).filter(e => e.expireTime > Date.now() / 1e3).map(e => ({
            name: e.name,
            uuid: e.uuid,
            size: e.size,
            uploadTime: e.uploadTime,
            expireTime: e.expireTime,
        })),
        receive: messageQueue.queue.filter(e => e.event === 'receive').filter(e => e.data.type !== 'file' || e.data.expire > Date.now() / 1e3).map(e => e.data),
    }))).catch(error => {
        console.error(new Date().toISOString(), '-', `Failed to save history to ${historyPath}:`, error);
    });
    return saveHistoryPromise;
};

/**
 * Messages pushed out of the bounded queue can no longer be replayed, so tell the
 * connected clients to drop them instead of leaving every tab with its own stale
 * copy of the history.
 * @param {koaWebsocket.App<Koa.DefaultState, Koa.DefaultContext>} app
 * @param {Array} evicted
 */
const broadcastRevoked = (app, evicted) => evicted.forEach(item => wsBoardcast(
    app.ws,
    JSON.stringify({
        event: 'revoke',
        data: {
            id: item.data.id,
            room: item.data.room,
        },
    }),
    item.data.room,
));

/** @type {import('koa').Middleware} */
const authMiddleware = async (ctx, next) => {
    if (!authService.isRequestAuthenticated(ctx)) {
        ctx.status = 403;
        const remoteAddress = ctx.request.header['x-real-ip']
            ?? ctx.request.header['x-forwarded-for']?.split(',').pop()?.trim()
            ?? ctx.req.socket.remoteAddress;
        console.log(new Date().toISOString(), '-', remoteAddress, 'authentication failed');
        return;
    }
    await next();
};

const router = new KoaRouter({
    prefix: config.server.prefix,
});

router.post(
    '/auth',
    koaBody({
        multipart: false,
        urlencoded: false,
        text: false,
        json: true,
        jsonLimit: 1024,
    }),
    async ctx => {
        const body = ctx.request.body;
        if (
            !config.server.auth ||
            !body ||
            typeof body.password !== 'string' ||
            !body.password ||
            !authService.isAllowedRememberDays(body.rememberDays)
        ) {
            return writeJSON(ctx, 400, {}, '无效的认证参数');
        }

        const client = ctx.request.ip;
        const retryAfter = authService.getRetryAfter(client);
        if (retryAfter) {
            ctx.set('Retry-After', retryAfter.toString());
            return writeJSON(ctx, 429, {}, '认证尝试次数过多，请稍后重试');
        }

        if (!authService.matchesCredential(body.password)) {
            authService.recordFailure(client);
            console.log(new Date().toISOString(), '-', client, 'authentication failed');
            return writeJSON(ctx, 403, {}, '密码错误');
        }

        authService.clearFailures(client);
        authService.setCookie(ctx, body.rememberDays);
        writeJSON(ctx);
    },
);

router.delete('/auth', async ctx => {
    authService.clearCookie(ctx);
    writeJSON(ctx);
});

router.get('/server', async ctx => {
    ctx.body = {
        'server': `ws://${ctx.request.host}${config.server.prefix}/push`,
        'auth': !!config.server.auth,
        'authenticated': authService.isRequestAuthenticated(ctx),
    };
});

router.post(
    '/text',
    authMiddleware,
    koaBody({
        multipart: false,
        urlencoded: false,
        text: true,
        json: false,
        textLimit: 1048576,
    }),
    async ctx => {
        /** @type {String} */
        let body = ctx.request.body;
        if (body.length > config.text.limit) {
            writeJSON(ctx, 400, {}, `文本长度不能超过 ${config.text.limit} 字`);
            return;
        }
        body = body
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll('\'', '&#039;');
        const message = {
            event: 'receive',
            data: {
                id: messageQueue.counter,
                type: 'text',
                room: ctx.query.room || '',
                content: body,
            },
        };
        const evicted = messageQueue.enqueue(message);
        /** @type {koaWebsocket.App<Koa.DefaultState, Koa.DefaultContext>} */
        const app = ctx.app;
        wsBoardcast(app.ws, JSON.stringify(message), ctx.query.room || '');
        broadcastRevoked(app, evicted);
        writeJSON(ctx, 200, {
            url: `${ctx.request.protocol}://${ctx.request.host}${config.server.prefix}/content/${message.data.id}${ctx.query.room ? `?room=${encodeURIComponent(ctx.query.room)}` : ''}`,
        });
        saveHistory();
    }
);

router.delete('/revoke/:id(\\d+)', authMiddleware, async ctx => {
    const id = parseInt(ctx.params.id);
    const room = ctx.query.room || '';
    const index = messageQueue.queue.findIndex(e => e.data.id === id && e.data.room === room);
    if (index === -1) {
        return writeJSON(ctx, 400, {}, '不存在的消息 ID');
    }
    messageQueue.queue.splice(index, 1);
    /** @type {koaWebsocket.App<Koa.DefaultState, Koa.DefaultContext>} */
    const app = ctx.app;
    wsBoardcast(
        app.ws,
        JSON.stringify({
            event: 'revoke',
            data: {
                id,
                room,
            },
        }),
        room,
    );
    writeJSON(ctx);
    saveHistory();
});

router.delete('/revoke/all', authMiddleware, async ctx => {
    const revoked = messageQueue.queue.filter(e => e.data.room === (ctx.query.room || ''));
    messageQueue.queue = messageQueue.queue.filter(e => e.data.room !== (ctx.query.room || ''));
    /** @type {koaWebsocket.App<Koa.DefaultState, Koa.DefaultContext>} */
    const app = ctx.app;
    revoked.forEach(e => wsBoardcast(
        app.ws,
        JSON.stringify({
            event: 'revoke',
            data: {
                id: e.data.id,
                room: ctx.query.room || '',
            },
        }),
        ctx.query.room || '',
    ));
    writeJSON(ctx);
    saveHistory();
});

router.post(
    '/upload',
    authMiddleware,
    koaBody({
        multipart: true,
        urlencoded: false,
        text: false,
        json: false,
        formLimit: config.file.limit,
        formidable: {
            maxFields: 1,
            multiples: false,
        },
    }),
    async ctx => {
        try {
            const formfile = ctx.request.files.file;
            if (!formfile) throw new Error('没有上传的文件');
            const file = new UploadedFile(formfile.originalFilename);
            uploadFileMap.set(file.uuid, file);
            file.size = formfile.size;
            await fs.promises.copyFile(formfile.filepath, file.path);
            await fs.promises.unlink(formfile.filepath);
            await file.finish();

            const message = {
                event: 'receive',
                data: {
                    id: -1, // 在生成缩略图之后进队列之前再设定
                    type: 'file',
                    room: ctx.query.room || '',
                    name: file.name,
                    size: file.size,
                    cache: file.uuid,
                    expire: file.expireTime,
                },
            };
            if (file.size <= 33554432) {
                try {
                    message.data.thumbnail = await createThumbnail(file.path);
                } catch {}
            }
            message.data.id = messageQueue.counter;
            const evicted = messageQueue.enqueue(message);

            /** @type {koaWebsocket.App<Koa.DefaultState, Koa.DefaultContext>} */
            const app = ctx.app;
            wsBoardcast(app.ws, JSON.stringify(message), ctx.query.room || '');
            broadcastRevoked(app, evicted);
            writeJSON(ctx, 200, {
                url: `${ctx.request.protocol}://${ctx.request.host}${config.server.prefix}/content/${message.data.id}${ctx.query.room ? `?room=${encodeURIComponent(ctx.query.room)}` : ''}`,
            });
            saveHistory();
        } catch (error) {
            writeJSON(ctx, 400, error.message || error);
        }
    }
);

router.post(
    '/upload/chunk',
    authMiddleware,
    koaBody({
        multipart: false,
        urlencoded: false,
        text: true,
        json: false,
        textLimit: 1024,
    }),
    async ctx => {
        /** @type {String} */
        const filename = ctx.request.body;
        const file = new UploadedFile(filename);
        uploadFileMap.set(file.uuid, file);
        writeJSON(ctx, 200, {
            uuid: file.uuid,
        });
    }
);

router.post('/upload/chunk/:uuid([0-9a-f]{32})', authMiddleware, async ctx => {
    try {
        const file = uploadFileMap.get(ctx.params.uuid);
        if (!file) {
            throw new Error('无效的 UUID');
        }
        const data = await new Promise((resolve, reject) => {
            let data = Buffer.alloc(0);
            ctx.req.on('data', chunk => data = Buffer.concat([data, chunk]));
            ctx.req.on('error', error => reject(error));
            ctx.req.on('end', () => resolve(data));
        });
        await file.write(data);
        writeJSON(ctx);
    } catch (error) {
        writeJSON(ctx, 400, error.message || error);
    }
});

router.post('/upload/finish/:uuid([0-9a-f]{32})', authMiddleware, async ctx => {
    try {
        const file = uploadFileMap.get(ctx.params.uuid);
        if (!file) {
            throw new Error('无效的 UUID');
        }
        await file.finish();

        const message = {
            event: 'receive',
            data: {
                id: -1, // 在生成缩略图之后进队列之前再设定
                type: 'file',
                room: ctx.query.room || '',
                name: file.name,
                size: file.size,
                cache: file.uuid,
                expire: file.expireTime,
            },
        };
        if (file.size <= 33554432) {
            try {
                message.data.thumbnail = await createThumbnail(file.path);
            } catch {}
        }
        message.data.id = messageQueue.counter;
        const evicted = messageQueue.enqueue(message);

        /** @type {koaWebsocket.App<Koa.DefaultState, Koa.DefaultContext>} */
        const app = ctx.app;
        wsBoardcast(app.ws, JSON.stringify(message), ctx.query.room || '');
        broadcastRevoked(app, evicted);
        writeJSON(ctx, 200, {
            url: `${ctx.request.protocol}://${ctx.request.host}${config.server.prefix}/content/${message.data.id}${ctx.query.room ? `?room=${encodeURIComponent(ctx.query.room)}` : ''}`,
        });
        saveHistory();
    } catch (error) {
        writeJSON(ctx, 400, error.message || error);
    }
});

router.get(['/file/:uuid([0-9a-f]{32})', '/file/:uuid([0-9a-f]{32})/:filename'], async ctx => {
    const file = uploadFileMap.get(ctx.params.uuid);
    if (!file || Date.now() / 1000 > file.expireTime || !fs.existsSync(file.path)) {
        return ctx.status = 404;
    }
    ctx.attachment(file.name, {type: 'inline'});
    const fileSize = (await fs.promises.stat(file.path)).size;
    // https://github.com/xtx1130/koa-partial-content/blob/master/index.js
    if (ctx.header.range && file.name.match(/\.(mp3|mp4|flv|webm|ogv|mpg|mpg|wav|ogg|opus|m4a|flac)$/gi)) {
        try {
            const m = /^bytes=(\d+)-(\d*)$/.exec(ctx.request.header.range || 'bytes=0-');
            if (!m) throw new Error;
            const rangeStart = parseInt(m[1]);
            const rangeEnd = parseInt(m[2] || (fileSize - 1));
            ctx.set('Accept-Range', 'bytes');
            if (rangeEnd > fileSize - 1 || rangeEnd > fileSize - 1) {
                throw new Error;
            } else {
                ctx.status = 206;
                ctx.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${fileSize}`);
                await new Promise(resolve => {
                    const rs = fs.createReadStream(file.path, {
                        start: rangeStart,
                        end: rangeEnd,
                    });
                    rs.on('open', () => rs.pipe(ctx.res));
                    rs.on('end', resolve);
                    rs.on('error', () => resolve(ctx.throw(500)));
                });
            }
        } catch (err) {
            ctx.throw(416);
            ctx.set('Content-Range', `bytes */${fileSize}`);
        }
    } else {
        ctx.body = fs.createReadStream(file.path);
    }
});

router.delete('/file/:uuid([0-9a-f]{32})', authMiddleware, async ctx => {
    const file = uploadFileMap.get(ctx.params.uuid);
    if (!file) {
        return writeJSON(ctx, 404);
    }
    file.remove();
    uploadFileMap.delete(ctx.params.uuid);
    writeJSON(ctx);
    saveHistory();
});

router.get('/content/:id([0-9]+)', authMiddleware, async ctx => {
    const message = messageQueue.queue.find(e => (
        e.event === 'receive' &&
        e.data.room === (ctx.query.room || '') &&
        e.data.id === parseInt(ctx.params.id)
    ));
    if (!message) return ctx.status = 404;
    switch (message.data.type) {
        case 'text':
            ctx.header['Content-Type'] = 'text/plain';
            ctx.body = message.data.content
                .replaceAll('&amp;', '&')
                .replaceAll('&lt;', '<')
                .replaceAll('&gt;', '>')
                .replaceAll('&quot;', '"')
                .replaceAll('&#039;', '\'');
            break;
        case 'file':
            ctx.redirect(`${ctx.request.protocol}://${ctx.request.host}${config.server.prefix}/file/${message.data.cache}/${encodeURIComponent(message.data.name)}`);
            break;
    }
});

if (fs.existsSync(historyPath)) {
    /**
     * @type {{
     *  file: {
     *      name: String,
     *      uuid: String,
     *      size: Number,
     *      uploadTime: Number,
     *      expireTime: Number,
     *  }[],
     *  receive: ({
     *      type: 'text',
     *      room: String,
     *      content: String,
     *  }|{
     *      type: 'file',
     *      room: String,
     *      name: String,
     *      size: Number,
     *      cache: String,
     *      expire: Number,
     *  })[],
     * }}
     */
    const history = JSON.parse(fs.readFileSync(historyPath, {encoding: 'utf-8'}));
    const currentTime = Math.round(Date.now() / 1000);
    history.file.forEach(e => {
        if (!fs.existsSync(path.join(storageFolder, e.uuid))) return;
        if (e.expireTime < currentTime) return fs.rmSync(path.join(storageFolder, e.uuid));
        const f = new UploadedFile(e.name);
        f.uuid = e.uuid;
        f.path = path.join(storageFolder, f.uuid);
        f.size = e.size;
        f.uploadTime = e.uploadTime;
        f.expireTime = e.expireTime;
        uploadFileMap.set(e.uuid, f);
    });
    history.receive.forEach(e => {
        if (e.type === 'file' && !uploadFileMap.has(e.cache)) return;
        messageQueue.enqueue({
            event: 'receive',
            data: {
                ...e,
                id: messageQueue.counter,
            },
        });
    });
}

export default router;
