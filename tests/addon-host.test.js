'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Adapter } = require('../lib/adapter');
const { REPO, createTempCore, loadTempCore, cleanupCore, scanRuntimeForSecrets } = require('./helpers');
const CORE_VERSION = require('../manifest.json').version;

test('Adapter unmatched handlers: priority order, claim short-circuit, exception isolation, unregister', () => {
    const a = new Adapter();
    const calls = [];
    const idLate = a.onUnmatchedMessage(() => { calls.push('late'); return false; }, { priority: 200 });
    const idB = a.onUnmatchedMessage(() => { calls.push('b'); return true; }, { priority: 10 });
    const idBad = a.onUnmatchedMessage(() => { calls.push('bad'); throw new Error('boom'); }, { priority: 20 });
    const idEarly = a.onUnmatchedMessage(() => { calls.push('early'); return false; }, { priority: 10 });
    const bot = { adapter: a };
    const msg = { id: 'm1', groupId: 'g1', userId: 'u1', username: 'U', content: 'hello', memberRole: 'member' };
    let r = a.fireUnmatchedMessage(bot, msg);
    assert.deepEqual(calls, ['b']);
    assert.equal(r.claimed, true);
    assert.equal(r.id, idB);
    assert.ok(idLate > 0 && idBad > 0 && idEarly > 0);
    assert.equal(a.offUnmatchedMessage(idB), true);
    calls.length = 0;
    const origError = console.error;
    console.error = () => {};
    try { r = a.fireUnmatchedMessage(bot, msg); } finally { console.error = origError; }
    assert.deepEqual(calls, ['early', 'bad', 'late'], 'b 被注销后，同优先级按注册顺序；异常不影响后续');
    assert.equal(r.claimed, false);
    assert.equal(a.offUnmatchedMessage(idLate), true);
    assert.equal(a.offUnmatchedMessage(idBad), true);
    assert.equal(a.offUnmatchedMessage(idEarly), true);
    assert.equal(a.onUnmatchedMessage('not-fn'), -1);
});

test('Adapter event controller invalidated when runtime stops/reloads', () => {
    const a = new Adapter();
    const sent = [];
    a.attachBot({ qqclient: { sendGroupMessage: (...x) => { sent.push(x); return Promise.resolve(); }, sendMarkdown: () => Promise.resolve() } });
    const pack = a.buildMsgPack({ id: 'm1', groupId: 'g1', userId: 'u1', content: 'x' });
    const ev = a._makeEvent(pack);
    assert.equal(ev.isActive(), true);
    assert.equal(ev.replyText('before'), true);
    a.detachBot();
    assert.equal(ev.isActive(), false);
    assert.equal(ev.replyText('after'), false);
    assert.equal(sent.length, 1);
    a.attachBot({ qqclient: { sendGroupMessage: () => { throw new Error('stale event must not send'); } } });
    assert.equal(ev.isActive(), false, '新实例也不得让旧事件复活');
});

