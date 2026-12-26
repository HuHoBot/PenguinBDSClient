'use strict';

/**
 * 安全存储基础设施：
 *  - 原子写入 + 私密权限
 *  - 主密钥加载/生成（插件目录之外）
 *  - SecretBox：AES-256-GCM 字段/文件加密
 *  - SecretVault：加密凭据库
 *  - SecureJsonFile：整文件加密 JSON
 *  - scrypt 密码哈希
 *
 * 注意：这些能力保护静态数据（配置副本、备份、发行包等），不声称能抵御已控制
 * BDS 进程或主机的攻击者。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const KEY_ENV = 'HUHOBOT_MASTER_KEY';
const KEY_FILE_ENV = 'HUHOBOT_MASTER_KEY_FILE';
const ENVELOPE_FORMAT = 'huhobot-sealed';
const ENVELOPE_VERSION = 1;
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

function codedError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
}

function ensurePrivateDirSync(dir, mode = 0o700) {
    fs.mkdirSync(dir, { recursive: true, mode });
    try { fs.chmodSync(dir, mode); } catch (e) { /* Windows 上 chmod 能力有限 */ }
}

function safeUnlinkSync(file) {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (e) { /* ignore */ }
}

/**
 * 原子写入：同目录临时文件 -> fsync -> rename。失败时清理临时文件，不破坏旧文件。
 */
function atomicWriteFileSync(file, data, options = {}) {
    const mode = options.mode === undefined ? 0o600 : options.mode;
    const dir = path.dirname(file);
    if (options.ensureDir !== false) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'wx', mode);
        fs.writeFileSync(fd, data, { encoding: options.encoding || 'utf8' });
        try { fs.fsyncSync(fd); } catch (e) { /* 某些文件系统不支持 */ }
        fs.closeSync(fd);
        fd = null;
        try { fs.chmodSync(tmp, mode); } catch (e) { /* ignore */ }
        fs.renameSync(tmp, file);
        try { fs.chmodSync(file, mode); } catch (e) { /* ignore */ }
    } catch (e) {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e2) { /* ignore */ } }
        safeUnlinkSync(tmp);
        throw e;
    }
}

function atomicWriteJsonSync(file, obj, options = {}) {
    return atomicWriteFileSync(file, JSON.stringify(obj, null, 2) + '\n', options);
}

/** 默认用户级密钥路径（位于插件目录之外）。 */
function defaultMasterKeyPath(env = process.env) {
    if (env[KEY_FILE_ENV]) return path.resolve(env[KEY_FILE_ENV]);
    if (process.platform === 'win32') {
        const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        return path.join(base, 'HuHoBotPenguin', 'master.key');
    }
    const xdg = env.XDG_CONFIG_HOME;
    const base = xdg ? path.resolve(xdg) : path.join(os.homedir(), '.config');
    return path.join(base, 'huhobot', 'master.key');
}

function decodeMasterKey(text, label) {
    const s = String(text || '').trim();
    if (!/^[A-Za-z0-9+/=_-]+$/.test(s)) throw codedError('ERR_MASTER_KEY', label + ' 不是合法的 base64');
    let buf;
    try { buf = Buffer.from(s, 'base64'); } catch (e) { buf = null; }
    if (!buf || buf.length !== 32) throw codedError('ERR_MASTER_KEY', label + ' 必须解码为 32 字节');
    return buf;
}

/**
 * 加载主密钥；不存在时按需生成并写入用户级密钥文件。
 * 优先级：HUHOBOT_MASTER_KEY -> HUHOBOT_MASTER_KEY_FILE -> 平台默认用户级路径。
 * @returns {{key: Buffer, source: string, path: string|null, created: boolean}}
 */
