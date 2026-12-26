'use strict';

/**
 * Schema 驱动的配置服务（核心与官方插件共用）。
 *
 *  - 每个命名空间（core / 插件 id）拥有独立配置文件和 schema
 *  - 非密配置以可读 JSON 存储；secret 字段只进 SecretVault；password 字段只存 scrypt 哈希（密封在 vault 中）
 *  - update 为局部更新，未知键/原型污染键/非法类型一律拒绝；写入为原子替换
 *  - 对外 read 永不返回 secret/password 原值，只返回 configured 状态
 */

const fs = require('fs');
const path = require('path');
const { Config, flatten, nest } = require('./config');
const {
    ensurePrivateDirSync, atomicWriteJsonSync, hashPassword, verifyPassword, isPasswordHash, codedError
} = require('./secure-store');

const log = typeof logger !== 'undefined' ? logger : console;
const SAFE_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_TYPES = new Set(['secret', 'password']);
const MASK_RE = /^(?:[*•]{4,}|__UNCHANGED__)$/;

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function inferType(key, def) {
    if (typeof def === 'boolean') return 'bool';
    if (typeof def === 'number') return 'number';
    if (Array.isArray(def)) {
        if (def.some((x) => x && typeof x === 'object')) return 'json';
        return 'csv';
    }
    return 'string';
}

function normalizeFields(defaults, metaFields) {
    const byKey = new Map();
    for (const [key, def] of Object.entries(defaults)) {
        if (key === 'config-version') continue;
        const type = inferType(key, def);
        const prefix = key.includes('.') ? key.split('.')[0] : 'general';
        byKey.set(key, {
            key,
            type,
            default: Array.isArray(def) ? def.slice() : def,
            label: key,
            group: prefix,
            description: ''
        });
    }
    for (const f of Array.isArray(metaFields) ? metaFields : []) {
        if (!f || typeof f.key !== 'string') throw codedError('ERR_CONFIG_SCHEMA', '字段定义缺少 key');
        if (!byKey.has(f.key)) throw codedError('ERR_CONFIG_SCHEMA', '字段 ' + f.key + ' 未在 defaults 中声明');
        const cur = byKey.get(f.key);
        const merged = Object.assign({}, cur, f);
        if (!merged.type) merged.type = cur.type;
        byKey.set(f.key, merged);
    }
    return byKey;
}

class ConfigService {
    /**
     * @param {object} opts {baseDir, vault, box, logger?}
     */
    constructor(opts) {
        this.baseDir = opts.baseDir;
        this.vault = opts.vault;
        this.box = opts.box;
        this.log = opts.logger || log;
        this._defs = new Map();
    }

    _fileFor(id) {
        if (id === 'core') return path.join(this.baseDir, 'config.json');
        return path.join(this.baseDir, 'data', 'addons', id, 'config.json');
    }

    /** 注册 schema 并加载/创建配置文件，返回该命名空间的 Config 门面。 */
    register(spec) {
        if (!spec || !SAFE_ID_RE.test(String(spec.id || '')) || String(spec.id).includes('..')) {
            throw codedError('ERR_CONFIG_SCHEMA', '非法插件 id');
        }
        const id = spec.id;
        if (this._defs.has(id)) throw codedError('ERR_CONFIG_SCHEMA', '配置命名空间重复注册：' + id);
        const defaults = Object.assign({}, spec.defaults || {});
        delete defaults['config-version'];
        const fields = normalizeFields(defaults, spec.fields);
        const version = Number.isInteger(spec.version) ? spec.version : 1;
        const def = {
            id,
            title: String(spec.title || id),
            description: String(spec.description || ''),
            version,
            defaults,
            fields,
            file: this._fileFor(id),
            raw: null,
            config: null
        };
        this._defs.set(id, def);
        this._load(def);
        return def.config;
    }

    _secretFields(def) {
        const out = [];
        for (const f of def.fields.values()) if (SECRET_TYPES.has(f.type)) out.push(f);
        return out;
    }

    _namespace(id) {
        return id === 'core' ? 'core' : id;
    }

