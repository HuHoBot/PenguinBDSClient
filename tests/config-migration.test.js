'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SecretBox, SecretVault, loadOrCreateMasterKey, verifyPassword, SecureJsonFile } = require('../lib/secure-store');
const { ConfigService } = require('../lib/config-service');
const { migrateLegacyData, AAD_AI_CONTEXT, AAD_CORE_STATE, CORE_STATE_FILE, AI_CONTEXT_FILE } = require('../lib/migration');

function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huhobot-cfg-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const master = loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY_FILE: path.join(dir, 'master.key') } }).key;
    const box = new SecretBox(master);
    const vault = new SecretVault({ file: path.join(dir, 'data', 'secrets.v1.json'), box });
    return { dir, box, vault };
}

const SCHEMA = {
    id: 'demo', title: 'Demo', version: 2,
    defaults: {
        'demo.enabled': false,
        'demo.count': 3,
        'demo.ratio': 0.5,
        'demo.name': 'abc',
        'demo.mode': 'a',
        'demo.groups': [],
        'demo.list': [],
        'demo.json': [],
        'demo.api-key': '',
        'demo.password': ''
    },
    fields: [
        { key: 'demo.enabled', type: 'bool' },
        { key: 'demo.count', type: 'number', min: 1, max: 10 },
        { key: 'demo.ratio', type: 'step', min: 0, max: 2 },
        { key: 'demo.name', type: 'string', maxLength: 20, pattern: '^[a-z]+$' },
        { key: 'demo.mode', type: 'select', options: ['a', 'b'] },
        { key: 'demo.groups', type: 'csv' },
        { key: 'demo.json', type: 'json' },
        { key: 'demo.api-key', type: 'secret' },
        { key: 'demo.password', type: 'password' }
    ]
};

test('ConfigService: schema defaults, typed validation, atomic updates and redaction', (t) => {
    const { dir, vault, box } = setup(t);
    const svc = new ConfigService({ baseDir: dir, vault, box, logger: { info() {}, warn() {}, error() {}, debug() {} } });
    const cfg = svc.register(SCHEMA);
    assert.equal(cfg.getBool('demo.enabled', true), false);
    assert.equal(cfg.getInt('demo.count', 0), 3);
    assert.equal(cfg.getString('demo.name', ''), 'abc');
    assert.deepEqual(cfg.getList('demo.groups'), []);
    assert.equal(cfg.getSecret('demo.api-key', ''), '');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'addons', 'demo', 'config.json'), 'utf8'));
    assert.equal(onDisk['config-version'], 2);
    assert.ok(!('api-key' in onDisk.demo) && !('password' in onDisk.demo));

    let r = svc.update('demo', { 'demo.enabled': true, 'demo.count': 5, 'demo.ratio': 1.25, 'demo.groups': 'g1, g2，g3', 'demo.mode': 'b', 'demo.list': [] });
    assert.equal(r.config.demo.enabled, true);
    assert.equal(r.config.demo.count, 5);
    assert.equal(r.config.demo.ratio, 1.25);
    assert.deepEqual(r.config.demo.groups, ['g1', 'g2', 'g3']);
    assert.equal(svc.getConfig('demo').getInt('demo.count', 0), 5);

    // secrets -> vault only
    r = svc.update('demo', { 'demo.api-key': 'API_SECRET_VALUE', 'demo.password': 'StrongPass!99' });
    assert.equal(r.secretStatus['demo.api-key'], true);
    assert.equal(r.secretStatus['demo.password'], true);
    assert.equal(r.config.demo['api-key'], undefined);
    assert.equal(JSON.stringify(r).includes('API_SECRET_VALUE'), false);
    assert.equal(svc.getConfig('demo').getSecret('demo.api-key', ''), 'API_SECRET_VALUE');
    assert.equal(svc.verifyPassword('demo', 'demo.password', 'StrongPass!99'), true);
    assert.equal(svc.verifyPassword('demo', 'demo.password', 'WrongPass!99'), false);
    assert.equal(svc.verifyPassword('demo', 'demo.api-key', 'API_SECRET_VALUE'), false, 'secret 字段不能作为登录密码');
    const files = [path.join(dir, 'data', 'addons', 'demo', 'config.json'), path.join(dir, 'data', 'secrets.v1.json')];
    for (const f of files) {
        const s = fs.readFileSync(f, 'utf8');
        assert.ok(!s.includes('API_SECRET_VALUE') && !s.includes('StrongPass!99'), 'secret/密码明文不得出现在 ' + path.basename(f));
    }
    const vaultText = fs.readFileSync(files[1], 'utf8');
    assert.ok(!JSON.parse(vaultText).entries['demo/demo.password'].includes('StrongPass'), 'password 字段应保存 scrypt 哈希的密文');

    // masks / empty preserve
    svc.update('demo', { 'demo.api-key': '', 'demo.password': '********' });
    assert.equal(svc.getConfig('demo').getSecret('demo.api-key', ''), 'API_SECRET_VALUE');
    assert.equal(svc.verifyPassword('demo', 'demo.password', 'StrongPass!99'), true);
    // null clears
    svc.update('demo', { 'demo.api-key': null });
    assert.equal(svc.getConfig('demo').getSecret('demo.api-key', ''), '');
    assert.equal(vault.has('demo', 'demo.api-key'), false);
    // re-register reloads persisted
    svc.unregister('demo');
    const cfg2 = svc.register(SCHEMA);
    assert.equal(cfg2.getInt('demo.count', 0), 5);
    assert.equal(svc.verifyPassword('demo', 'demo.password', 'StrongPass!99'), true);
});

