'use strict';

/**
 * HuHoBot 附属插件中心客户端（https://addon.txssb.cn）。
 * 零 npm 依赖：HTTPS 拉 JSON / 二进制，自实现最小 zip 解压（store + deflate）。
 * 站点有 slowAES Cookie 防爬，本模块会自动解挑战并带 Cookie 重试。
 *
 * API：https://addon.txssb.cn/api.php?action=list|detail|fetch&id=
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');

const log = typeof logger !== 'undefined' ? logger : console;

const DEFAULT_API = 'https://addon.txssb.cn/api.php';
const LIST_CACHE_MS = 5 * 60 * 1000;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 128 * 1024 * 1024;
const MAX_ZIP_FILES = 512;
const MAX_RESPONSE_BYTES = MAX_ZIP_BYTES + 1024 * 1024;
const MAX_REDIRECTS = 5;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

let listCache = { at: 0, key: '', data: null };
/** 站点 __test Cookie（跨请求复用） */
let siteCookie = '';

function apiUrl(apiBase, params) {
    const u = new URL(String(apiBase || DEFAULT_API));
    for (const k of Object.keys(params || {})) {
        if (params[k] !== undefined && params[k] !== null && params[k] !== '') {
            u.searchParams.set(k, String(params[k]));
        }
    }
    return u.toString();
}

function parseSetCookie(headers, host) {
    const raw = headers && headers['set-cookie'];
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    for (const c of list) {
        const m = String(c).match(/(?:^|;\s*)__test=([^;]+)/i);
        if (m) {
            siteCookie = m[1];
            log.info('[HuHoBotPenguin] 插件中心防爬 Cookie 已获取（' + siteCookie.slice(0, 16) + '…）');
        }
    }
}

function isChallengeHtml(buf) {
    const s = buf.toString('utf8');
    return s.indexOf('slowAES') >= 0 && s.indexOf('toNumbers') >= 0;
}

function toNumbersHex(d) {
    const e = [];
    String(d).replace(/(..)/g, (hex) => { e.push(parseInt(hex, 16)); return ''; });
    return e;
}

function toHexFromArr(arr) {
    let e = '';
    for (let i = 0; i < arr.length; i++) {
        const v = arr[i] & 0xff;
        e += (v < 16 ? '0' : '') + v.toString(16);
    }
    return e.toLowerCase();
}

/** 解析 challenge HTML 并更新 siteCookie；返回下一次跳转 URL（含 ?i=） */
async function solveChallenge(html, currentUrl) {
    const hexes = [];
    const re = /toNumbers\("([0-9a-f]+)"\)/g;
    let m;
    while ((m = re.exec(html))) hexes.push(m[1]);
    if (hexes.length < 3) throw new Error('无法解析防爬挑战参数');
    const a = toNumbersHex(hexes[0]);
    const b = toNumbersHex(hexes[1]);
    const c = toNumbersHex(hexes[2]);
    // 站点 slowAES challenge 等价于 AES-CBC/PKCS#7：key/iv/ciphertext 均为 hex。
    // 使用 Node 内置 OpenSSL 实现，绝不再下载并执行远端脚本。
    if (![16, 24, 32].includes(a.length) || b.length !== 16 || !c.length || c.length % 16 !== 0) {
        throw new Error('防爬挑战参数长度非法');
    }
    let dec;
    try {
        const decipher = crypto.createDecipheriv('aes-' + (a.length * 8) + '-cbc', Buffer.from(a), Buffer.from(b));
        dec = Buffer.concat([decipher.update(Buffer.from(c)), decipher.final()]);
        siteCookie = toHexFromArr(Array.from(dec));
    } catch (e) {
        throw new Error('防爬挑战解密失败');
    }
    const loc = html.match(/location\.href="([^"]+)"/);
    return loc ? new URL(loc[1], currentUrl).toString() : currentUrl;
}

