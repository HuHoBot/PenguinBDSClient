'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { createTempCore, loadTempCore, cleanupCore, scanRuntimeForSecrets, waitFor } = require('./helpers');
const CORE_VERSION = require('../manifest.json').version;

const PASSWORD = 'WebUiInitial!Pass1';
const NEW_PASSWORD = 'WebUiBrandNew!Pass2';
const USER_NAME = 'admin';

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.on('error', reject);
        s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
}

function req(port, method, urlPath, opts = {}) {
    return new Promise((resolve, reject) => {
        const headers = Object.assign({}, opts.headers || {});
        if (!('Host' in headers)) headers.Host = '127.0.0.1:' + port;
        let body = null;
        if (opts.json !== undefined) {
            body = Buffer.from(JSON.stringify(opts.json));
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = body.length;
        } else if (opts.body !== undefined) {
            body = Buffer.from(opts.body);
            headers['Content-Length'] = body.length;
        }
        const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch (e) { /* not json */ }
                const h = {};
                for (const [k, v] of Object.entries(res.headers)) h[k.toLowerCase()] = v;
                resolve({ status: res.statusCode, headers: h, text, json });
            });
        });
        r.on('error', reject);
        r.setTimeout(opts.timeout || 5000, () => r.destroy(new Error('http timeout')));
        if (body) r.write(body);
        r.end();
    });
}