test('ConfigService: rejects unknown keys, bad types, ranges, unsafe keys and malformed JSON', (t) => {
    const { dir, vault, box } = setup(t);
    const svc = new ConfigService({ baseDir: dir, vault, box, logger: { info() {}, warn() {}, error() {}, debug() {} } });
    svc.register(SCHEMA);
    const bad = (patch, re) => assert.throws(() => svc.update('demo', JSON.parse(JSON.stringify(patch))), re || (() => true));
    assert.throws(() => svc.update('demo', { 'demo.unknown': 1 }), (e) => e.code === 'ERR_CONFIG_INVALID');
    bad({ 'demo.count': 'abc' });
    bad({ 'demo.count': 0 });
    bad({ 'demo.count': 11 });
    bad({ 'demo.count': 1.5 });
    bad({ 'demo.ratio': 3 });
    bad({ 'demo.enabled': 'maybe' });
    bad({ 'demo.mode': 'c' });
    bad({ 'demo.name': 'UPPER' });
    bad({ 'demo.name': 'x'.repeat(21) });
    bad({ 'demo.groups': { x: 1 } });
    bad({ 'demo.json': { a: 1 } });
    bad({ 'demo.api-key': 123 });
    bad({ 'demo.password': 'short' });
    bad({ 'demo.json': '[{"__proto__":{"polluted":true}}]' });
    bad({ 'demo.json': [{ safe: { constructor: 'x' } }] });
    assert.throws(() => svc.update('demo', JSON.parse('{"__proto__":{"polluted":true}}')), /非法键名|未知配置项/);
    assert.equal(({}).polluted, undefined);
    assert.throws(() => svc.update('nope', { x: 1 }), (e) => e.code === 'ERR_CONFIG_UNKNOWN');
    // valid CSV and json string conversions
    const r = svc.update('demo', { 'demo.groups': ' a , b ', 'demo.json': '[{"key":"x"}]' });
    assert.deepEqual(r.config.demo.groups, ['a', 'b']);
    assert.deepEqual(r.config.demo.json, [{ key: 'x' }]);
    // corrupt config is not silently overwritten
    fs.writeFileSync(path.join(dir, 'data', 'addons', 'demo', 'config.json'), '{broken');
    svc.unregister('demo');
    assert.throws(() => svc.register(SCHEMA), (e) => e.code === 'ERR_CONFIG_CORRUPT');
    assert.equal(fs.readFileSync(path.join(dir, 'data', 'addons', 'demo', 'config.json'), 'utf8'), '{broken');
});