    _load(def) {
        let disk = {};
        if (fs.existsSync(def.file)) {
            let text;
            try { text = fs.readFileSync(def.file, 'utf8'); } catch (e) {
                throw codedError('ERR_CONFIG_READ', '无法读取配置：' + e.message);
            }
            try { disk = JSON.parse(text); } catch (e) {
                throw codedError('ERR_CONFIG_CORRUPT', '配置文件 JSON 损坏：' + def.file);
            }
            if (!isPlainObject(disk)) throw codedError('ERR_CONFIG_CORRUPT', '配置文件根节点必须是对象');
        }
        const flat = flatten(disk, '', {});
        const previousVersion = typeof flat['config-version'] === 'number' ? flat['config-version'] : 0;
        let changed = false;
        // 清理不应出现在磁盘上的凭据键（迁移后遗留的已加密/已处理值）
        for (const f of this._secretFields(def)) {
            if (Object.prototype.hasOwnProperty.call(flat, f.key)) {
                delete flat[f.key];
                changed = true;
            }
        }
        for (const [key, value] of Object.entries(def.defaults)) {
            const field = def.fields.get(key);
            if (field && SECRET_TYPES.has(field.type)) continue;
            if (!(key in flat)) {
                flat[key] = Array.isArray(value) ? JSON.parse(JSON.stringify(value)) : value;
                changed = true;
            }
        }
        if (previousVersion !== def.version) {
            flat['config-version'] = def.version;
            changed = true;
        }
        if (changed || !fs.existsSync(def.file)) {
            this._write(def, flat);
            if (!fs.existsSync(def.file) || previousVersion === 0) {
                this.log.info('[HuHoBotPenguin] 已生成默认配置（' + def.id + ' v' + def.version + '）');
            } else if (previousVersion !== def.version) {
                this.log.info('[HuHoBotPenguin] 配置 ' + def.id + ' 已升级到 v' + def.version + '（旧版本：' + previousVersion + '）');
            }
        }
        def.raw = flat;
        def.config = this._makeFacade(def, flat);
    }

    _makeFacade(def, flat) {
        const vault = this.vault;
        const ns = this._namespace(def.id);
        const defaults = def.defaults;
        const getSecret = (key, fallback) => {
            const field = def.fields.get(key);
            if (!field || !SECRET_TYPES.has(field.type)) return fallback;
            const stored = vault.get(ns, key);
            return stored === null ? fallback : stored;
        };
        const config = new Config(flat, { getSecret });
        // secret 字段的默认值通过 getSecret 回退
        const origGetSecret = config.getSecret.bind(config);
        config.getSecret = (key, fallback) => {
            let v;
            try { v = getSecret(key, undefined); } catch (e) { throw e; }
            if (v !== undefined && v !== null) return v;
            if (fallback !== undefined) return fallback;
            return Object.prototype.hasOwnProperty.call(defaults, key) ? defaults[key] : '';
        };
        config.raw = flat;
        void origGetSecret;
        return config;
    }

    _write(def, flat) {
        const out = {};
        for (const [k, v] of Object.entries(flat)) {
            const f = def.fields.get(k);
            if (f && SECRET_TYPES.has(f.type)) continue;
            if (k.startsWith('__')) continue;
            out[k] = v;
        }
        ensurePrivateDirSync(path.dirname(def.file), 0o700);
        atomicWriteJsonSync(def.file, nest(out), { mode: 0o600 });
    }

    has(id) { return this._defs.has(id); }

    getConfig(id) {
        const def = this._defs.get(id);
        if (!def) throw codedError('ERR_CONFIG_UNKNOWN', '未注册的配置命名空间：' + id);
        return def.config;
    }

    schema(id) {
        const def = this._defs.get(id);
        if (!def) return null;
        return {
            id: def.id,
            title: def.title,
            description: def.description,
            version: def.version,
            fields: Array.from(def.fields.values()).map((f) => {
                const out = Object.assign({}, f);
                if (SECRET_TYPES.has(f.type)) out.default = '';
                return out;
            })
        };
    }

    listSchemas() {
        return Array.from(this._defs.keys()).map((id) => this.schema(id));
    }

    /** 管理员读取：不含任何凭据原值/哈希/密文，只给字段是否已配置。 */
    readRedacted(id) {
        const def = this._defs.get(id);
        if (!def) throw codedError('ERR_CONFIG_UNKNOWN', '未注册的配置命名空间：' + id);
        const secretStatus = {};
        for (const f of this._secretFields(def)) {
            secretStatus[f.key] = this.vault.has(this._namespace(id), f.key);
        }
        const nested = nest(Object.assign({}, def.raw));
        const config = {};
        for (const [k, v] of Object.entries(nested)) {
            if (k === 'config-version') continue;
            config[k] = v;
        }
        return { id: def.id, config, secretStatus, schema: this.schema(id) };
    }

