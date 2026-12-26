'use strict';

/**
 * 配置基础工具：根目录解析、类型化只读门面、点号键展平/还原。
 * 加载、schema 校验、凭据分离与原子写入由 config-service.js 负责。
 */

const path = require('path');

/** 插件根目录：node 后端的 __dirname 指向 lib/，上一级即插件根。 */
function root() {
    if (typeof __dirname !== 'undefined') return path.dirname(__dirname);
    if (typeof ll !== 'undefined' && ll.scriptsFolder) return ll.scriptsFolder;
    return process.cwd();
}

function configPath() {
    return path.join(root(), 'config.json');
}

function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
}

function fillMissing(cfg, defaults) {
    let changed = false;
    for (const [key, value] of Object.entries(defaults)) {
        if (!(key in cfg)) {
            cfg[key] = deepClone(value);
            changed = true;
        }
    }
    return changed;
}

/** 旧版 chat-format.post-prefix 迁移到 chat-format.start-with。 */
function migratePostPrefix(cfg) {
    if (!('chat-format.post-prefix' in cfg)) return false;
    if (!('chat-format.start-with' in cfg)) {
        cfg['chat-format.start-with'] = cfg['chat-format.post-prefix'];
    }
    delete cfg['chat-format.post-prefix'];
    return true;
}

/** 强类型读取门面，对齐 Java ConfigProvider 的用法。 */
class Config {
    constructor(raw, opts) {
        this.raw = raw;
        this._secretGetter = opts && typeof opts.getSecret === 'function' ? opts.getSecret : null;
    }

    /**
     * 读取加密凭据（仅 secret 类型字段）。凭据不保存在 config.json 中，
     * 由 config-service 注入的读取器从 SecretVault 解密。
     */
    getSecret(key, def) {
        if (!this._secretGetter) return def;
        const v = this._secretGetter(key, undefined);
        return v === undefined || v === null ? def : String(v);
    }

    getString(key, def) {
        const v = this.raw[key];
        return v === undefined || v === null ? def : String(v);
    }

    getInt(key, def) {
        const v = this.raw[key];
        if (v === undefined || v === null) return def;
        const n = typeof v === 'number' ? v : parseInt(v, 10);
        return Number.isNaN(n) ? def : n;
    }

    getBool(key, def) {
        const v = this.raw[key];
        if (v === undefined || v === null) return def;
        if (typeof v === 'boolean') return v;
        if (typeof v === 'number') return v !== 0;
        if (typeof v === 'string') {
            const s = v.trim().toLowerCase();
            if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
            if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '') return false;
        }
        return def;
    }

    getList(key) {
        const v = this.raw[key];
        return Array.isArray(v) ? v : [];
    }

    getSection(key) {
        const v = this.raw[key];
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    }
}

/** 嵌套 JSON（bot.app-id 风格，人类友好）展平为点号键映射。 */
function flatten(value, prefix, out) {
    for (const [key, item] of Object.entries(value)) {
        const p = prefix ? prefix + '.' + key : key;
        if (item && typeof item === 'object' && !Array.isArray(item)) {
            flatten(item, p, out);
        } else {
            out[p] = item;
        }
    }
    return out;
}

/** 点号键映射 还原为嵌套 JSON。 */
function nest(flat) {
    const result = {};
    for (const [key, value] of Object.entries(flat)) {
        const parts = key.split('.');
        let node = result;
        for (let i = 0; i < parts.length - 1; i++) {
            const part = parts[i];
            if (!node[part] || typeof node[part] !== 'object' || Array.isArray(node[part])) {
                node[part] = {};
            }
            node = node[part];
        }
        node[parts[parts.length - 1]] = value;
    }
    return result;
}

module.exports = { root, Config, flatten, nest };