function loadOrCreateMasterKey(options = {}) {
    const env = options.env || process.env;
    if (env[KEY_ENV]) {
        return { key: decodeMasterKey(env[KEY_ENV], KEY_ENV), source: 'env', path: null, created: false };
    }
    const file = options.keyFile || defaultMasterKeyPath(env);
    if (fs.existsSync(file)) {
        let raw;
        try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
            throw codedError('ERR_MASTER_KEY', '无法读取主密钥文件：' + e.message);
        }
        return { key: decodeMasterKey(raw, '主密钥文件'), source: 'file', path: file, created: false };
    }
    if (options.allowCreate === false) {
        throw codedError('ERR_MASTER_KEY_MISSING', '主密钥不存在：' + file);
    }
    ensurePrivateDirSync(path.dirname(file), 0o700);
    const key = crypto.randomBytes(32);
    // wx 独占创建，避免并发启动互相覆盖
    try {
        fs.writeFileSync(file, key.toString('base64') + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        try { fs.chmodSync(file, 0o600); } catch (e) { /* ignore */ }
        return { key, source: 'file-generated', path: file, created: true };
    } catch (e) {
        if (e && e.code === 'EEXIST') {
            const raw = fs.readFileSync(file, 'utf8');
            return { key: decodeMasterKey(raw, '主密钥文件'), source: 'file', path: file, created: false };
        }
        throw codedError('ERR_MASTER_KEY', '无法创建主密钥文件：' + e.message);
    }
}

class SecretBox {
    constructor(masterKey) {
        if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
            throw codedError('ERR_MASTER_KEY', '主密钥必须是 32 字节 Buffer');
        }
        const derived = crypto.hkdfSync('sha256', masterKey, Buffer.from('HuHoBotPenguin', 'utf8'), Buffer.from('secret-box:v1', 'utf8'), 32);
        this._key = Buffer.from(derived);
        this.fingerprint = crypto.createHash('sha256').update(this._key).digest('hex').slice(0, 32);
    }

    seal(plaintext, aad) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', this._key, iv);
        cipher.setAAD(Buffer.from(String(aad || ''), 'utf8'));
        const ct = Buffer.concat([cipher.update(Buffer.from(String(plaintext == null ? '' : plaintext), 'utf8')), cipher.final()]);
        const tag = cipher.getAuthTag();
        return 'v1.' + Buffer.concat([iv, tag, ct]).toString('base64');
    }

    open(token, aad) {
        try {
            const s = String(token || '');
            if (!s.startsWith('v1.')) throw new Error('bad prefix');
            const blob = Buffer.from(s.slice(3), 'base64');
            if (blob.length < 12 + 16) throw new Error('too short');
            const iv = blob.subarray(0, 12);
            const tag = blob.subarray(12, 28);
            const data = blob.subarray(28);
            const decipher = crypto.createDecipheriv('aes-256-gcm', this._key, iv);
            decipher.setAAD(Buffer.from(String(aad || ''), 'utf8'));
            decipher.setAuthTag(tag);
            return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
        } catch (e) {
            throw codedError('ERR_DECRYPT', '密文认证失败（密钥不匹配或数据损坏）');
        }
    }
}

function _checkName(ns, key) {
    if (!SAFE_NAME_RE.test(String(ns || '')) || !SAFE_NAME_RE.test(String(key || ''))) {
        throw codedError('ERR_VAULT_NAME', '非法的凭据命名空间或字段名');
    }
}

class SecretVault {
    /**
     * @param {object} opts {file, box, logger?}
     */
    constructor(opts) {
        this.file = opts.file;
        this.box = opts.box;
        this.log = opts.logger || (typeof logger !== 'undefined' ? logger : console);
        this._entries = {};
        if (fs.existsSync(this.file)) {
            let raw;
            try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {
                throw codedError('ERR_VAULT_CORRUPT', '凭据库无法解析：' + e.message);
            }
            if (!raw || raw.version !== 1 || !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
                throw codedError('ERR_VAULT_CORRUPT', '凭据库格式不支持');
            }
            if (raw.keyFingerprint && raw.keyFingerprint !== this.box.fingerprint) {
                throw codedError('ERR_KEY_MISMATCH', '主密钥与现有凭据库不匹配');
            }
            this._entries = raw.entries;
        }
    }