function requestRaw(url, { method = 'GET', timeout = 30000, cookie, redirects = 0, maxBytes = MAX_RESPONSE_BYTES } = {}) {
    return new Promise((resolve, reject) => {
        let u;
        try {
            u = new URL(url);
        } catch (e) {
            reject(new Error('非法 URL：' + url));
            return;
        }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            reject(new Error('仅支持 http/https 地址'));
            return;
        }
        if (u.username || u.password) {
            reject(new Error('API 地址不能内嵌凭据'));
            return;
        }
        if (u.protocol === 'http:' && !isLoopbackHostname(u.hostname)) {
            reject(new Error('插件中心/模型接口禁止使用明文 HTTP'));
            return;
        }
        const cookieVal = cookie !== undefined ? cookie : (siteCookie ? '__test=' + siteCookie : '');
        const lib = u.protocol === 'http:' ? http : https;
        const req = lib.request(
            {
                protocol: u.protocol,
                hostname: u.hostname,
                port: u.port || (u.protocol === 'http:' ? 80 : 443),
                path: u.pathname + u.search,
                method,
                headers: {
                    'User-Agent': UA,
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                    'Referer': u.origin + '/',
                    ...(cookieVal ? { Cookie: cookieVal } : {})
                },
                timeout
            },
            (res) => {
                const status = res.statusCode || 0;
                if (res.headers['set-cookie']) parseSetCookie(res.headers, u.hostname);
                if (status >= 300 && status < 400 && res.headers.location) {
                    res.resume();
                    if (redirects >= MAX_REDIRECTS) { reject(new Error('重定向次数过多')); return; }
                    let next;
                    try { next = new URL(res.headers.location, url); } catch (e) { reject(new Error('重定向地址非法')); return; }
                    if (next.protocol !== 'http:' && next.protocol !== 'https:') { reject(new Error('重定向到不支持的协议')); return; }
                    // 不向异源转发站点 Cookie
                    const nextCookie = next.origin === u.origin ? cookieVal : '';
                    requestRaw(next.toString(), { method: 'GET', timeout, cookie: nextCookie, redirects: redirects + 1, maxBytes }).then(resolve, reject);
                    return;
                }
                const chunks = [];
                let total = 0;
                let aborted = false;
                res.on('data', (c) => {
                    if (aborted) return;
                    total += c.length;
                    if (total > maxBytes) {
                        aborted = true;
                        res.destroy();
                        reject(new Error('响应体过大，已中止下载'));
                        return;
                    }
                    chunks.push(c);
                });
                res.on('end', () => {
                    if (aborted) return;
                    const buf = Buffer.concat(chunks);
                    resolve({ status, headers: res.headers, buffer: buf, url });
                });
                res.on('error', (e) => { if (!aborted) { aborted = true; reject(e); } });
            }
        );
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('请求超时：' + url)));
        req.end();
    });
}

