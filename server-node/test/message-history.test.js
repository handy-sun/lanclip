import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {WebSocket} from 'ws';

const getFreePort = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
        const {port} = server.address();
        server.close(error => error ? reject(error) : resolve(port));
    });
});

const waitForServer = async base => {
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            const response = await fetch(`${base}/server`);
            if (response.ok) return;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('server did not start');
};

const waitFor = async (predicate, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('condition was not met in time');
};

test('reports the queue size and revokes messages evicted from it', async t => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lanclip-history-test-'));
    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const configPath = path.join(tempDir, 'config.json');
    const config = {
        server: {
            host: ['127.0.0.1'],
            port,
            uds: null,
            prefix: '',
            key: null,
            cert: null,
            history: 2,
            auth: false,
            historyFile: path.join(tempDir, 'history.json'),
            storageDir: path.join(tempDir, 'storage'),
        },
        text: {limit: 4096},
        file: {
            expire: 3600,
            chunk: 2097152,
            limit: 268435456,
        },
    };
    await fs.writeFile(configPath, JSON.stringify(config));

    let output = '';
    const child = spawn(process.execPath, ['main.js', configPath], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
        env: {...process.env, NO_COLOR: '1'},
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);

    /** @type {WebSocket} */
    let socket;
    const events = [];

    t.after(async () => {
        socket?.close();
        const exited = child.exitCode === null
            ? new Promise(resolve => child.once('exit', resolve))
            : Promise.resolve();
        child.kill('SIGTERM');
        await exited;
        await fs.rm(tempDir, {recursive: true, force: true});
    });

    try {
        await waitForServer(base);
        socket = new WebSocket(`ws://127.0.0.1:${port}/push?room=`);
        socket.addEventListener('message', event => events.push(JSON.parse(event.data)));
        await new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, {once: true});
            socket.addEventListener('error', reject, {once: true});
        });
        await waitFor(() => events.some(event => event.event === 'config'));
    } catch (error) {
        throw new Error(`${error.message}\n${output}`);
    }

    const configEvent = events.find(event => event.event === 'config');
    assert.equal(configEvent.data.history, config.server.history);

    const initial = events.find(event => event.event === 'receiveMulti');
    assert.deepEqual(initial.data, []);

    for (let index = 0; index < 3; index++) {
        const response = await fetch(`${base}/text`, {
            method: 'POST',
            headers: {'Content-Type': 'text/plain'},
            body: `message ${index}`,
        });
        assert.equal(response.status, 200);
    }

    await waitFor(() => events.filter(event => event.event === 'receive').length === 3);
    await waitFor(() => events.some(event => event.event === 'revoke'));

    const received = events.filter(event => event.event === 'receive').map(event => event.data.id);
    assert.deepEqual(received, [0, 1, 2]);

    const revoked = events.filter(event => event.event === 'revoke').map(event => event.data.id);
    assert.deepEqual(revoked, [0]);
});
