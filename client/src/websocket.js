const {
    AUTH_REMEMBER_OPTIONS,
    createLoginPayload,
} = require('./auth');
const receivedBounds = require('./received');

// Fallback for servers that do not report their queue size (pre-0.3) or report a
// nonsensical one. Keeps the list bounded without truncating normal deployments.
const DEFAULT_RECEIVED_LIMIT = 100;

// A connection that stays up this long is considered healthy, which resets the
// backoff. Shorter-lived connections keep counting towards the attempt limit.
const HEALTHY_CONNECTION_MS = 10000;
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;
const RECONNECT_MAX_ATTEMPTS = 5;
const SOCKET_KEEPALIVE_MS = 30000;
const SOCKET_OPEN_TIMEOUT = 15000;

// A reconnect that finishes faster than this shows no toast at all. Reconnecting
// silently keeps the snackbar queue (and its detached DOM) from growing once per
// dropped connection.
const CONNECTING_FEEDBACK_DELAY = 1500;

export default {
    data() {
        return {
            websocket: null,
            websocketConnecting: false,
            authCode: '',
            authCodeDialog: false,
            authRemember: false,
            authRememberDays: 7,
            authRememberOptions: AUTH_REMEMBER_OPTIONS,
            authSubmitting: false,
            serverRequiresAuth: false,
            room: this.$router.currentRoute.query.room || '',
            roomInput: '',
            roomDialog: false,
            retry: 0,
            reconnectTimer: null,
            healthyTimer: null,
            connectingToastTimer: null,
            connectingToastShown: false,
            event: {
                receive: data => {
                    this.$root.received.unshift(data);
                    this.trimReceived();
                },
                receiveMulti: data => {
                    // The server sends its queue oldest-first; the list is newest-first.
                    // The snapshot is authoritative, so replace instead of prepending.
                    this.$root.received = Array.from(data).reverse();
                    this.trimReceived();
                },
                revoke: data => {
                    let index = this.$root.received.findIndex(e => e.id === data.id);
                    if (index === -1) return;
                    this.$root.received.splice(index, 1);
                },
                config: data => {
                    this.$root.config = data;
                    console.log(
                        `%c LanClip ${data.version} %c https://github.com/handy-sun/lanclip `,
                        'color:#fff;background-color:#1e88e5',
                        'color:#fff;background-color:#64b5f6'
                    );
                },
                connect: data => {
                    this.$root.device.push(data);
                },
                disconnect: data => {
                    let index = this.$root.device.findIndex(e => e.id === data.id);
                    if (index === -1) return;
                    this.$root.device.splice(index, 1);
                },
                forbidden: () => {
                    this.handleForbidden();
                },
            },
        };
    },
    watch: {
        room() {
            this.disconnect();
            this.connect();
        },
    },
    methods: {
        /**
         * The server drops messages past `server.history` from its queue without
         * telling connected clients, so a long-lived tab would otherwise keep every
         * message it ever saw. Mirror the server bound on this side.
         * @returns {Number}
         */
        receivedLimit() {
            return receivedBounds.resolveReceivedLimit(
                this.$root.config && this.$root.config.history,
                DEFAULT_RECEIVED_LIMIT,
            );
        },
        trimReceived() {
            receivedBounds.trimReceived(this.$root.received, this.receivedLimit());
        },
        clearReconnect() {
            if (this.reconnectTimer) {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
            }
        },
        /**
         * @param {WebSocket} [websocket]
         */
        closeSocket(websocket = this.websocket) {
            if (!websocket) return;
            if (this.websocket === websocket) {
                this.websocket = null;
            }
            // Detach first: a late close event must not trigger another reconnect.
            websocket.onclose = () => {};
            websocket.onmessage = null;
            clearInterval(websocket.interval);
            try {
                websocket.close();
            } catch {}
        },
        /**
         * @param {String|URL} url
         * @returns {Promise<WebSocket>}
         */
        openSocket(url) {
            return new Promise((resolve, reject) => {
                const websocket = new WebSocket(url);
                const timer = setTimeout(() => {
                    // Without a timeout, a handshake that never settles would pin
                    // websocketConnecting and the page could never retry.
                    try {
                        websocket.close();
                    } catch {}
                    reject(new Error('WebSocket handshake timed out'));
                }, SOCKET_OPEN_TIMEOUT);
                websocket.onopen = () => {
                    clearTimeout(timer);
                    resolve(websocket);
                };
                websocket.onerror = error => {
                    clearTimeout(timer);
                    try {
                        websocket.close();
                    } catch {}
                    reject(error);
                };
            });
        },
        /**
         * Drop the toast queue and whatever snackbar element is still on screen,
         * e.g. a give-up notice the user has recovered from.
         */
        dismissToasts() {
            this.$toast.clearQueue();
            const current = this.$toast.getCmp();
            if (current) {
                current.close();
            }
            this.pruneToasts();
        },
        /**
         * @param {String} message
         * @param {Object} [options]
         */
        showToast(message, options = {}) {
            this.$toast(message, options);
            // The plugin swaps toasts after the current one closes on nextTick, so
            // the leftover element only exists once that flush has happened.
            this.$nextTick(this.pruneToasts);
            // ...and the toast shown now becomes a leftover once it auto-dismisses.
            const timeout = options.timeout === undefined ? 3000 : Number(options.timeout);
            if (Number.isFinite(timeout) && timeout >= 0) {
                setTimeout(this.pruneToasts, timeout + 500);
            }
        },
        /**
         * vuetify-toast-snackbar tears its component down with `$destroy()`, which
         * does not detach the snackbar element from <body>: every toast leaves an
         * element behind. Drop everything that is not the toast in use.
         */
        pruneToasts() {
            if (typeof document === 'undefined' || typeof this.$toast.getCmp !== 'function') return;
            const current = this.$toast.getCmp();
            const currentEl = current && current.$el;
            document.querySelectorAll('.vts').forEach(el => {
                if (el !== currentEl) {
                    el.remove();
                }
            });
        },
        scheduleConnectingFeedback() {
            this.clearConnectingFeedback();
            // Snapshot the attempt number: this.retry moves on while the timer runs.
            const attempt = this.retry;
            this.connectingToastTimer = setTimeout(() => {
                this.connectingToastTimer = null;
                this.connectingToastShown = true;
                this.showToast(attempt
                    ? `未能连接到服务器，正在尝试第 ${attempt} 次重连……`
                    : '正在连接服务器……', {
                    showClose: false,
                    dismissable: false,
                    timeout: -1,
                });
            }, CONNECTING_FEEDBACK_DELAY);
        },
        clearConnectingFeedback() {
            if (this.connectingToastTimer) {
                clearTimeout(this.connectingToastTimer);
                this.connectingToastTimer = null;
            }
        },
        scheduleReconnect() {
            if (this.reconnectTimer) return;
            if (this.retry >= RECONNECT_MAX_ATTEMPTS) {
                this.clearConnectingFeedback();
                this.showToast('连接服务器失败，请点击工具栏上的“连接”图标重试', {
                    color: 'error',
                    showClose: false,
                    dismissable: false,
                    timeout: -1,
                });
                return;
            }
            const delay = Math.min(RECONNECT_BASE_DELAY * 2 ** this.retry, RECONNECT_MAX_DELAY);
            this.retry += 1;
            // Only speaks up if the outage outlasts the feedback delay, so a quick
            // blip stays silent and creates no snackbar.
            this.scheduleConnectingFeedback();
            this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                this.connect();
            }, delay);
        },
        async connect() {
            if (this.websocketConnecting) return;
            this.websocketConnecting = true;
            this.clearReconnect();
            this.closeSocket();
            this.scheduleConnectingFeedback();
            try {
                const response = await this.$http.get('server');
                this.serverRequiresAuth = response.data.auth;
                if (response.data.auth && !response.data.authenticated) {
                    this.authCodeDialog = true;
                    this.websocketConnecting = false;
                    return;
                }

                const wsUrl = new URL(response.data.server);
                wsUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
                wsUrl.port = location.port;
                wsUrl.searchParams.set('room', this.room);
                const ws = await this.openSocket(wsUrl);
                this.websocketConnecting = false;
                this.clearConnectingFeedback();
                this.pruneToasts();
                this.received = [];
                if (this.connectingToastShown) {
                    this.connectingToastShown = false;
                    this.showToast('连接服务器成功');
                } else {
                    // Drop anything left over, e.g. a give-up toast from an earlier
                    // outage that the user has now recovered from.
                    this.dismissToasts();
                }
                // Only clear the backoff once the connection proves stable, so a
                // connect/drop loop cannot reconnect forever at a fixed cadence.
                clearTimeout(this.healthyTimer);
                this.healthyTimer = setTimeout(() => {
                    this.healthyTimer = null;
                    this.retry = 0;
                }, HEALTHY_CONNECTION_MS);
                ws.interval = setInterval(() => {ws.send('')}, SOCKET_KEEPALIVE_MS);
                ws.onclose = () => {
                    clearInterval(ws.interval);
                    this.failure(ws);
                };
                ws.onmessage = e => {
                    try {
                        let parsed = JSON.parse(e.data);
                        (this.event[parsed.event] || (() => {}))(parsed.data);
                    } catch {}
                };
                this.websocket = ws;
            } catch {
                this.websocketConnecting = false;
                this.failure();
            }
        },
        async login() {
            if (!this.authCode || this.authSubmitting) return;
            this.authSubmitting = true;
            try {
                await this.$http.post('auth', createLoginPayload(
                    this.authCode,
                    this.authRemember,
                    this.authRememberDays,
                ));
                this.authCode = '';
                this.authCodeDialog = false;
                this.retry = 0;
                await this.connect();
            } catch (error) {
                const status = error.response && error.response.status;
                if (status === 403) {
                    this.$toast.error('密码错误');
                } else if (status === 429) {
                    this.$toast.error('认证尝试次数过多，请稍后重试');
                } else if (error.response && error.response.data.msg) {
                    this.$toast.error(`认证失败：${error.response.data.msg}`);
                } else {
                    this.$toast.error('认证失败');
                }
            } finally {
                this.authSubmitting = false;
            }
        },
        async logout() {
            try {
                await this.$http.delete('auth');
                this.disconnect();
                this.authCode = '';
                this.authRemember = false;
                this.authRememberDays = 7;
                this.authCodeDialog = true;
                this.$toast('已退出认证');
            } catch {
                this.$toast.error('退出认证失败');
            }
        },
        async handleForbidden() {
            try {
                await this.$http.delete('auth');
            } catch {}
            this.disconnect();
            this.authCode = '';
            this.authCodeDialog = true;
        },
        disconnect() {
            this.websocketConnecting = false;
            this.clearReconnect();
            this.clearConnectingFeedback();
            this.connectingToastShown = false;
            clearTimeout(this.healthyTimer);
            this.healthyTimer = null;
            this.closeSocket();
            this.retry = 0;
            this.$root.device = [];
        },
        /**
         * @param {WebSocket} [websocket] the socket that failed, if any
         */
        failure(websocket) {
            this.closeSocket(websocket);
            this.connectingToastShown = false;
            clearTimeout(this.healthyTimer);
            this.healthyTimer = null;
            this.$root.device = [];
            this.scheduleReconnect();
        },
    },
    mounted() {
        this.connect();
    },
}