function isLoopbackHostname(host) {
    const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/** 带防爬处理的请求：JSON 或二进制。 */
async function requestSmart(url, { timeout = 30000, maxChallenge = 8 } = {}) {
    let cur = url;
    for (let i = 0; i <= maxChallenge; i++) {
        const r = await requestRaw(cur, { timeout });
        const textHead = r.buffer.length > 0 && r.buffer.length < 8000 && r.buffer[0] !== 0x50;
        if (textHead && isChallengeHtml(r.buffer)) {
            cur = await solveChallenge(r.buffer.toString('utf8'), cur);
            continue;
        }
        if (r.status < 200 || r.status >= 300) {
            throw new Error('HTTP ' + r.status + '：' + r.buffer.toString('utf8').slice(0, 200));
        }
        return r;
    }
    throw new Error('防爬挑战次数过多，请稍后重试');
}

async function requestJson(url) {
    const r = await requestSmart(url);
    const text = r.buffer.toString('utf8');
    if (isChallengeHtml(r.buffer)) {
        throw new Error('防爬挑战未通过，请稍后重试');
    }
    try {
        return JSON.parse(text);
    } catch (e) {
        throw new Error('响应不是 JSON：' + text.slice(0, 200));
    }
}

/**
 * 获取插件列表。
 * @returns {Promise<{plugins:Array,total:number}>}
 */
async function listPlugins(apiBase, { search, tag } = {}) {
    const key = String(apiBase || '') + '|' + String(search || '') + '|' + String(tag || '');
    if (listCache.data && listCache.key === key && Date.now() - listCache.at < LIST_CACHE_MS) {
        return listCache.data;
    }
    const url = apiUrl(apiBase, { action: 'list', search, tag });
    const data = await requestJson(url);
    const plugins = Array.isArray(data.plugins) ? data.plugins : [];
    const result = { plugins, total: typeof data.total === 'number' ? data.total : plugins.length };
    listCache = { at: Date.now(), key, data: result };
    return result;
}

async function pluginDetail(apiBase, id) {
    return requestJson(apiUrl(apiBase, { action: 'detail', id }));
}

// ---- 最小 ZIP 解压（store=0 / deflate=8） ----

function readZipEntries(buf) {
    // 找 EOCD
    let eocd = -1;
    const min = Math.max(0, buf.length - 22 - 65535);
    for (let i = buf.length - 22; i >= min; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new Error('不是有效的 zip（缺少 EOCD）');

    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    const entries = [];
    for (let n = 0; n < count; n++) {
        if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) {
            throw new Error('zip 目录项损坏');
        }
        const madeBy = buf.readUInt16LE(off + 4);
        const flags = buf.readUInt16LE(off + 8);
        const method = buf.readUInt16LE(off + 10);
        const crc = buf.readUInt32LE(off + 16);
        const compSize = buf.readUInt32LE(off + 20);
        const uncompSize = buf.readUInt32LE(off + 24);
        const nameLen = buf.readUInt16LE(off + 28);
        const extraLen = buf.readUInt16LE(off + 30);
        const commentLen = buf.readUInt16LE(off + 32);
        const externalAttrs = buf.readUInt32LE(off + 38);
        const localOff = buf.readUInt32LE(off + 42);
        if (off + 46 + nameLen + extraLen + commentLen > buf.length) throw new Error('zip 目录项越界');
        if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) throw new Error('不支持 ZIP64');
        const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
        entries.push({ name, method, flags, crc, compSize, uncompSize, localOff, madeBy, externalAttrs });
        off += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function extractZipEntry(buf, entry, maxOut) {
    if (entry.flags & 0x1) throw new Error('拒绝安装加密的 zip 条目');
    if (entry.method !== 0 && entry.method !== 8) throw new Error('不支持的压缩方式 ' + entry.method + '：' + entry.name);
    const lo = entry.localOff;
    if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) {
        throw new Error('zip 本地头损坏：' + entry.name);
    }
    const nameLen = buf.readUInt16LE(lo + 26);
    const extraLen = buf.readUInt16LE(lo + 28);
    const dataStart = lo + 30 + nameLen + extraLen;
    if (dataStart + entry.compSize > buf.length) throw new Error('zip 条目数据越界：' + entry.name);
    const raw = buf.slice(dataStart, dataStart + entry.compSize);
    let out;
    if (entry.method === 0) {
        if (raw.length > maxOut) throw new Error('解压后体积超过限制');
        out = raw;
    } else {
        try {
            out = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, maxOut) });
        } catch (e) {
            if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e.code === 'ERR_OUT_OF_RANGE')) throw new Error('解压后体积超过限制：' + entry.name);
            throw new Error('zip 解压失败（数据损坏或压缩炸弹）：' + entry.name);
        }
    }
    if (out.length !== entry.uncompSize) throw new Error('zip 实际解压大小与目录声明不一致：' + entry.name);
    if (out.length > maxOut) throw new Error('解压后体积超过限制');
    if (crc32(out) !== (entry.crc >>> 0)) throw new Error('zip 条目 CRC 校验失败：' + entry.name);
    return out;
}

const RESERVED_WIN_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 严格校验 zip 内相对路径：禁止穿越、绝对路径、盘符/UNC、ADS、控制字符与 Windows 保留名。 */
function validateZipEntryName(name) {
    const raw = String(name || '');
    if (!raw || raw.includes('\0')) throw new Error('非法 zip 路径：空或包含 NUL');
    if (raw.includes('\\')) throw new Error('非法 zip 路径：反斜杠未规范化');
    if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new Error('非法 zip 路径：绝对路径或盘符：' + raw);
    const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
    for (const part of trimmed.split('/')) {
        if (!part || part === '.' || part === '..') throw new Error('非法 zip 路径：' + raw);
        if (/[\x00-\x1f\x7f]/.test(part)) throw new Error('非法 zip 路径：控制字符');
        if (part.includes(':')) throw new Error('非法 zip 路径：不支持 NTFS 数据流');
        if (/[. ]$/.test(part)) throw new Error('非法 zip 路径：尾部点/空格');
        if (RESERVED_WIN_RE.test(part)) throw new Error('非法 zip 路径：Windows 保留名');
    }
    return raw;
}

