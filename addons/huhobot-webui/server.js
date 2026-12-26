'use strict';

/**
 * WebUI 插件的 HTTP 服务（Node 内置 http/https，无第三方依赖）。
 *
 * 安全设计：
 *  - 默认关闭；未设密码时只允许回环的“首次设置模式”，一次性令牌仅打印到控制台
 *  - 非回环监听必须有 TLS 证书/私钥，拒绝明文远程传输密码
 *  - scrypt 哈希由核心加密库保存，会话令牌仅内存、HttpOnly/SameSite=Strict/Secure
 *  - 登录限流不信任任意 X-Forwarded-For；所有写请求校验 Origin + 会话 CSRF 头
 *  - 仅通过核心 admin 服务访问脱敏配置/状态，永不返回密钥明文或密文
 *  - 静态前端外置资产 + 严格 CSP；接口响应 no-store
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const log = typeof logger !== 'undefined' ? logger : console;

const MAX_BODY_BYTES = 512 * 1024;
const SESSION_COOKIE = 'huhobot_webui';
const SESSION_IDLE_MS = 30 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const IP_MAX_FAILURES = 30;
const SETUP_TTL_MS = 30 * 60 * 1000;
const SETUP_MAX_FAILURES = 10;

// 进程内共享会话：插件重载（保存配置）不注销已登录会话；改密/注销/过期会显式失效。
const sessions = new Map(); // sha256(token) -> {username, expireAt, lastSeen, csrf}
const loginFailures = new Map(); // key -> {count, resetAt}

function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

function safeEqualHex(a, b) {
    try {
        const ba = Buffer.from(String(a), 'hex');
        const bb = Buffer.from(String(b), 'hex');
        return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
    } catch (e) { return false; }
}

function isLoopbackAddress(addr) {
    const a = String(addr || '').replace(/^::ffff:/, '');
    return a === '127.0.0.1' || a === '::1' || a.startsWith('127.');
}
function isLoopbackBind(host) {
    const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.');
}
function hostOnly(header) {
    let h = String(header || '').trim().toLowerCase();
    if (!h) return '';
    if (h.startsWith('[')) { const i = h.indexOf(']'); return i > 0 ? h.slice(0, i + 1) : h; }
    return h.split(':')[0];
}
function parseCookies(header) {
    const out = {};
    for (const part of String(header || '').split(';')) {
        const i = part.indexOf('=');
        if (i <= 0) continue;
        const k = part.slice(0, i).trim();
        if (!(k in out)) out[k] = part.slice(i + 1).trim();
    }
    return out;
}
function pruneFailures(now) {
    for (const [k, v] of loginFailures.entries()) if (!v || v.resetAt <= now) loginFailures.delete(k);
}
function isRateLimited(key, max) {
    const a = loginFailures.get(key);
    return !!(a && a.resetAt > Date.now() && a.count >= max);
}
function recordFailure(key) {
    const now = Date.now();
    const a = loginFailures.get(key);
    if (!a || a.resetAt <= now) loginFailures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    else a.count++;
    if (loginFailures.size > 5000) pruneFailures(now);
}
function hasKeyDeep(obj, dotted) {
    if (!obj || typeof obj !== 'object') return false;
    if (Object.prototype.hasOwnProperty.call(obj, dotted)) return true;
    const parts = dotted.split('.');
    let cur = obj;
    for (const p of parts) {
        if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, p)) return false;
        cur = cur[p];
    }
    return true;
}

class WebUIServer {
    /**
     * @param {object} opts {addon, config, hostView}
     */
    constructor(opts) {
        this.addon = opts.addon;
        this.config = opts.config;
        this.host = opts.hostView;
        this.admin = this.host.admin;
        this.enabled = this.config.getBool('webui.enabled', false);
        this.bindHost = String(this.config.getString('webui.host', '127.0.0.1') || '127.0.0.1').trim();
        this.port = this.config.getInt('webui.port', 8088);
        this.tlsCertPath = String(this.config.getString('webui.tls.cert', '') || '').trim();
        this.tlsKeyPath = String(this.config.getString('webui.tls.key', '') || '').trim();
        this.trustProxy = this.config.getBool('webui.trust-proxy', false);
        this.sessionHours = Math.max(1, Math.min(168, this.config.getInt('webui.session-hours', 12)));
        this.publicHosts = (this.config.getList('webui.public-hosts') || []).map((h) => String(h).trim().toLowerCase()).filter(Boolean);
        this.svr = null;
        this.running = false;
        this.retryTimer = null;
        this.retryCount = 0;
        this.cleanupTimer = null;
        this.setupTokenHash = '';
        this.setupTokenExpireAt = 0;
        this.setupTokenReason = '';
        this.assetsDir = path.join(__dirname, 'assets');
        this.allowedHostNames = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
        for (const h of [this.bindHost, ...this.publicHosts]) {
            const only = hostOnly(h);
            if (only && only !== '0.0.0.0' && only !== '::' && only !== '[::]') this.allowedHostNames.add(only);
        }
    }

    _hasPassword() { return this.admin.hasPassword('huhobot-webui', 'webui.password'); }

    _issueSetupToken(reason) {
        const token = crypto.randomBytes(24).toString('base64url');
        this.setupTokenHash = sha256hex(token);
        this.setupTokenExpireAt = Date.now() + SETUP_TTL_MS;
        this.setupTokenReason = reason || 'setup';
        return token;
    }

    _clearSetupToken() {
        this.setupTokenHash = '';
        this.setupTokenExpireAt = 0;
        this.setupTokenReason = '';
    }

    _setupActive() { return !!this.setupTokenHash && this.setupTokenExpireAt > Date.now(); }

    /** 启动 HTTP(S) 服务；安全条件不满足时拒绝启动。 */
    start() {
        if (!this.enabled) return;
        const useTls = !!(this.tlsCertPath && this.tlsKeyPath);
        const loopback = isLoopbackBind(this.bindHost);
        if (!this._hasPassword() && !loopback) {
            log.error('[HuHoBot WebUI] 未设置管理员密码时只允许监听回环地址，已拒绝在 ' + this.bindHost + ' 启动。');
            return;
        }
        if (!loopback && !useTls) {
            log.error('[HuHoBot WebUI] 非回环地址 ' + this.bindHost + ' 必须配置 webui.tls.cert / webui.tls.key（HTTPS），已拒绝启动明文服务。');
            return;
        }
        if ((this.tlsCertPath && !this.tlsKeyPath) || (!this.tlsCertPath && this.tlsKeyPath)) {
            log.error('[HuHoBot WebUI] TLS 证书与私钥必须同时配置。');
            return;
        }
        let server;
        try {
            const handler = (req, res) => {
                this._dispatch(req, res).catch((e) => {
                    log.error('[HuHoBot WebUI] 请求处理异常：' + (e && e.message || e));
                    if (!res.headersSent) this._json(res, 500, { ok: false, error: '内部错误' });
                    else try { res.end(); } catch (e2) { /* ignore */ }
                });
            };
            if (useTls) {
                const cert = fs.readFileSync(this.tlsCertPath);
                const key = fs.readFileSync(this.tlsKeyPath);
                server = https.createServer({ cert, key, minVersion: 'TLSv1.2' }, handler);
            } else {
                server = http.createServer(handler);
            }
            server.headersTimeout = 15000;
            server.requestTimeout = 30000;
            server.keepAliveTimeout = 5000;
            server.maxHeadersCount = 100;
        } catch (e) {
            log.error('[HuHoBot WebUI] 创建服务失败（检查 TLS 证书/私钥）：' + (e && e.message || e));
            return;
        }
        server.on('error', (e) => {
            this.running = false;
            this.svr = null;
            if (e && e.code === 'EADDRINUSE' && this.retryCount < 8) {
                const delay = Math.min(30000, 500 * Math.pow(2, this.retryCount++));
                log.warn('[HuHoBot WebUI] 端口 ' + this.port + ' 被占用，' + delay + 'ms 后重试…');
                this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.running) return; try { this.svr = null; } catch (e2) { /* ignore */ } this._listen(server); }, delay);
            } else {
                log.error('[HuHoBot WebUI] 服务错误：' + (e && e.message || e));
            }
        });
        this.svr = server;
        this._listen(server);
    }

    _listen(server) {
        try {
            server.listen(this.port, this.bindHost, () => {
                this.running = true;
                this.retryCount = 0;
                const scheme = this.tlsCertPath && this.tlsKeyPath ? 'https' : 'http';
                const display = (this.bindHost === '0.0.0.0' || this.bindHost === '::') ? '所有网卡' : this.bindHost;
                log.info('[HuHoBot WebUI] 已启动：' + scheme + '://' + (this.bindHost.includes(':') ? '[' + this.bindHost + ']' : this.bindHost) + ':' + this.port + '（' + display + '）');
                if (!this._hasPassword() && !this.setupTokenHash) {
                    const token = this._issueSetupToken('initial');
                    log.warn('[HuHoBot WebUI] 尚未设置管理员密码，已进入首次设置模式（仅本机回环）。30 分钟内使用下面的一次性令牌完成设置：');
                    log.warn('[HuHoBot WebUI] 一次性设置令牌：' + token);
                }
            });
        } catch (e) {
            this.running = false;
            log.error('[HuHoBot WebUI] 启动失败：' + (e && e.message || e));
        }
        if (!this.cleanupTimer) {
            this.cleanupTimer = setInterval(() => {
                const now = Date.now();
                for (const [k, s] of sessions.entries()) {
                    if (!s || s.expireAt <= now || s.lastSeen + SESSION_IDLE_MS <= now) sessions.delete(k);
                }
                pruneFailures(now);
            }, 60 * 1000);
            if (this.cleanupTimer.unref) this.cleanupTimer.unref();
        }
    }

    stop() {
        if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
        if (this.cleanupTimer) { clearInterval(this.cleanupTimer); this.cleanupTimer = null; }
        if (this.svr) {
            try { this.svr.close(); } catch (e) { /* ignore */ }
            try { if (typeof this.svr.closeIdleConnections === 'function') this.svr.closeIdleConnections(); } catch (e) { /* ignore */ }
            try { if (typeof this.svr.closeAllConnections === 'function') this.svr.closeAllConnections(); } catch (e) { /* ignore */ }
        }
        this.svr = null;
        this.running = false;
    }

    /** 控制台子命令：huhobot webui reset-password */
    consoleCommand(args) {
        const sub = String((Array.isArray(args) ? args[0] : '') || '').toLowerCase();
        if (sub === 'reset-password' || sub === 'reset') {
            sessions.clear();
            if (!this.enabled) {
                return 'WebUI 当前未启用（webui.enabled=false）。请先启用 WebUI：若尚未设置密码，启动后会在控制台打印一次性初始化令牌；已有密码可直接登录，也可启用后再执行 huhobot webui reset-password。';
            }
            const token = this._issueSetupToken('reset');
            return '全部 WebUI 会话已注销。请在 30 分钟内打开 WebUI，使用下面的一次性令牌设置新密码（至少 8 位）：\n' + token;
        }
        return '用法：huhobot webui reset-password';
    }

    // ---- HTTP 基础 ----

    _baseHeaders(req, res) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('X-XSS-Protection', '0');
        if (this._isSecure(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }

    _isSecure(req) {
        if (req.socket && req.socket.encrypted) return true;
        if (this.trustProxy && isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
            const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
            return proto === 'https';
        }
        return false;
    }

    _clientIp(req) {
        const remote = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
        if (this.trustProxy && isLoopbackAddress(remote)) {
            const xff = req.headers['x-forwarded-for'];
            if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
        }
        return remote || 'unknown';
    }

    _json(res, status, obj) {
        if (res.writableEnded) return;
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(obj));
    }

    _send(res, status, body, type, extra) {
        if (res.writableEnded) return;
        res.statusCode = status;
        res.setHeader('Content-Type', type);
        res.setHeader('Cache-Control', 'no-store');
        if (extra) for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
        res.end(body);
    }

    _readBody(req) {
        return new Promise((resolve, reject) => {
            const declared = Number(req.headers['content-length']);
            if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
                const e = new Error('请求体过大'); e.code = 'ERR_BODY_TOO_LARGE'; reject(e); req.resume(); return;
            }
            let size = 0;
            const chunks = [];
            let done = false;
            req.on('data', (c) => {
                if (done) return;
                size += c.length;
                if (size > MAX_BODY_BYTES) {
                    done = true;
                    const e = new Error('请求体过大'); e.code = 'ERR_BODY_TOO_LARGE'; reject(e); req.resume();
                    return;
                }
                chunks.push(c);
            });
            req.on('end', () => {
                if (done) return;
                done = true;
                const text = Buffer.concat(chunks).toString('utf8');
                if (!text.trim()) return resolve({});
                try {
                    const v = JSON.parse(text);
                    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
                    resolve(v);
                } catch (e) {
                    const err = new Error('JSON 解析失败'); err.code = 'ERR_BAD_JSON'; reject(err);
                }
            });
            req.on('error', () => { if (!done) { done = true; const e = new Error('请求读取失败'); e.code = 'ERR_BODY_READ'; reject(e); } });
            req.on('aborted', () => { if (!done) { done = true; reject(Object.assign(new Error('连接中断'), { code: 'ERR_ABORTED' })); } });
        });
    }

    _hostAllowed(req) {
        const only = hostOnly(req.headers.host);
        if (!only) return false;
        return this.allowedHostNames.has(only);
    }

    /** 同源校验：Origin/Referer 必须与当前 Host/协议一致；跨站 Fetch Metadata 一律拒绝。 */
    _sameOrigin(req) {
        const host = String(req.headers.host || '').toLowerCase();
        if (!host) return false;
        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
        const expectedProto = this._isSecure(req) ? 'https:' : 'http:';
        const check = (value, isOrigin) => {
            let u;
            try { u = new URL(value); } catch (e) { return false; }
            if (u.protocol !== expectedProto || u.host.toLowerCase() !== host) return false;
            if (!isOrigin && !u.pathname.startsWith('/')) return false;
            return true;
        };
        const origin = req.headers.origin;
        if (origin !== undefined) return check(String(origin), true);
        const referer = req.headers.referer;
        if (referer !== undefined) return check(String(referer), false);
        return true;
    }

    _session(req) {
        const cookies = parseCookies(req.headers.cookie);
        const token = cookies[SESSION_COOKIE];
        if (!token || token.length < 32) return null;
        const key = sha256hex(token);
        const rec = sessions.get(key);
        const now = Date.now();
        if (!rec) return null;
        if (rec.expireAt <= now || rec.lastSeen + SESSION_IDLE_MS <= now) { sessions.delete(key); return null; }
        rec.lastSeen = now;
        return { key, rec };
    }

    _cookie(value, maxAge, req) {
        return SESSION_COOKIE + '=' + value + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + maxAge + (this._isSecure(req) ? '; Secure' : '');
    }

    _csrfOk(req, session) {
        const got = req.headers['x-csrf-token'];
        return typeof got === 'string' && got.length >= 16 && this.host.security.safeEqual(got, session.rec.csrf);
    }

    // ---- 路由 ----

    async _dispatch(req, res) {
        this._baseHeaders(req, res);
        if (!this._hostAllowed(req)) { this._json(res, 421, { ok: false, error: 'Host 不在允许列表' }); return; }
        const method = String(req.method || 'GET').toUpperCase();
        let url;
        try { url = new URL(req.url || '/', 'http://localhost'); } catch (e) { this._json(res, 400, { ok: false, error: '请求地址非法' }); return; }
        const p = url.pathname;

        // 静态资源（精确匹配，不接受任意文件路径）
        if (method === 'GET' || method === 'HEAD') {
            if (p === '/' || p === '/index.html') {
                const html = fs.readFileSync(path.join(this.assetsDir, 'index.html'));
                this._send(res, 200, method === 'HEAD' ? '' : html, 'text/html; charset=utf-8', {
                    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
                });
                return;
            }
            if (p === '/assets/app.js' || p === '/assets/app.css') {
                const buf = fs.readFileSync(path.join(this.assetsDir, path.basename(p)));
                this._send(res, 200, method === 'HEAD' ? '' : buf, p.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8');
                return;
            }
            if (p === '/favicon.ico') { res.statusCode = 204; res.end(); return; }
        }

        // 公共接口
        if (method === 'GET' && p === '/api/setup-status') {
            this._json(res, 200, { ok: true, setupRequired: !this._hasPassword() || this._setupActive(), hasPassword: this._hasPassword(), setupActive: this._setupActive() });
            return;
        }
        if (method === 'POST' && (p === '/api/login' || p === '/api/setup')) {
            if (!this._sameOrigin(req)) { this._json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
            let body;
            try { body = await this._readBody(req); } catch (e) {
                this._json(res, e.code === 'ERR_BODY_TOO_LARGE' ? 413 : (e.code === 'ERR_BAD_JSON' ? 400 : 400), { ok: false, error: e.code === 'ERR_BODY_TOO_LARGE' ? '请求体过大' : '请求格式错误' });
                return;
            }
            if (p === '/api/login') this._handleLogin(req, res, body);
            else this._handleSetup(req, res, body);
            return;
        }

        // 以下全部需要登录；状态变更还要求 CSRF 头
        const session = this._session(req);
        if (!session) { this._json(res, 401, { ok: false, error: '未登录或会话已过期' }); return; }
        if (method !== 'GET' && method !== 'HEAD') {
            if (!this._sameOrigin(req)) { this._json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
            if (!this._csrfOk(req, session)) { this._json(res, 403, { ok: false, error: 'CSRF 校验失败' }); return; }
        }

        if (method === 'POST' && p === '/api/logout') {
            sessions.delete(session.key);
            res.setHeader('Set-Cookie', this._cookie('', 0, req));
            this._json(res, 200, { ok: true });
            return;
        }
        if (method === 'GET' && p === '/api/status') {
            const ov = this.admin.getOverview();
            const ai = this.addon.getService('huhobot-ai', 'ai');
            this._json(res, 200, {
                ok: true,
                overview: ov,
                ai: ai ? ai.getStatus() : null,
                tools: ai && ai.getTools ? ai.getTools() : [],
                skills: ai && ai.getSkills ? ai.getSkills() : [],
                configSchemas: this.admin.listConfigSchemas().map((s) => ({ id: s.id, title: s.title, description: s.description })),
                csrf: session.rec.csrf,
                username: session.rec.username
            });
            return;
        }
        if (method === 'GET' && p === '/api/config') {
            const id = String(url.searchParams.get('id') || 'core');
            try {
                const data = this.admin.getConfig(id);
                this._json(res, 200, { ok: true, data });
            } catch (e) { this._json(res, 404, { ok: false, error: '配置命名空间不存在' }); }
            return;
        }
        if (method === 'POST' && p === '/api/config') {
            let body;
            try { body = await this._readBody(req); } catch (e) { this._json(res, e.code === 'ERR_BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: '请求格式错误' }); return; }
            const id = String(body.id || '');
            const patch = body.patch;
            if (!id || !patch || typeof patch !== 'object' || Array.isArray(patch)) { this._json(res, 400, { ok: false, error: '缺少 id 或 patch' }); return; }
            try {
                const result = this.admin.updateConfig(id, patch);
                const pwChanged = id === 'huhobot-webui' && hasKeyDeep(patch, 'webui.password') && typeof patch['webui.password'] === 'string' && patch['webui.password'].length > 0;
                const nestedPw = patch.webui && typeof patch.webui.password === 'string' && patch.webui.password.length > 0;
                const userChanged = id === 'huhobot-webui' && hasKeyDeep(patch, 'webui.username');
                if (pwChanged || nestedPw || userChanged) sessions.clear();
                this._json(res, 200, { ok: true, data: result, reloading: true, reloginRequired: !!(pwChanged || nestedPw || userChanged) });
                setTimeout(() => {
                    try { this.admin.reload(id); } catch (e) { log.error('[HuHoBot WebUI] 配置已保存但重载失败：' + (e && e.message || e)); }
                }, 120);
            } catch (e) {
                const code = e && e.code;
                const status = code === 'ERR_CONFIG_UNKNOWN' ? 404 : 400;
                this._json(res, status, { ok: false, error: (e && e.message || '保存失败') });
            }
            return;
        }
        if (method === 'POST' && p === '/api/chat') {
            const ai = this.addon.getService('huhobot-ai', 'ai');
            if (!ai) { this._json(res, 404, { ok: false, error: '未安装/未加载 AI 插件' }); return; }
            if (!ai.isEnabled()) { this._json(res, 400, { ok: false, error: 'AI 未启用或接口配置无效' }); return; }
            let body;
            try { body = await this._readBody(req); } catch (e) { this._json(res, 400, { ok: false, error: '请求格式错误' }); return; }
            const messages = Array.isArray(body.messages) ? body.messages.slice(-20) : [];
            try {
                const reply = await ai.testChat(messages, { source: 'webui', username: session.rec.username, admin: true }, { allowTools: body.allowTools === true });
                this._json(res, 200, { ok: true, reply });
            } catch (e) {
                this._json(res, 502, { ok: false, error: (e && e.message || 'AI 调用失败').slice(0, 300) });
            }
            return;
        }
        if (method === 'GET' && p === '/api/addons') {
            this._json(res, 200, Object.assign({ ok: true }, this.admin.listAddons()));
            return;
        }
        if (method === 'GET' && p === '/api/center/list') {
            const st = this.admin.center.state();
            if (!st.enabled) { this._json(res, 400, { ok: false, error: '插件中心已关闭（addon-center.enabled=false）' }); return; }
            try {
                let plugins = await this.admin.center.list(url.searchParams.get('search') || '');
                if (st.filterLse) plugins = plugins.filter((x) => /LSE|LLSE|NODE/i.test(String(x.server_type || x.serverType || '')) || !String(x.server_type || x.serverType || '').trim());
                const installed = this.admin.listAddons().installed || [];
                const norm = (s) => String(s || '').toLowerCase().replace(/[\s_\-]+/g, '');
                plugins = plugins.map((p) => {
                    const hit = installed.find((it) => norm(it.name) === norm(p.name) || norm(it.id) === norm(p.id));
                    return Object.assign({}, p, { installed: !!hit, updateAvailable: !!(hit && String(p.version || '') !== String(hit.version || '')) });
                });
                this._json(res, 200, { ok: true, plugins });
            } catch (e) { this._json(res, 502, { ok: false, error: '查询插件中心失败：' + (e && e.message || e) }); }
            return;
        }
        if (method === 'POST' && (p === '/api/center/install' || p === '/api/center/uninstall')) {
            let body;
            try { body = await this._readBody(req); } catch (e) { this._json(res, 400, { ok: false, error: '请求格式错误' }); return; }
            try {
                if (p.endsWith('/install')) {
                    if (!body.id) { this._json(res, 400, { ok: false, error: '缺少插件 ID' }); return; }
                    const r = await this.admin.center.install(String(body.id), body.force === true);
                    this._json(res, 200, Object.assign({ ok: true }, r));
                } else {
                    if (!body.name) { this._json(res, 400, { ok: false, error: '缺少插件名称' }); return; }
                    const r = this.admin.center.uninstall(String(body.name));
                    this._json(res, r.ok ? 200 : 404, r.ok ? { ok: true, ...r } : { ok: false, error: r.error || '卸载失败' });
                }
            } catch (e) {
                const status = e && e.code === 'EEXIST' ? 409 : (e && e.code === 'ERR_NOT_LSE' ? 400 : 500);
                this._json(res, status, { ok: false, error: (e && e.message || '操作失败') });
            }
            return;
        }
        if (method === 'POST' && p === '/api/qr/start') {
            try { const r = await this.admin.qr.start(); this._json(res, r.ok ? 200 : 502, r); }
            catch (e) { this._json(res, 500, { ok: false, error: '启动扫码失败' }); }
            return;
        }
        if (method === 'GET' && p === '/api/qr/status') { this._json(res, 200, this.admin.qr.status()); return; }
        if (method === 'POST' && p === '/api/qr/cancel') { const ok = this.admin.qr.cancel(); this._json(res, 200, { ok: true, cancelled: !!ok }); return; }

        this._json(res, 404, { ok: false, error: 'Not Found' });
    }

    _handleLogin(req, res, body) {
        const ip = this._clientIp(req);
        const username = typeof body.username === 'string' ? body.username.slice(0, 128) : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const userKey = 'login|' + ip + '|' + username;
        const ipKey = 'login-ip|' + ip;
        if (isRateLimited(userKey, LOGIN_MAX_FAILURES) || isRateLimited(ipKey, IP_MAX_FAILURES)) {
            this._json(res, 429, { ok: false, error: '登录尝试过于频繁，请稍后再试' });
            return;
        }
        if (!this._hasPassword()) { this._json(res, 409, { ok: false, error: '尚未设置管理员密码，请使用控制台一次性令牌完成首次设置' }); return; }
        const redacted = this.admin.getConfig('huhobot-webui');
        const expectedUser = String(redacted.config && redacted.config.webui && redacted.config.webui.username || 'admin');
        // 无论用户名是否正确都执行一次 scrypt 校验，降低枚举差异
        const passOk = this.admin.verifyPassword('huhobot-webui', 'webui.password', password);
        const userOk = this.host.security.safeEqual(username, expectedUser);
        if (passOk && userOk) {
            loginFailures.delete(userKey);
            const now = Date.now();
            for (const [k, s] of sessions.entries()) if (!s || s.expireAt <= now || s.lastSeen + SESSION_IDLE_MS <= now) sessions.delete(k);
            if (sessions.size >= 200) { this._json(res, 503, { ok: false, error: '登录会话过多，请稍后再试' }); return; }
            const token = crypto.randomBytes(32).toString('base64url');
            const csrf = crypto.randomBytes(24).toString('base64url');
            const maxAgeSec = this.sessionHours * 3600;
            sessions.set(sha256hex(token), { username: expectedUser, expireAt: now + maxAgeSec * 1000, lastSeen: now, csrf });
            res.setHeader('Set-Cookie', this._cookie(token, maxAgeSec, req));
            this._json(res, 200, { ok: true, csrf, username: expectedUser });
        } else {
            recordFailure(userKey); recordFailure(ipKey);
            this._json(res, 401, { ok: false, error: '用户名或密码错误' });
        }
    }

    _handleSetup(req, res, body) {
        const ip = this._clientIp(req);
        const key = 'setup|' + ip;
        if (isRateLimited(key, SETUP_MAX_FAILURES)) { this._json(res, 429, { ok: false, error: '尝试过于频繁，请稍后再试' }); return; }
        if (!this._setupActive()) { this._json(res, 403, { ok: false, error: '没有有效的一次性设置令牌；请在控制台执行 huhobot webui reset-password' }); return; }
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        if (!safeEqualHex(sha256hex(token), this.setupTokenHash)) {
            recordFailure(key);
            this._json(res, 403, { ok: false, error: '一次性令牌无效或已过期' });
            return;
        }
        const password = typeof body.password === 'string' ? body.password : '';
        if (password.length < 8 || password.length > 1024) { this._json(res, 400, { ok: false, error: '密码长度需在 8~1024 位之间' }); return; }
        const redacted = this.admin.getConfig('huhobot-webui');
        const curUser = String(redacted.config && redacted.config.webui && redacted.config.webui.username || 'admin');
        const username = typeof body.username === 'string' && body.username.trim() ? body.username.trim() : curUser;
        if (!/^[^\s]{1,64}$/.test(username)) { this._json(res, 400, { ok: false, error: '用户名格式非法' }); return; }
        try {
            this.admin.updateConfig('huhobot-webui', { 'webui.username': username, 'webui.password': password });
        } catch (e) {
            this._json(res, 400, { ok: false, error: '设置失败：' + (e && e.message || '未知错误') });
            return;
        }
        loginFailures.delete(key);
        this._clearSetupToken();
        sessions.clear();
        log.info('[HuHoBot WebUI] 管理员密码已设置/重置（仅保存 scrypt 哈希），全部旧会话已失效。');
        this._json(res, 200, { ok: true, message: '密码已设置，请使用新密码登录' });
    }
}

function _resetWebUIStateForTests() { sessions.clear(); loginFailures.clear(); }

module.exports = { WebUIServer, _resetWebUIStateForTests };
