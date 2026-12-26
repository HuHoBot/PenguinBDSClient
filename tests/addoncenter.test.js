'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const ac = require('../lib/addoncenter');

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    return (c ^ 0xffffffff) >>> 0;
}

/** 构造测试 zip（自动生成正确目录，可注入原始文件名/大小/CRC/符号链接/压缩方式）。 */
function makeZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const e of entries) {
        const nameBuf = Buffer.from(e.rawName !== undefined ? e.rawName : e.name, 'utf8');
        const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data === undefined ? '' : String(e.data), 'utf8');
        const method = e.method === undefined ? 0 : e.method;
        const comp = method === 8 ? zlib.deflateRawSync(data) : data;
        const crc = e.crc !== undefined ? e.crc : crc32(data);
        const uncomp = e.uncomp !== undefined ? e.uncomp : data.length;
        const flags = e.flags || 0;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(crc >>> 0, 14);
        local.writeUInt32LE(comp.length, 18);
        local.writeUInt32LE(uncomp >>> 0, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        locals.push(local, nameBuf, comp);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE((3 << 8) | 30, 4); // made by Unix
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(flags, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(crc >>> 0, 16);
        central.writeUInt32LE(comp.length, 20);
        central.writeUInt32LE(uncomp >>> 0, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE((e.externalAttrs || 0) >>> 0, 38);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, nameBuf);
        offset += local.length + nameBuf.length + comp.length;
    }
    const cd = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, eocd]);
}