/** 安全路径：经过严格校验后拼接到目标目录。 */
function safeJoin(baseDir, rel) {
    validateZipEntryName(rel);
    const out = path.resolve(baseDir, rel);
    const base = path.resolve(baseDir) + path.sep;
    if (!out.startsWith(base)) throw new Error('非法 zip 路径：' + rel);
    return out;
}

/**
 * 从 zip 缓冲安装到目标目录。
 * zip 内可有或没有一层顶层目录；有则剥掉一层。
 * @returns {string[]} 写入的相对文件列表
 */
function installZipBuffer(buf, destRoot, { force = false } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length > MAX_ZIP_BYTES) {
        throw new Error('插件包过大，拒绝安装');
    }
    const allEntries = readZipEntries(buf);
    for (const e of allEntries) {
        validateZipEntryName(e.name);
        // 符号链接（仅 Unix 模式位有意义）
        const mode = (e.externalAttrs >>> 16) & 0xffff;
        if ((e.madeBy >>> 8) === 3 && (mode & 0xf000) === 0xa000) throw new Error('拒绝安装包含符号链接的插件包');
    }
    const entries = allEntries.filter((e) => !e.name.endsWith('/'));
    if (!entries.length) throw new Error('zip 为空');
    if (entries.length > MAX_ZIP_FILES) throw new Error('插件文件数量过多，拒绝安装');
    // 规范化后检测重复（含大小写不敏感文件系统冲突）
    const seenNames = new Set();
    for (const e of entries) {
        const k = e.name.normalize('NFC').toLowerCase();
        if (seenNames.has(k)) throw new Error('zip 包含重复条目：' + e.name);
        seenNames.add(k);
    }
    const expanded = entries.reduce((sum, e) => sum + (Number(e.uncompSize) || 0), 0);
    if (expanded > MAX_EXTRACTED_BYTES) throw new Error('插件解压后过大，拒绝安装');

    // 是否有统一顶层目录
    let prefix = '';
    const tops = new Set(entries.map((e) => e.name.split(/[/\\]/)[0]));
    if (tops.size === 1) {
        const only = tops.values().next().value;
        const allUnder = entries.every((e) => e.name.startsWith(only + '/'));
        if (allUnder) prefix = only + '/';
    }

    // 目标插件目录名
    let folderName = prefix ? prefix.replace(/\/$/, '') : null;
    if (!folderName) {
        // 从 addon.json / index.js 推断
        for (const e of entries) {
            if (/(^|\/)addon\.json$/i.test(e.name)) {
                try {
                    const j = JSON.parse(extractZipEntry(buf, e, 65536).toString('utf8'));
                    if (j && j.name) folderName = String(j.name).trim();
                } catch (e2) { /* ignore */ }
            }
        }
        if (!folderName) folderName = 'imported-addon';
    }
    // 清洗目录名
    folderName = String(folderName).replace(/[^\w.-]/g, '_').slice(0, 64) || 'imported-addon';
    if (folderName === '.' || folderName === '..' || RESERVED_WIN_RE.test(folderName)) folderName = 'imported-addon';

    const destDir = path.join(destRoot, folderName);
    if (fs.existsSync(destDir)) {
        if (!force) {
            const err = new Error('目录已存在：' + folderName);
            err.code = 'EEXIST';
            err.folder = folderName;
            throw err;
        }
    }
    fs.mkdirSync(destRoot, { recursive: true });
    const token = crypto.randomBytes(8).toString('hex');
    const stagingDir = path.join(destRoot, '.staging-' + token);
    const backupDir = path.join(destRoot, '.backup-' + token);
    const written = [];
    let backedUp = false;
    try {
        fs.mkdirSync(stagingDir, { recursive: false });
        let actualTotal = 0;
        for (const e of entries) {
            const rel = prefix && e.name.startsWith(prefix) ? e.name.slice(prefix.length) : e.name;
            if (!rel) continue;
            const remaining = MAX_EXTRACTED_BYTES - actualTotal;
            if (remaining <= 0) throw new Error('解压后体积超过限制');
            const data = extractZipEntry(buf, e, remaining);
            actualTotal += data.length;
            if (actualTotal > MAX_EXTRACTED_BYTES) throw new Error('解压后体积超过限制');
            const out = safeJoin(stagingDir, rel);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, data, { mode: 0o600 });
            written.push(folderName + '/' + rel);
        }
        // 校验入口（完整解压并校验之后才替换线上目录）
        const hasIndex = fs.existsSync(path.join(stagingDir, 'index.js'));
        const hasAddonJson = fs.existsSync(path.join(stagingDir, 'addon.json'));
        if (!hasIndex && !hasAddonJson) throw new Error('安装包缺少 index.js / addon.json，已回滚：' + folderName);
        if (fs.existsSync(destDir)) {
            fs.renameSync(destDir, backupDir);
            backedUp = true;
        }
        fs.renameSync(stagingDir, destDir);
        if (backedUp) {
            try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch (e) { /* 备份清理失败不影响新版本 */ }
            backedUp = false;
        }
        return { folder: folderName, dir: destDir, files: written };
    } catch (e) {
        // 回滚：删除残留 staging；若旧目录被移走但新目录未就位则恢复旧目录
        try { if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (e2) { /* ignore */ }
        if (backedUp && fs.existsSync(backupDir) && !fs.existsSync(destDir)) {
            try { fs.renameSync(backupDir, destDir); } catch (e3) { /* ignore */ }
        }
        throw e;
    }
}