test('legacy migration: plaintext credentials/password/context/state moved or encrypted; idempotent', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huhobot-mig-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const master = loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY_FILE: path.join(dir, 'outside', 'master.key') } }).key;
    const box = new SecretBox(master);
    const vault = new SecretVault({ file: path.join(dir, 'data', 'secrets.v1.json'), box });
    const secrets = ['BOT_SECRET_TOPSECRET', 'AUDIT_KEY_TOPSECRET', 'AI_KEY_TOPSECRET', 'LegacyPlainPass!42', 'PRIVATE_CHAT_CONTENT'];
    const legacy = {
        'config-version': 8,
        bot: { 'app-id': 'APP123', secret: secrets[0], name: 'Legacy', groups: ['g'], 'auto-qr': true },
        audit: { 'base-url': '', 'api-key': secrets[1], model: 'gpt-4o-mini' },
        ai: { enabled: true, 'base-url': 'https://example.invalid/v1', 'api-key': secrets[2], model: 'x', skills: [{ key: 'mem', command: 'mem', permission: 0 }] },
        webui: { enabled: true, host: '127.0.0.1', port: 8088, username: 'admin', password: secrets[3] },
        serverName: 'LegacyServer',
        custom: { untouched: true }
    };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(legacy, null, 2));
    fs.writeFileSync(path.join(dir, 'command-state.json'), JSON.stringify({ administrators: { g: ['ADMIN_OPENID'] }, bindings: { g: { u: 'Steve' } } }));
    fs.writeFileSync(path.join(dir, 'ai-context.json'), JSON.stringify({ g: [{ role: 'user', content: secrets[4] }] }));
    const logger = { info() {}, warn() {}, error() {}, debug() {} };
    migrateLegacyData({ baseDir: dir, vault, box, logger });

    const core = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(core.bot['app-id'], 'APP123');
    assert.ok(!('secret' in core.bot) && !('api-key' in core.audit));
    assert.ok(!('ai' in core) && !('webui' in core));
    assert.equal(core.serverName, 'LegacyServer');
    assert.deepEqual(core.custom, { untouched: true }, '未知键应保留');
    assert.equal(vault.get('core', 'bot.secret'), secrets[0]);
    assert.equal(vault.get('core', 'audit.api-key'), secrets[1]);
    assert.equal(vault.get('huhobot-ai', 'ai.api-key'), secrets[2]);
    assert.equal(verifyPassword(secrets[3], vault.get('huhobot-webui', 'webui.password')), true);
    const aiCfg = JSON.parse(fs.readFileSync(path.join(dir, 'data/addons/huhobot-ai/config.json'), 'utf8'));
    assert.equal(aiCfg.ai.enabled, true);
    assert.ok(!('api-key' in aiCfg.ai));
    const uiCfg = JSON.parse(fs.readFileSync(path.join(dir, 'data/addons/huhobot-webui/config.json'), 'utf8'));
    assert.equal(uiCfg.webui.enabled, true);
    assert.ok(!('password' in uiCfg.webui));
    assert.equal(fs.existsSync(path.join(dir, 'ai-context.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'command-state.json')), false);
    const ctxStore = new SecureJsonFile({ file: path.join(dir, AI_CONTEXT_FILE), box, aad: AAD_AI_CONTEXT });
    assert.equal(ctxStore.read().g[0].content, secrets[4]);
    const stateStore = new SecureJsonFile({ file: path.join(dir, CORE_STATE_FILE), box, aad: AAD_CORE_STATE });
    assert.equal(stateStore.read().bindings.g.u, 'Steve');

    // 扫描除主密钥与源码外的所有运行时文件，确保没有旧明文
    const files = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } })(dir);
    for (const f of files) {
        if (path.basename(f) === 'master.key') continue;
        const buf = fs.readFileSync(f);
        for (const s of secrets) assert.equal(buf.includes(s), false, '明文泄漏到 ' + path.relative(dir, f));
    }
    // 重复执行幂等，不覆盖后续配置
    aiCfg.ai.model = 'changed-later';
    fs.writeFileSync(path.join(dir, 'data/addons/huhobot-ai/config.json'), JSON.stringify(aiCfg));
    migrateLegacyData({ baseDir: dir, vault, box, logger });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data/addons/huhobot-ai/config.json'), 'utf8')).ai.model, 'changed-later');
    assert.equal(vault.get('core', 'bot.secret'), secrets[0]);
});

test('migration failure modes: corrupt legacy files are preserved and not deleted', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huhobot-migfail-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const box = new SecretBox(require('crypto').randomBytes(32));
    const vault = new SecretVault({ file: path.join(dir, 'data', 'secrets.v1.json'), box });
    fs.writeFileSync(path.join(dir, 'ai-context.json'), '{not-json');
    assert.throws(() => migrateLegacyData({ baseDir: dir, vault, box, logger: { info() {}, warn() {}, error() {} } }), /无法解析/);
    assert.equal(fs.readFileSync(path.join(dir, 'ai-context.json'), 'utf8'), '{not-json');
});
