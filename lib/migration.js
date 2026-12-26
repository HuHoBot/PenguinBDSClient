'use strict';

/**
 * v1.8（标准版 config v6 / Llama config v8）到 v2 核心 + 插件数据布局的迁移。
 *
 * 原则：
 *  - 先写加密/哈希产物并回读验证，再重写配置，最后删除旧明文；
 *  - 每一步幂等，可安全重试；任何失败都保留旧文件；
 *  - 即使升级时没有安装 AI/WebUI 插件，也把其凭据/密码从核心配置中移走。
 */

const fs = require('fs');
const path = require('path');
const { flatten, nest } = require('./config');
const {
    atomicWriteJsonSync, SecureJsonFile, hashPassword, isPasswordHash, ensurePrivateDirSync
} = require('./secure-store');

const log = typeof logger !== 'undefined' ? logger : console;

const AAD_AI_CONTEXT = 'addons/huhobot-ai/contexts';
const AAD_CORE_STATE = 'addons/core/state:command-state';
const CORE_STATE_FILE = path.join('data', 'command-state.enc.json');
const AI_CONTEXT_FILE = path.join('data', 'addons', 'huhobot-ai', 'contexts.enc.json');

function readJsonObject(file) {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置文件根节点不是对象：' + file);
    return raw;
}

function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) parent[key] = {};
    return parent[key];
}

function mergeAddonConfig(targetFile, sectionName, legacySection, secretKeyName) {
    const existing = readJsonObject(targetFile) || {};
    const existingSection = existing[sectionName] && typeof existing[sectionName] === 'object' && !Array.isArray(existing[sectionName])
        ? existing[sectionName] : {};
    const incoming = {};
    for (const [k, v] of Object.entries(legacySection)) {
        if (k === secretKeyName) continue;
        incoming[k] = v;
    }
    // 已迁移后的值优先，保证重试不会覆盖用户之后修改的配置
    existing[sectionName] = Object.assign({}, incoming, existingSection);
    ensurePrivateDirSync(path.dirname(targetFile), 0o700);
    atomicWriteJsonSync(targetFile, existing, { mode: 0o600 });
}

/**
 * 迁移配置中的明文凭据与密码，以及根目录旧状态文件。
 * @param {object} opts {baseDir, vault, box, logger?}
 */
function migrateLegacyData(opts) {
    const baseDir = opts.baseDir;
    const vault = opts.vault;
    const box = opts.box;
    const logRef = opts.logger || log;
    const coreFile = path.join(baseDir, 'config.json');
    const nested = readJsonObject(coreFile);
    if (nested) {
        let dirty = false;
        // ---- 核心凭据 ----
        const bot = ensureObj(nested, 'bot');
        if (Object.prototype.hasOwnProperty.call(bot, 'secret')) {
            const val = bot.secret == null ? '' : String(bot.secret);
            if (val && !vault.has('core', 'bot.secret')) vault.set('core', 'bot.secret', val);
            delete bot.secret;
            dirty = true;
        }
        if (!nested.audit || typeof nested.audit !== 'object' || Array.isArray(nested.audit)) nested.audit = {};
        if (Object.prototype.hasOwnProperty.call(nested.audit, 'api-key')) {
            const val = nested.audit['api-key'] == null ? '' : String(nested.audit['api-key']);
            if (val && !vault.has('core', 'audit.api-key')) vault.set('core', 'audit.api-key', val);
            delete nested.audit['api-key'];
            dirty = true;
        }
        // ---- 旧 Llama AI 配置 ----
        if (nested.ai && typeof nested.ai === 'object' && !Array.isArray(nested.ai)) {
            const legacy = nested.ai;
            if (Object.prototype.hasOwnProperty.call(legacy, 'api-key')) {
                const val = legacy['api-key'] == null ? '' : String(legacy['api-key']);
                if (val && !vault.has('huhobot-ai', 'ai.api-key')) vault.set('huhobot-ai', 'ai.api-key', val);
            }
            const target = path.join(baseDir, 'data', 'addons', 'huhobot-ai', 'config.json');
            mergeAddonConfig(target, 'ai', legacy, 'api-key');
            delete nested.ai;
            dirty = true;
        }
        // ---- 旧 Llama WebUI 配置 ----
        if (nested.webui && typeof nested.webui === 'object' && !Array.isArray(nested.webui)) {
            const legacy = nested.webui;
            if (Object.prototype.hasOwnProperty.call(legacy, 'password')) {
                const val = legacy.password == null ? '' : String(legacy.password);
                if (val && !vault.has('huhobot-webui', 'webui.password')) {
                    vault.set('huhobot-webui', 'webui.password', isPasswordHash(val) ? val : hashPassword(val));
                }
            }
            const target = path.join(baseDir, 'data', 'addons', 'huhobot-webui', 'config.json');
            mergeAddonConfig(target, 'webui', legacy, 'password');
            delete nested.webui;
            dirty = true;
        }
        if (dirty) {
            // 最后才重写核心配置：此时凭据已安全落库/迁移
            atomicWriteJsonSync(coreFile, nested, { mode: 0o600 });
            logRef.info('[HuHoBotPenguin] 已完成旧配置迁移：凭据/密码已从 config.json 移出');
        }
    }

    // ---- 旧 AI 上下文（可能含群聊内容） ----
    const legacyContext = path.join(baseDir, 'ai-context.json');
    if (fs.existsSync(legacyContext)) {
        const targetFile = path.join(baseDir, AI_CONTEXT_FILE);
        const store = new SecureJsonFile({ file: targetFile, box, aad: AAD_AI_CONTEXT, logger: logRef });
        if (!store.exists()) {
            let data;
            try { data = JSON.parse(fs.readFileSync(legacyContext, 'utf8')); } catch (e) {
                throw new Error('旧 ai-context.json 无法解析，已保留原文件：' + e.message);
            }
            if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
            store.write(data); // 内部回读验证
            logRef.info('[HuHoBotPenguin] 已加密迁移 AI 对话上下文');
        } else {
            store.read(); // 目标已存在：必须能正常解密，否则不删除旧文件
        }
        fs.unlinkSync(legacyContext);
    }

    // ---- 旧 command-state.json ----
    const legacyState = path.join(baseDir, 'command-state.json');
    if (fs.existsSync(legacyState)) {
        const targetFile = path.join(baseDir, CORE_STATE_FILE);
        const store = new SecureJsonFile({ file: targetFile, box, aad: AAD_CORE_STATE, logger: logRef });
        if (!store.exists()) {
            let data;
            try { data = JSON.parse(fs.readFileSync(legacyState, 'utf8')); } catch (e) {
                throw new Error('旧 command-state.json 无法解析，已保留原文件：' + e.message);
            }
            if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
            store.write(data);
            logRef.info('[HuHoBotPenguin] 已加密迁移群分组状态');
        } else {
            store.read();
        }
        fs.unlinkSync(legacyState);
    }
}

module.exports = {
    migrateLegacyData,
    AAD_AI_CONTEXT,
    AAD_CORE_STATE,
    CORE_STATE_FILE,
    AI_CONTEXT_FILE
};