/**
 * 下载并安装插件。
 * @param {object} opts
 * @param {string} opts.apiBase
 * @param {string} opts.id 插件 ID
 * @param {string} opts.installRoot addons 根目录
 * @param {boolean} [opts.force]
 * @returns {Promise<{id,name,version,folder,dir,files}>}
 */
async function downloadAndInstall({ apiBase, id, installRoot, force = false }) {
    if (!id) throw new Error('缺少插件 ID');
    if (!installRoot) throw new Error('缺少安装目录');

    // 详情（取名称用于回执）
    let meta = null;
    try {
        const d = await pluginDetail(apiBase, id);
        meta = d && d.plugin ? d.plugin : d;
    } catch (e) {
        log.warn('[HuHoBotPenguin] 获取插件详情失败（继续下载）：' + e.message);
    }

    const url = apiUrl(apiBase, { action: 'fetch', id });
    const r = await requestSmart(url, { timeout: 60000 });
    const ct = String((r.headers && r.headers['content-type']) || '');
    if (r.buffer.length < 100) throw new Error('下载内容过小，可能不是插件包');
    // zip 魔数 PK
    if (r.buffer[0] !== 0x50 || r.buffer[1] !== 0x4b) {
        throw new Error('下载内容不是 zip（Content-Type: ' + ct + '）');
    }

    fs.mkdirSync(installRoot, { recursive: true });
    const result = installZipBuffer(r.buffer, installRoot, { force });
    return {
        id: String(id),
        name: (meta && (meta.name || meta.title)) || result.folder,
        version: (meta && meta.version) || '',
        folder: result.folder,
        dir: result.dir,
        files: result.files
    };
}

function clearListCache() {
    listCache = { at: 0, key: '', data: null };
}

/** 是否 LLSE/LSE 插件（server_type 含 LSE/LLSE/NODE 即可；空视为兼容）。 */
function isLsePlugin(plugin) {
    if (!plugin) return false;
    const t = String(plugin.server_type || plugin.serverType || '').trim().toUpperCase();
    if (!t) return true;
    return t === 'LSE' || t === 'LLSE' || t.indexOf('LSE') >= 0 || t.indexOf('NODE') >= 0;
}

/** 简单版本比较：a>b 返回 1，a<b 返回 -1，相等或无法解析返回 0。 */
function compareVersions(a, b) {
    const pa = String(a || '').trim().split(/[.\-+]/).filter(Boolean);
    const pb = String(b || '').trim().split(/[.\-+]/).filter(Boolean);
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
        const x = parseInt(pa[i], 10);
        const y = parseInt(pb[i], 10);
        const nx = Number.isNaN(x) ? 0 : x;
        const ny = Number.isNaN(y) ? 0 : y;
        if (nx > ny) return 1;
        if (nx < ny) return -1;
    }
    return 0;
}

module.exports = {
    DEFAULT_API,
    listPlugins,
    pluginDetail,
    downloadAndInstall,
    installZipBuffer,
    clearListCache,
    apiUrl,
    isLsePlugin,
    compareVersions,
    // 内部函数仅供测试/诊断
    _requestRaw: requestRaw,
    _validateZipEntryName: validateZipEntryName,
    _crc32: crc32
};