test('Core host v2: official addons load independently, legacy addon still works, unload revokes services/hooks', (t) => {
    const env = createTempCore({ config: { bot: { 'auto-qr': false } } });
    fs.cpSync(path.join(REPO, 'examples', 'demo-addon'), path.join(env.tmp, 'addons', 'demo-addon'), { recursive: true });
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    const rt = loaded.runtime;
    assert.equal(rt.locked, false, rt.error || '');
    assert.equal(rt.hasQq, false);
    assert.ok(rt.addonMgr.getNames().includes('HuHoBot AI'));
    assert.ok(rt.addonMgr.getNames().includes('HuHoBot WebUI'));
    assert.ok(rt.addonMgr.getNames().includes('demo-addon'), '旧版 addon.json（无 apiVersion）仍能加载');
    assert.ok(rt.addonMgr.getService('huhobot-ai', 'ai'));
    assert.ok(rt.addonMgr.getService('huhobot-ai', 'ai').getStatus);
    assert.equal(rt.addonMgr.getService('huhobot-ai', 'ai').isEnabled(), false, 'AI 默认关闭');
    assert.ok(rt.addonMgr.getService('huhobot-webui', 'webui'));
    assert.ok(rt.host.admin, '核心宿主 admin 服务存在');
    assert.equal(loaded.mod.__test.handleConsoleCommand(['info']).includes('v' + CORE_VERSION), true);
    assert.ok(loaded.mod.__test.handleConsoleCommand(['addons']).includes('HuHoBot AI'));
    // WebUI 插件注册的控制台子命令；禁用状态下也能生成一次性令牌
    const resetOut = loaded.mod.__test.handleConsoleCommand(['webui', 'reset-password']);
    assert.match(resetOut, /一次性|令牌/);

    // 密钥更新只进加密库，不出现在 config.json / 明文运行时文件中
    rt.configService.update('core', { 'bot.secret': 'INTEGRATION_BOT_SECRET_xyz', 'audit.api-key': 'INTEGRATION_AUDIT_KEY_xyz' });
    assert.equal(rt.vault.get('core', 'bot.secret'), 'INTEGRATION_BOT_SECRET_xyz');
    const coreFile = fs.readFileSync(path.join(env.tmp, 'config.json'), 'utf8');
    assert.equal(coreFile.includes('INTEGRATION_BOT_SECRET_xyz'), false);
    assert.equal(coreFile.includes('INTEGRATION_AUDIT_KEY_xyz'), false);
    assert.equal(JSON.parse(coreFile).bot.secret, undefined);
    assert.deepEqual(scanRuntimeForSecrets(env.tmp, ['INTEGRATION_BOT_SECRET_xyz', 'INTEGRATION_AUDIT_KEY_xyz']), []);
    assert.ok(rt.configService.readRedacted('core').secretStatus['bot.secret']);

    // 卸载 AI 插件：服务/兜底处理器/配置注册全部撤销，数据文件保留
    assert.equal(rt.addonMgr.adapter._unmatchedHandlers.size, 1);
    assert.equal(rt.addonMgr.unload('HuHoBot AI'), true);
    assert.equal(rt.addonMgr.getService('huhobot-ai', 'ai'), null);
    assert.equal(rt.addonMgr.adapter._unmatchedHandlers.size, 0);
    assert.equal(rt.configService.has('huhobot-ai'), false);
    assert.ok(fs.existsSync(path.join(env.tmp, 'data', 'addons', 'huhobot-ai', 'config.json')));
    // 重新加载
    assert.equal(rt.addonMgr.load('huhobot-ai'), true);
    assert.ok(rt.addonMgr.getService('huhobot-ai', 'ai'));
    assert.equal(rt.addonMgr.adapter._unmatchedHandlers.size, 1);
});

test('Core host v2: only core (no addons) works; config is core-only and legacy ai/webui defaults absent', (t) => {
    const env = createTempCore({ addons: [], config: { bot: { 'auto-qr': false } } });
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    const rt = loaded.runtime;
    assert.equal(rt.locked, false, rt.error || '');
    assert.deepEqual(rt.addonMgr.getNames(), []);
    assert.equal(rt.addonMgr.getService('huhobot-ai', 'ai'), null);
    assert.equal(rt.addonMgr.getService('huhobot-webui', 'webui'), null);
    const schemas = rt.configService.listSchemas().map((s) => s.id);
    assert.deepEqual(schemas, ['core']);
    assert.equal(rt.configService.getConfig('core').getBool('addon-center.enabled', true), false, '远程插件中心新安装默认关闭');
    const cfgRead = rt.configService.readRedacted('core');
    assert.equal(cfgRead.config.ai, undefined);
    assert.equal(cfgRead.config.webui, undefined);
    assert.equal(cfgRead.config.bot.secret, undefined);
    assert.ok(cfgRead.secretStatus['bot.secret'] === false);
});

test('Core host v2: wrong master key locks without overwriting encrypted vault', (t) => {
    const env = createTempCore({ addons: [], config: { bot: { 'auto-qr': false } } });
    let loaded = loadTempCore(env);
    const vaultFile = path.join(env.tmp, 'data', 'secrets.v1.json');
    assert.equal(loaded.runtime.locked, false, loaded.runtime.error || '');
    loaded.runtime.vault.set('core', 'bot.secret', 'LOCKED_SECRET_VALUE');
    const before = fs.readFileSync(vaultFile, 'utf8');
    loaded.mod.__test.stopRuntime();
    // 将原 vault 复制到另一临时安装，使用另一把主密钥加载，验证指纹不匹配且密文未被改写。
    const env2 = createTempCore({ addons: [], config: { bot: { 'auto-qr': false } } });
    const envWrong = Object.assign({}, env2, { keyFile: path.join(env.tmp, 'other.key') });
    fs.mkdirSync(path.join(env2.tmp, 'data'), { recursive: true });
    fs.copyFileSync(vaultFile, path.join(env2.tmp, 'data', 'secrets.v1.json'));
    const loaded2 = loadTempCore(envWrong);
    t.after(() => cleanupCore(env, loaded));
    t.after(() => cleanupCore(env2, loaded2));
    assert.equal(loaded2.runtime.locked, true);
    assert.match(loaded2.runtime.error, /主密钥|解密|不匹配/);
    assert.ok(fs.readFileSync(path.join(env2.tmp, 'data', 'secrets.v1.json'), 'utf8').includes(JSON.parse(before).entries['core/bot.secret']));
});