    _aad(ns, key) { return 'vault:v1:' + ns + ':' + key; }

    _flush() {
        ensurePrivateDirSync(path.dirname(this.file), 0o700);
        atomicWriteJsonSync(this.file, {
            version: 1,
            keyFingerprint: this.box.fingerprint,
            entries: this._entries
        }, { mode: 0o600 });
    }

    has(ns, key) {
        _checkName(ns, key);
        return Object.prototype.hasOwnProperty.call(this._entries, ns + '/' + key);
    }

    get(ns, key) {
        _checkName(ns, key);
        const id = ns + '/' + key;
        if (!Object.prototype.hasOwnProperty.call(this._entries, id)) return null;
        try {
            return this.box.open(this._entries[id], this._aad(ns, key));
        } catch (e) {
            throw codedError('ERR_DECRYPT', '凭据 ' + ns + '/' + key + ' 解密失败（主密钥不匹配或数据损坏）');
        }
    }

    set(ns, key, plaintext) {
        _checkName(ns, key);
        this._entries[ns + '/' + key] = this.box.seal(String(plaintext), this._aad(ns, key));
        this._flush();
    }

    delete(ns, key) {
        _checkName(ns, key);
        const id = ns + '/' + key;
        if (!Object.prototype.hasOwnProperty.call(this._entries, id)) return false;
        delete this._entries[id];
        this._flush();
        return true;
    }

    /** 使用新密钥重新加密全部条目（原子替换）。 */
    rotate(newBox) {
        if (!(newBox instanceof SecretBox)) throw codedError('ERR_MASTER_KEY', 'rotate 需要 SecretBox');
        const next = {};
        for (const [id, token] of Object.entries(this._entries)) {
            const idx = id.indexOf('/');
            const ns = id.slice(0, idx);
            const key = id.slice(idx + 1);
            const plain = this.box.open(token, this._aad(ns, key));
            next[id] = newBox.seal(plain, this._aad(ns, key));
        }
        this._entries = next;
        this.box = newBox;
        this._flush();
    }
}

function sealEnvelope(box, value, aad) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return {
        format: ENVELOPE_FORMAT,
        version: ENVELOPE_VERSION,
        alg: 'aes-256-gcm',
        data: box.seal(text, aad)
    };
}

function openEnvelope(box, envelope, aad) {
    if (!envelope || envelope.format !== ENVELOPE_FORMAT || envelope.version !== ENVELOPE_VERSION || typeof envelope.data !== 'string') {
        throw codedError('ERR_NOT_SEALED', '不是受支持的加密文件格式');
    }
    return box.open(envelope.data, aad);
}

class SecureJsonFile {
    constructor(opts) {
        this.file = opts.file;
        this.box = opts.box;
        this.aad = opts.aad || ('file:' + path.basename(this.file));
        this.log = opts.logger || (typeof logger !== 'undefined' ? logger : console);
    }

    exists() { return fs.existsSync(this.file); }

    read() {
        if (!fs.existsSync(this.file)) return null;
        let env;
        try { env = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {
            throw codedError('ERR_SEALED_CORRUPT', '加密文件损坏：' + e.message);
        }
        if (!env || env.format !== ENVELOPE_FORMAT) throw codedError('ERR_NOT_SEALED', '文件尚未加密');
        let text;
        try { text = openEnvelope(this.box, env, this.aad); } catch (e) {
            throw codedError('ERR_DECRYPT', '加密文件解密失败（主密钥不匹配或数据损坏）');
        }
        try { return JSON.parse(text); } catch (e) {
            throw codedError('ERR_SEALED_CORRUPT', '解密内容不是合法 JSON');
        }
    }

    write(value) {
        ensurePrivateDirSync(path.dirname(this.file), 0o700);
        const env = sealEnvelope(this.box, value, this.aad);
        atomicWriteJsonSync(this.file, env, { mode: 0o600 });
        // 回读验证：认证失败则抛出，不删除旧明文
        const back = this.read();
        if (JSON.stringify(back) !== JSON.stringify(value)) {
            throw codedError('ERR_SEALED_VERIFY', '加密文件回读校验失败');
        }
        return env;
    }
}

// ---- 密码哈希（scrypt） ----

const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 128 * 1024 * 1024 };