    /** 返回可选公开配置（非密）用于前端/状态展示。 */
    readPublic(id) {
        return this.readRedacted(id).config;
    }

    _validateValue(field, value) {
        const t = field.type;
        const err = (msg) => codedError('ERR_CONFIG_INVALID', '字段 ' + field.key + ' 非法：' + msg);
        if (t === 'bool') {
            if (typeof value === 'boolean') return value;
            if (value === 'true' || value === 'on' || value === 1 || value === '1') return true;
            if (value === 'false' || value === 'off' || value === 0 || value === '0') return false;
            throw err('需要布尔值');
        }
        if (t === 'number' || t === 'step') {
            const n = typeof value === 'number' ? value : Number(String(value).trim());
            if (!Number.isFinite(n)) throw err('需要数字');
            if (typeof field.default === 'number' && Number.isInteger(field.default) && !Number.isInteger(n)) throw err('需要整数');
            if (field.min !== undefined && n < field.min) throw err('不能小于 ' + field.min);
            if (field.max !== undefined && n > field.max) throw err('不能大于 ' + field.max);
            return n;
        }
        if (t === 'csv') {
            let arr;
            if (Array.isArray(value)) arr = value.map((x) => String(x).trim()).filter(Boolean);
            else if (typeof value === 'string') arr = value.split(/[\n,，]/).map((x) => x.trim()).filter(Boolean);
            else throw err('需要逗号分隔文本或字符串数组');
            if (field.maxItems !== undefined && arr.length > field.maxItems) throw err('条目过多');
            return arr;
        }
        if (t === 'json') {
            let v = value;
            if (typeof value === 'string') {
                try { v = JSON.parse(value); } catch (e) { throw err('JSON 无法解析'); }
            }
            if (Array.isArray(field.default) && !Array.isArray(v)) throw err('需要数组');
            if (!Array.isArray(field.default) && !isPlainObject(v)) throw err('需要对象或数组');
            // 递归拒绝原型污染键（字符串形式的 JSON 也要检查解析后的实际结构）
            const stack = [v];
            while (stack.length) {
                const cur = stack.pop();
                if (!cur || typeof cur !== 'object') continue;
                for (const k of Object.keys(cur)) {
                    if (DANGEROUS_KEYS.has(k)) throw err('包含非法键名');
                    stack.push(cur[k]);
                }
            }
            return v;
        }
        if (t === 'select' || t === 'string' || t === 'textarea' || t === 'url') {
            if (typeof value !== 'string') throw err('需要字符串');
            if (field.maxLength !== undefined && value.length > field.maxLength) throw err('过长');
            if (t === 'select' && Array.isArray(field.options) && field.options.length && !field.options.includes(value)) {
                throw err('不在可选值范围内');
            }
            if (t === 'url' && value.trim() !== '') {
                let u;
                try { u = new URL(value); } catch (e) { throw err('URL 非法'); }
                if (u.protocol !== 'http:' && u.protocol !== 'https:') throw err('仅支持 http/https');
                if (u.username || u.password) throw err('URL 不能内嵌凭据');
            }
            if (field.pattern) {
                let re;
                try { re = new RegExp(field.pattern); } catch (e) { re = null; }
                if (re && !re.test(value)) throw err('格式不符合要求');
            }
            return value;
        }
        throw err('未知字段类型');
    }

