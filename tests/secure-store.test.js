'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ss = require('../lib/secure-store');

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huhobot-secure-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('master key: env > file, auto-generate outside plugin dir and reject invalid values', (t) => {
    const dir = tempDir(t);
    const keyFile = path.join(dir, 'sub', 'master.key');
    const env = { HUHOBOT_MASTER_KEY_FILE: keyFile };
    const created = ss.loadOrCreateMasterKey({ env, keyFile });
    assert.equal(created.key.length, 32);
    assert.equal(created.created, true);
    assert.ok(fs.existsSync(keyFile));
    const again = ss.loadOrCreateMasterKey({ env, keyFile });
    assert.equal(again.key.toString('hex'), created.key.toString('hex'));
    assert.equal(again.created, false);
    const envKey = Buffer.alloc(32, 7).toString('base64');
    const fromEnv = ss.loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY: envKey }, keyFile });
    assert.equal(fromEnv.source, 'env');
    assert.equal(fromEnv.key.toString('hex'), Buffer.alloc(32, 7).toString('hex'));
    assert.throws(() => ss.loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY: 'not-a-key' }, keyFile }), /32 字节/);
    assert.throws(() => ss.loadOrCreateMasterKey({ env: {}, keyFile: path.join(dir, 'missing.key'), allowCreate: false }), (e) => e.code === 'ERR_MASTER_KEY_MISSING');
});

test('SecretBox: random nonce, AAD binding, tamper and wrong-key detection', (t) => {
    const dir = tempDir(t);
    const box = new ss.SecretBox(ss.loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY_FILE: path.join(dir, 'a.key') } }).key);
    const c1 = box.seal('top-secret', 'core:bot.secret');
    const c2 = box.seal('top-secret', 'core:bot.secret');
    assert.notEqual(c1, c2, '同一明文每次加密应使用不同 nonce');
    assert.equal(box.open(c1, 'core:bot.secret'), 'top-secret');
    assert.ok(!c1.includes('top-secret'));
    assert.throws(() => box.open(c1, 'core:audit.api-key'), (e) => e.code === 'ERR_DECRYPT');
    const bad = Buffer.from(c1.slice(3), 'base64'); bad[bad.length - 1] ^= 0x01;
    assert.throws(() => box.open('v1.' + bad.toString('base64'), 'core:bot.secret'), (e) => e.code === 'ERR_DECRYPT');
    const other = new ss.SecretBox(ss.loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY_FILE: path.join(dir, 'b.key') } }).key);
    assert.throws(() => other.open(c1, 'core:bot.secret'), (e) => e.code === 'ERR_DECRYPT');
});

test('SecretVault: encrypted at rest, persists, detects wrong key, rotates atomically', (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'data', 'secrets.v1.json');
    const box = new ss.SecretBox(ss.loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY_FILE: path.join(dir, 'k1.key') } }).key);
    let vault = new ss.SecretVault({ file, box });
    vault.set('core', 'bot.secret', 'BOT_SECRET_123');
    vault.set('huhobot-ai', 'ai.api-key', 'AI_KEY_456');
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('BOT_SECRET_123') && !raw.includes('AI_KEY_456'));
    assert.match(raw, /"keyFingerprint"/);
    vault = new ss.SecretVault({ file, box });
    assert.equal(vault.get('core', 'bot.secret'), 'BOT_SECRET_123');
    assert.equal(vault.get('huhobot-ai', 'ai.api-key'), 'AI_KEY_456');
    assert.equal(vault.get('core', 'missing'), null);
    assert.throws(() => vault.get('core', 'missing/x'), (e) => e.code === 'ERR_VAULT_NAME');
    const wrongBox = new ss.SecretBox(ss.loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY_FILE: path.join(dir, 'wrong.key') } }).key);
    assert.throws(() => new ss.SecretVault({ file, box: wrongBox }), (e) => e.code === 'ERR_KEY_MISMATCH');
    assert.equal(vault.delete('huhobot-ai', 'ai.api-key'), true);
    assert.equal(vault.has('huhobot-ai', 'ai.api-key'), false);
    // rotate
    const k2 = path.join(dir, 'k2.key');
    const newBox = new ss.SecretBox(ss.loadOrCreateMasterKey({ env: { HUHOBOT_MASTER_KEY_FILE: k2 } }).key);
    vault.rotate(newBox);
    assert.equal(vault.get('core', 'bot.secret'), 'BOT_SECRET_123');
    const reopened = new ss.SecretVault({ file, box: newBox });
    assert.equal(reopened.get('core', 'bot.secret'), 'BOT_SECRET_123');
    assert.throws(() => new ss.SecretVault({ file, box }), (e) => e.code === 'ERR_KEY_MISMATCH');
});

test('SecureJsonFile: whole-file encryption, verification, refuses plaintext overwrite', (t) => {
    const dir = tempDir(t);
    const box = new ss.SecretBox(require('crypto').randomBytes(32));
    const file = path.join(dir, 'state.enc.json');
    const sf = new ss.SecureJsonFile({ file, box, aad: 'state:test' });
    assert.equal(sf.read(), null);
    const obj = { bindings: { 'group-1': { u1: 'Steve' } }, text: '私密聊天内容' };
    sf.write(obj);
    assert.deepEqual(sf.read(), obj);
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('Steve') && !raw.includes('私密'));
    assert.throws(() => new ss.SecureJsonFile({ file, box, aad: 'state:other' }).read(), (e) => e.code === 'ERR_DECRYPT');
    fs.writeFileSync(file, JSON.stringify({ plain: 'legacy' }));
    assert.throws(() => sf.read(), (e) => e.code === 'ERR_NOT_SEALED');
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ plain: 'legacy' }), '拒绝读取时不得改写旧文件');
});

test('password hashing: salted scrypt, verify, malformed hash fails equally', () => {
    const h1 = ss.hashPassword('CorrectHorse!1');
    const h2 = ss.hashPassword('CorrectHorse!1');
    assert.notEqual(h1, h2, '每次哈希应使用随机盐');
    assert.ok(ss.isPasswordHash(h1));
    assert.match(h1, /^scrypt\$N=32768,r=8,p=1\$/);
    assert.equal(ss.verifyPassword('CorrectHorse!1', h1), true);
    assert.equal(ss.verifyPassword('CorrectHorse!2', h1), false);
    assert.equal(ss.verifyPassword('x', ''), false);
    assert.equal(ss.verifyPassword('x', 'plaintext-password'), false);
    assert.ok(!h1.includes('CorrectHorse!1'));
});

test('redactText and safeEqual helpers', () => {
    assert.equal(ss.redactText('key=BOT_SECRET_123 authorization Bearer BOT_SECRET_123', ['BOT_SECRET_123']), 'key=[REDACTED] authorization Bearer [REDACTED]');
    assert.equal(ss.safeEqual('same-string', 'same-string'), true);
    assert.equal(ss.safeEqual('same-string', 'same-strinG'), false);
    assert.equal(ss.safeEqual('short', 'longer-string'), false);
});