function _scrypt(password, salt, keylen, params) {
    return crypto.scryptSync(String(password), salt, keylen, {
        N: params.N, r: params.r, p: params.p, maxmem: params.maxmem || SCRYPT_PARAMS.maxmem
    });
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const derived = _scrypt(password, salt, SCRYPT_PARAMS.keylen, SCRYPT_PARAMS);
    return 'scrypt$N=' + SCRYPT_PARAMS.N + ',r=' + SCRYPT_PARAMS.r + ',p=' + SCRYPT_PARAMS.p +
        '$' + salt.toString('hex') + '$' + derived.toString('hex');
}

function isPasswordHash(value) {
    return typeof value === 'string' && /^scrypt\$N=\d+,r=\d+,p=\d+\$[0-9a-f]{32,}\$[0-9a-f]{64,}$/.test(value);
}

/** 校验密码；对缺失/格式错误的哈希也执行一次等价开销，减少时序和用户枚举差异。 */
function verifyPassword(password, stored) {
    const pwd = String(password == null ? '' : password);
    if (!isPasswordHash(stored)) {
        try { _scrypt(pwd, Buffer.alloc(16), 64, SCRYPT_PARAMS); } catch (e) { /* ignore */ }
        return false;
    }
    try {
        const parts = stored.split('$');
        const kv = {};
        for (const pair of parts[1].split(',')) {
            const [k, v] = pair.split('=');
            kv[k] = parseInt(v, 10);
        }
        if (!Number.isFinite(kv.N) || !Number.isFinite(kv.r) || !Number.isFinite(kv.p)) return false;
        // 限制参数上限，防止被篡改的哈希拖垮进程
        if (kv.N > 1048576 || kv.r > 32 || kv.p > 16 || kv.N < 1024) return false;
        const salt = Buffer.from(parts[2], 'hex');
        const expected = Buffer.from(parts[3], 'hex');
        const actual = crypto.scryptSync(pwd, salt, expected.length, {
            N: kv.N, r: kv.r, p: kv.p, maxmem: 256 * 1024 * 1024
        });
        return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    } catch (e) {
        return false;
    }
}

/** 常量时间比较字符串（长度不同直接返回 false）。 */
function safeEqual(a, b) {
    const ba = Buffer.from(String(a == null ? '' : a), 'utf8');
    const bb = Buffer.from(String(b == null ? '' : b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString('base64url');
}

/** 用一组已知敏感值清洗日志文本。 */
function redactText(text, secrets) {
    let out = String(text == null ? '' : text);
    for (const s of secrets || []) {
        if (typeof s !== 'string' || s.length < 4) continue;
        out = out.split(s).join('[REDACTED]');
    }
    return out;
}

module.exports = {
    KEY_ENV,
    KEY_FILE_ENV,
    ENVELOPE_FORMAT,
    ENVELOPE_VERSION,
    codedError,
    ensurePrivateDirSync,
    atomicWriteFileSync,
    atomicWriteJsonSync,
    safeUnlinkSync,
    defaultMasterKeyPath,
    loadOrCreateMasterKey,
    SecretBox,
    SecretVault,
    SecureJsonFile,
    sealEnvelope,
    openEnvelope,
    hashPassword,
    verifyPassword,
    isPasswordHash,
    safeEqual,
    randomToken,
    redactText,
    SCRYPT_PARAMS
};