    /**
     * 局部更新：仅接受 schema 中声明过的键。secret/password 字段写入 vault，不落配置 JSON。
     * secret/password：undefined 或空/掩码 = 保持不变；null = 清除；其它字符串 = 设置。
     * @param {string} id
     * @param {object} patch 嵌套或点号键对象
     * @returns {{id:string,config:object,secretStatus:object,schema:object,changed:string[]}}
     */
    update(id, patch) {
        const def = this._defs.get(id);
        if (!def) throw codedError('ERR_CONFIG_UNKNOWN', '未注册的配置命名空间：' + id);
        if (!isPlainObject(patch)) throw codedError('ERR_CONFIG_INVALID', '更新内容必须是对象');
        if (JSON.stringify(patch).length > 512 * 1024) throw codedError('ERR_CONFIG_INVALID', '更新内容过大');
        // 安全检查原始 JSON 文本中的危险键
        const rawText = JSON.stringify(patch);
        if (/"(__proto__|constructor|prototype)"\s*:/.test(rawText)) throw codedError('ERR_CONFIG_INVALID', '包含非法键名');
        const flatPatch = flatten(patch, '', {});
        const next = Object.assign({}, def.raw);
        const changed = [];
        const secretWrites = [];
        const vaultNs = this._namespace(id);
        for (const [key, value] of Object.entries(flatPatch)) {
            if (key === 'config-version') continue;
            if (DANGEROUS_KEYS.has(key)) throw codedError('ERR_CONFIG_INVALID', '包含非法键名');
            const field = def.fields.get(key);
            if (!field) throw codedError('ERR_CONFIG_INVALID', '未知配置项：' + key);
            if (field.type === 'secret') {
                if (value === undefined) continue;
                if (value === null) { secretWrites.push({ key, op: 'delete' }); changed.push(key); continue; }
                if (typeof value !== 'string') throw codedError('ERR_CONFIG_INVALID', '字段 ' + key + ' 必须为字符串');
                if (value === '' || MASK_RE.test(value) || value === '[REDACTED]') continue;
                if (value.length > 8192) throw codedError('ERR_CONFIG_INVALID', '字段 ' + key + ' 过长');
                secretWrites.push({ key, op: 'set', value });
                changed.push(key);
                continue;
            }
            if (field.type === 'password') {
                if (value === undefined) continue;
                if (value === null) { secretWrites.push({ key, op: 'delete' }); changed.push(key); continue; }
                if (typeof value !== 'string') throw codedError('ERR_CONFIG_INVALID', '字段 ' + key + ' 必须为字符串');
                if (value === '' || MASK_RE.test(value)) continue;
                if (value.length < 8 || value.length > 1024) throw codedError('ERR_CONFIG_INVALID', '字段 ' + key + ' 长度需在 8~1024 之间');
                secretWrites.push({ key, op: 'set', value, password: true });
                changed.push(key);
                continue;
            }
            if (value === undefined) continue;
            const validated = this._validateValue(field, value);
            if (JSON.stringify(next[key]) !== JSON.stringify(validated)) {
                next[key] = validated;
                changed.push(key);
            }
        }
        if (!changed.length) return this.readRedacted(id);
        // 凭据先落加密库，再写普通配置；任何一步失败都保留旧文件。
        for (const w of secretWrites) {
            if (w.op === 'delete') this.vault.delete(vaultNs, w.key);
            else this.vault.set(vaultNs, w.key, w.password ? hashPassword(w.value) : w.value);
        }
        this._write(def, next);
        def.raw = next;
        def.config = this._makeFacade(def, next);
        return this.readRedacted(id);
    }

    /** 校验 password 字段（WebUI 仅通过此接口验证登录密码）。 */
    verifyPassword(id, key, candidate) {
        const def = this._defs.get(id);
        if (!def) return false;
        const field = def.fields.get(key);
        if (!field || field.type !== 'password') return false;
        let stored = null;
        try { stored = this.vault.get(this._namespace(id), key); } catch (e) { return false; }
        if (!stored || !isPasswordHash(stored)) {
            // 仍然执行等价开销
            verifyPassword(candidate, '');
            return false;
        }
        return verifyPassword(candidate, stored);
    }

    hasPassword(id, key) {
        const def = this._defs.get(id);
        if (!def) return false;
        const f = def.fields.get(key);
        if (!f || f.type !== 'password') return false;
        return this.vault.has(this._namespace(id), key);
    }

    /** 测试/运维：导出某命名空间是否注册等元信息。 */
    ids() { return Array.from(this._defs.keys()); }

    /** 插件卸载时撤销其 schema 注册（不删除磁盘数据）。 */
    unregister(id) {
        if (id === 'core') return false;
        return this._defs.delete(id);
    }
}

module.exports = { ConfigService, isPlainObject, inferType, normalizeFields, DANGEROUS_KEYS, MASK_RE, SAFE_ID_RE };