test('WebUI plugin: setup token, hashed password, hardened sessions/CSRF/host, redacted config, scoped reloads', async (t) => {
    const port = await freePort();
    const env = createTempCore({
        addons: ['huhobot-ai', 'huhobot-webui'],
        config: {
            'config-version': 8,
            bot: { 'app-id': '', secret: '', 'auto-qr': false },
            webui: { enabled: true, host: '127.0.0.1', port, username: USER_NAME, password: '' }
        }
    });
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    let rt = loaded.runtime;
    assert.equal(rt.locked, false, rt.error || '');
    await waitFor(() => env.logs.some((l) => l.includes('已启动：http')), 3000);
    const tokenLog = env.logs.find((l) => l.includes('一次性设置令牌：'));
    assert.ok(tokenLog, '首次设置令牌应打印到控制台');
    const setupToken = tokenLog.split('一次性设置令牌：')[1].trim();
    assert.ok(setupToken.length >= 24);

    // 公共状态不泄露令牌；未登录业务接口被拒绝；无密码不能登录
    let r = await req(port, 'GET', '/api/setup-status');
    assert.equal(r.status, 200);
    assert.equal(r.json.setupRequired, true);
    assert.equal(r.json.hasPassword, false);
    assert.equal(r.text.includes(setupToken), false);
    assert.equal((await req(port, 'GET', '/api/status')).status, 401);
    r = await req(port, 'POST', '/api/login', { json: { username: USER_NAME, password: 'anything123' } });
    assert.equal(r.status, 409);

    // Host 白名单（防 DNS rebinding）：非法 Host 被拒
    r = await req(port, 'GET', '/', { headers: { Host: 'evil.example' } });
    assert.equal(r.status, 421);
    // 安全响应头 + 静态资产
    r = await req(port, 'GET', '/');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-security-policy'], /default-src 'self'/);
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal((await req(port, 'GET', '/assets/app.js')).headers['content-type'], 'application/javascript; charset=utf-8');

    // 一次性令牌：错误拒绝；弱密码拒绝且不消耗令牌；正确设置后不可重用
    r = await req(port, 'POST', '/api/setup', { json: { token: 'wrong-token', password: PASSWORD } });
    assert.equal(r.status, 403);
    r = await req(port, 'POST', '/api/setup', { json: { token: setupToken, username: USER_NAME, password: 'short' } });
    assert.equal(r.status, 400);
    r = await req(port, 'POST', '/api/setup', { json: { token: setupToken, username: USER_NAME, password: PASSWORD } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    r = await req(port, 'POST', '/api/setup', { json: { token: setupToken, username: USER_NAME, password: NEW_PASSWORD } });
    assert.equal(r.status, 403);
    // 密码/哈希均不以明文落盘
    assert.deepEqual(scanRuntimeForSecrets(env.tmp, [PASSWORD]), []);
    assert.ok(rt.vault.get('huhobot-webui', 'webui.password').startsWith('scrypt$'));

    // 登录失败不区分用户名/密码；成功后签发强化 Cookie + CSRF
    r = await req(port, 'POST', '/api/login', { json: { username: USER_NAME, password: 'WrongPassword!1' } });
    assert.equal(r.status, 401);
    r = await req(port, 'POST', '/api/login', { json: { username: 'nobody', password: PASSWORD } });
    assert.equal(r.status, 401);
    r = await req(port, 'POST', '/api/login', { json: { username: USER_NAME, password: PASSWORD } });
    assert.equal(r.status, 200);
    assert.equal(typeof r.json.csrf, 'string');
    let cookie = r.headers['set-cookie'];
    assert.ok(Array.isArray(cookie));
    cookie = cookie[0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /Max-Age=43200/);
    assert.equal(/;\s*Secure/.test(cookie), false, '纯回环 HTTP 不设置 Secure，否则浏览器不会回传');
    const tokenPair = cookie.split(';')[0];
    let csrf = r.json.csrf;
    const csrf1 = csrf;

    // 业务状态：核心概览 + 可选 AI 服务存在（AI 未启用） + 配置命名空间
    r = await req(port, 'GET', '/api/status', { headers: { Cookie: tokenPair } });
    assert.equal(r.status, 200);
    assert.equal(r.json.overview.version, CORE_VERSION);
    assert.ok(r.json.overview.addons.includes('HuHoBot AI'));
    assert.ok(r.json.ai && r.json.ai.enabled === false);
    assert.ok(r.json.configSchemas.some((s) => s.id === 'huhobot-ai'));
    assert.ok(r.json.configSchemas.some((s) => s.id === 'huhobot-webui'));

    // 配置脱敏读取
    r = await req(port, 'GET', '/api/config?id=core', { headers: { Cookie: tokenPair } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.secretStatus, { 'bot.secret': false, 'audit.api-key': false });
    assert.equal(JSON.stringify(r.json.data.config.bot).includes('secret'), false);
    r = await req(port, 'GET', '/api/config?id=huhobot-webui', { headers: { Cookie: tokenPair } });
    assert.equal(r.json.data.config.webui.password, undefined);
    assert.equal(r.json.data.secretStatus['webui.password'], true);
    r = await req(port, 'GET', '/api/config?id=nope', { headers: { Cookie: tokenPair } });
    assert.equal(r.status, 404);

    // CSRF / 跨站来源
    const patchCore = { id: 'core', patch: { serverName: 'HardenedServer', 'bot.secret': 'WEBUI_TEST_BOT_SECRET_abc' } };
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair }, json: patchCore });
    assert.equal(r.status, 403);
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf, Origin: 'http://evil.example' }, json: patchCore });
    assert.equal(r.status, 403);
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf, 'Sec-Fetch-Site': 'cross-site' }, json: patchCore });
    assert.equal(r.status, 403);
    // 非法字段/类型被服务端拒绝
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf }, json: { id: 'core', patch: { 'bot.unknown': true } } });
    assert.equal(r.status, 400);
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf }, json: { id: 'core', patch: { 'motd.port': 'not-a-number' } } });
    assert.equal(r.status, 400);
    // 合法保存：核心重载后会话仍有效（共享会话存储），密钥不落明文
    const oldRuntime = rt;
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf }, json: patchCore });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    await waitFor(() => loaded.mod.__test.getRuntime() !== oldRuntime && loaded.mod.__test.getRuntime() && !loaded.mod.__test.getRuntime().locked, 5000, 50);
    rt = loaded.mod.__test.getRuntime();
    assert.equal(rt.vault.get('core', 'bot.secret'), 'WEBUI_TEST_BOT_SECRET_abc');
    assert.equal(rt.configService.getConfig('core').getString('serverName', ''), 'HardenedServer');
    assert.deepEqual(scanRuntimeForSecrets(env.tmp, ['WEBUI_TEST_BOT_SECRET_abc']), []);
    await waitFor(async () => {
        try { const x = await req(port, 'GET', '/api/status', { headers: { Cookie: tokenPair } }); return x.status === 200; } catch (e) { return false; }
    }, 5000, 100);

    // 局部更新 AI 插件配置：只重载 AI，不注销当前 WebUI 会话；密钥加密
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf }, json: { id: 'huhobot-ai', patch: { 'ai.api-key': 'WEBUI_TEST_AI_KEY_xyz', 'ai.model': 'hardened-model' } } });
    assert.equal(r.status, 200);
    assert.equal(r.json.reloginRequired, false);
    await new Promise((res) => setTimeout(res, 350));
    assert.equal(rt.addonMgr.getService('huhobot-ai', 'ai').getStatus().model, 'hardened-model');
    assert.equal(rt.vault.get('huhobot-ai', 'ai.api-key'), 'WEBUI_TEST_AI_KEY_xyz');
    assert.deepEqual(scanRuntimeForSecrets(env.tmp, ['WEBUI_TEST_AI_KEY_xyz']), []);
    r = await req(port, 'GET', '/api/status', { headers: { Cookie: tokenPair } });
    assert.equal(r.status, 200, '重载 AI 不应注销 WebUI 会话');
    // 掩码/空值不覆盖旧密钥
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf }, json: { id: 'huhobot-ai', patch: { 'ai.api-key': '' } } });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 250));
    assert.equal(rt.vault.get('huhobot-ai', 'ai.api-key'), 'WEBUI_TEST_AI_KEY_xyz');

    // 登录限流不信任任意 X-Forwarded-For（trust-proxy 默认关闭）
    let limitedAt = 0;
    for (let i = 0; i < 10; i++) {
        r = await req(port, 'POST', '/api/login', { headers: { 'X-Forwarded-For': '10.0.0.' + (i + 1) }, json: { username: 'rate-test-user', password: 'wrong-password' } });
        assert.equal(r.status, 401);
    }
    r = await req(port, 'POST', '/api/login', { headers: { 'X-Forwarded-For': '10.0.0.99' }, json: { username: 'rate-test-user', password: 'wrong-password' } });
    assert.equal(r.status, 429, '换伪造 XFF 不能绕过限流');
    limitedAt = r.status;
    assert.equal(limitedAt, 429);
    // 管理员账号未被连坐
    r = await req(port, 'POST', '/api/login', { json: { username: USER_NAME, password: PASSWORD } });
    assert.equal(r.status, 200);
    cookie = r.headers['set-cookie'][0];
    const pair2 = cookie.split(';')[0];
    csrf = r.json.csrf;

    // 注销必须带 CSRF 且真正撤销服务端会话
    r = await req(port, 'POST', '/api/logout', { headers: { Cookie: tokenPair }, json: {} });
    assert.equal(r.status, 403);
    r = await req(port, 'POST', '/api/logout', { headers: { Cookie: tokenPair, 'X-CSRF-Token': csrf1 }, json: {} });
    assert.equal(r.status, 200);
    assert.equal((await req(port, 'GET', '/api/status', { headers: { Cookie: tokenPair } })).status, 401);

    // 通过 WebUI 修改自身密码：只保存哈希，全部会话失效，服务重载后旧密码不可登录、新密码可登录
    r = await req(port, 'POST', '/api/config', { headers: { Cookie: pair2, 'X-CSRF-Token': csrf }, json: { id: 'huhobot-webui', patch: { 'webui.password': NEW_PASSWORD } } });
    assert.equal(r.status, 200);
    assert.equal(r.json.reloginRequired, true);
    assert.deepEqual(scanRuntimeForSecrets(env.tmp, [NEW_PASSWORD, PASSWORD]), []);
    await new Promise((res) => setTimeout(res, 250));
    r = await req(port, 'GET', '/api/status', { headers: { Cookie: pair2 } });
    assert.equal(r.status, 401);
    let loggedIn = null;
    await waitFor(async () => {
        try {
            const x = await req(port, 'POST', '/api/login', { json: { username: USER_NAME, password: NEW_PASSWORD } });
            if (x.status === 200) { loggedIn = x; return true; }
        } catch (e) { /* server restarting */ }
        return false;
    }, 6000, 150);
    assert.ok(loggedIn);
    r = await req(port, 'POST', '/api/login', { json: { username: USER_NAME, password: PASSWORD } });
    assert.equal(r.status, 401, '旧密码应失效');
    rt = loaded.mod.__test.getRuntime();
    assert.ok(loaded.calls.listens.length >= 0);
});

test('WebUI plugin: refuses plaintext remote binding or passwordless non-loopback', async (t) => {
    const port = await freePort();
    const env = createTempCore({
        addons: ['huhobot-webui'],
        config: {
            'config-version': 8, bot: { 'auto-qr': false },
            webui: { enabled: true, host: '0.0.0.0', port, username: 'admin', password: 'SomeExistingPass!1' }
        }
    });
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(env.logs.some((l) => l.includes('必须配置 webui.tls.cert')), env.logs.join('\n'));
    assert.equal(loaded.runtime.addonMgr.getService('huhobot-webui', 'webui').isRunning(), false);
    await assert.rejects(req(port, 'GET', '/'), /ECONNREFUSED/);
});