function tempRoot(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huhobot-zip-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('installZipBuffer: valid addon with nested prefix and deflate, folder naming', (t) => {
    const root = tempRoot(t);
    const buf = makeZip([
        { name: 'my-addon/addon.json', data: JSON.stringify({ name: 'My Addon', version: '1.2.3' }) },
        { name: 'my-addon/index.js', data: 'module.exports = () => {};' },
        { name: 'my-addon/sub/', data: '' },
        { name: 'my-addon/sub/a.txt', data: 'hello deflate', method: 8 }
    ]);
    const r = ac.installZipBuffer(buf, root);
    assert.equal(r.folder, 'my-addon');
    assert.equal(fs.readFileSync(path.join(root, 'my-addon', 'sub', 'a.txt'), 'utf8'), 'hello deflate');
    assert.ok(r.files.includes('my-addon/sub/a.txt'));
    assert.deepEqual(fs.readdirSync(root), ['my-addon'], '不残留 staging 临时目录');
});

test('installZipBuffer: rejects traversal, absolute/UNC/drive, ADS, reserved names, backslash and secret/encrypted entries', (t) => {
    const root = tempRoot(t);
    const good = { name: 'good/index.js', data: 'ok' };
    const badNames = [
        'good/../evil.txt', '../evil.txt', '/tmp/evil.txt', 'C:/evil.txt', '\\\\server\\share\\x.txt',
        'good/file:ads', 'good/CON', 'good/name.', 'good/name ', 'good/\u0000null', '..\\evil.txt', 'good/./a'
    ];
    for (const rawName of badNames) {
        const buf = makeZip([good, { rawName, data: 'evil' }]);
        assert.throws(() => ac.installZipBuffer(buf, root), /非法 zip 路径|拒绝/, '应拒绝 ' + JSON.stringify(rawName));
    }
    assert.equal(fs.existsSync(path.join(path.dirname(root), 'evil.txt')), false);
    for (const flags of [0x1, 0x800 | 0x1]) {
        assert.throws(() => ac.installZipBuffer(makeZip([good, { name: 'good/secret', data: 'x', flags }]), root), /拒绝安装加密/);
    }
    // 不支持的压缩方法
    assert.throws(() => ac.installZipBuffer(makeZip([good, { name: 'good/x', data: 'x', method: 12 }]), root), /不支持的压缩方式/);
    assert.deepEqual(fs.readdirSync(root), []);
    // 直接校验辅助函数
    for (const n of badNames) assert.throws(() => ac._validateZipEntryName(n), /非法 zip 路径/);
    assert.equal(ac._validateZipEntryName('ok/sub/file.js'), 'ok/sub/file.js');
});

test('installZipBuffer: rejects duplicate/case-conflicting entries, symlink, bad CRC and forged sizes', (t) => {
    const root = tempRoot(t);
    assert.throws(() => ac.installZipBuffer(makeZip([
        { name: 'a/addon.json', data: '{}' }, { name: 'a/index.js', data: '1' }, { name: 'a/INDEX.js', data: '2' }
    ]), root), /重复条目/);
    const symlinkAttrs = ((0o120777) << 16) >>> 0;
    assert.throws(() => ac.installZipBuffer(makeZip([
        { name: 'a/index.js', data: 'x' }, { name: 'a/link', data: '/etc/passwd', externalAttrs: symlinkAttrs }
    ]), root), /符号链接/);
    assert.throws(() => ac.installZipBuffer(makeZip([
        { name: 'a/addon.json', data: '{}' }, { name: 'a/index.js', data: 'console.log(1)', crc: 0x12345678 }
    ]), root), /CRC/);
    assert.throws(() => ac.installZipBuffer(makeZip([
        { name: 'a/addon.json', data: '{}' }, { name: 'a/index.js', data: 'hello world', uncomp: 3 }
    ]), root), /实际解压大小|CRC|解压/);
    // 声明大小很小但实际 deflate 解压巨大：必须由真实输出上限拦截（不是信任 zip 头）
    const bomb = Buffer.alloc(129 * 1024 * 1024, 0x41);
    const bombZip = makeZip([{ name: 'a/addon.json', data: '{}' }, { name: 'a/bomb.bin', data: bomb, method: 8, uncomp: 1024, crc: crc32(bomb) }]);
    assert.throws(() => ac.installZipBuffer(bombZip, root), /体积|解压/);
    assert.deepEqual(fs.readdirSync(root), []);
});

test('installZipBuffer: force update is staged atomically; failed update keeps old version and cleans temp dirs', (t) => {
    const root = tempRoot(t);
    ac.installZipBuffer(makeZip([{ name: 'atomic-addon/addon.json', data: '{}' }, { name: 'atomic-addon/index.js', data: 'OLD_VERSION' }]), root);
    const badNew = makeZip([{ name: 'atomic-addon/addon.json', data: '{}' }, { name: 'atomic-addon/index.js', data: 'NEW_VERSION', crc: 0xdeadbeef }]);
    assert.throws(() => ac.installZipBuffer(badNew, root, { force: true }), /CRC/);
    assert.equal(fs.readFileSync(path.join(root, 'atomic-addon', 'index.js'), 'utf8'), 'OLD_VERSION');
    assert.deepEqual(fs.readdirSync(root), ['atomic-addon']);
    // 缺少入口的回滚
    assert.throws(() => ac.installZipBuffer(makeZip([{ name: 'atomic-addon/other.txt', data: 'no entry' }]), root, { force: true }), /缺少 index.js/);
    assert.equal(fs.readFileSync(path.join(root, 'atomic-addon', 'index.js'), 'utf8'), 'OLD_VERSION');
    // 成功更新
    ac.installZipBuffer(makeZip([{ name: 'atomic-addon/addon.json', data: '{}' }, { name: 'atomic-addon/index.js', data: 'NEW_VERSION' }]), root, { force: true });
    assert.equal(fs.readFileSync(path.join(root, 'atomic-addon', 'index.js'), 'utf8'), 'NEW_VERSION');
    assert.deepEqual(fs.readdirSync(root), ['atomic-addon']);
});

test('addon center transport: refuses plaintext HTTP to non-loopback and no remote script evaluation remains', async () => {
    await assert.rejects(ac._requestRaw('http://example.com/api.php'), /明文 HTTP/);
    await assert.rejects(ac._requestRaw('file:///etc/passwd'), /仅支持 http\/https/);
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'addoncenter.js'), 'utf8');
    assert.equal(src.includes("require('vm')"), false);
    assert.equal(src.includes('runInContext'), false);
    assert.equal(src.includes('aes.js'), false);
});
