'use strict';

/**
 * 附属插件目录加载器（SparkBridge3 模式）。
 *
 * 扫描 <插件根>/addons/ 下的每个子目录（含 index.js）或单个 .js 文件，
 * 在主插件初始化完成后加载，直接传入 API 上下文——
 * 无需 ll.imports、无需 manifest 依赖声明，也没有跨插件加载顺序问题。
 *
 * 目录约定：
 *   addons/<名称>/index.js    入口：module.exports = function (addon) { ... }
 *                             （也兼容 exports.onLoad = function (addon) {}）
 *   addons/<名称>/addon.json  可选元数据 { name, version, description, author }
 *   addons/<名称>.js          单文件附属插件（文件名即插件名）
 *
 * 元数据会自动注册到 Adapter（WebUI「附属插件」页 / 群指令「已加载插件」可见）。
 * huhobot reload 时：先全部卸载（撤销监听器/命令/元数据）再重新加载，
 * require 缓存会被清除，保证改了代码立即生效。
 */

const fs = require('fs');
const path = require('path');

const log = typeof logger !== 'undefined' ? logger : console;

function parseVersion(v) {
    return String(v || '0.0.0').replace(/^v/i, '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
}
function compareSemver(a, b) {
    const pa = parseVersion(a); const pb = parseVersion(b);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
    return 0;
}
/** 支持空格分隔的 >=、>、<=、<、= 约束；空范围视为兼容。 */
function satisfiesRange(version, range) {
    const parts = String(range || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return true;
    for (const part of parts) {
        const m = part.match(/^(>=|<=|>|<|=)?(.+)$/);
        if (!m) return false;
        const op = m[1] || '=';
        const cmp = compareSemver(version, m[2]);
        if (op === '>=' && cmp < 0) return false;
        if (op === '>' && cmp <= 0) return false;
        if (op === '<=' && cmp > 0) return false;
        if (op === '<' && cmp >= 0) return false;
        if (op === '=' && cmp !== 0) return false;
    }
    return true;
}
function entryNameOf(ctx) { return (ctx && (ctx.entryName || ctx.name)) || ''; }

/** 单个附属插件的上下文：注册即记录，卸载时统一撤销。 */
class AddonContext {
    constructor(manager, meta, entryName) {
        this.manager = manager;
        this.name = meta.name;
        this.id = meta.id || meta.name;
        this.entryName = entryName || meta.name;
        this.meta = meta;
        this.dataDir = manager.host && manager.host.dataDirFor ? manager.host.dataDirFor(this.id) : null;
        this.host = manager.host && typeof manager.host.forAddon === 'function' ? manager.host.forAddon(this) : null;
        this.logger = {
            info: (...a) => log.info('[' + meta.name + '] ' + a.join(' ')),
            warn: (...a) => log.warn('[' + meta.name + '] ' + a.join(' ')),
            error: (...a) => log.error('[' + meta.name + '] ' + a.join(' ')),
            debug: (...a) => { if (typeof log.debug === 'function') log.debug('[' + meta.name + '] ' + a.join(' ')); }
        };
        this._recvIds = [];
        this._cmdIds = [];
        this._privateIds = [];
        this._joinIds = [];
        this._memberJoinIds = [];
        this._memberLeaveIds = [];
        this._botJoinIds = [];
        this._botLeaveIds = [];
        this._groupNotifyIds = [];
        this._interactionIds = [];
        this._readyIds = [];
        this._cmdKeys = [];
        this._regexIds = [];
        this._unmatchedIds = [];
        this._serviceNames = [];
        this._consoleSubs = [];
        this._unloadFns = [];
        this._unloaded = false;
    }

    /**
     * 注册本插件的配置 schema，返回仅作用于本命名空间的 Config 门面。
     * 必须在 handler 入口处调用一次；默认值/迁移/加密存储由核心配置服务统一处理。
     */
    configure(spec) {
        if (!this.host || !this.host.config) throw new Error('宿主配置服务不可用');
        if (this._configFacade) return this._configFacade;
        this._configFacade = this.host.config.register(Object.assign({}, spec, { id: this.id, title: spec.title || this.meta.name }));
        return this._configFacade;
    }

    /** 已注册的配置门面（configure 之后可用）。 */
    get config() { return this._configFacade || null; }

    /** 注册未命中消息兜底处理器；卸载时自动注销。 */
    onUnmatchedMessage(fn, opts) {
        const id = this.manager.adapter.onUnmatchedMessage(fn, opts);
        if (id > 0) this._unmatchedIds.push(id);
        return id;
    }

    offUnmatchedMessage(id) {
        this._unmatchedIds = this._unmatchedIds.filter((x) => x !== Number(id));
        return this.manager.adapter.offUnmatchedMessage(id);
    }

    /** 向其他插件提供服务实现（键为 <本插件 id>.<name>）。 */
    provide(name, api) {
        const key = this.manager.provideService(this.id, name, api);
        this._serviceNames.push(name);
        return key;
    }

    /** 获取其他插件提供的服务；不存在返回 null。 */
    getService(addonId, name) {
        return this.manager.getService(addonId, name);
    }

    /** 注册 `huhobot <subcommand>` 控制台子命令（handler(args) -> string）。 */
    registerConsoleSubcommand(name, handler) {
        if (!this.host || !this.host.console || typeof handler !== 'function') return false;
        const ok = this.host.console.registerSubcommand(this.id, name, handler);
        if (ok) this._consoleSubs.push(String(name).toLowerCase());
        return ok;
    }

    // ---- 事件监听（记录 id，卸载时自动注销） ----

    onRecvMsg(fn) { const id = this.manager.adapter.onRecvMsg(fn); this._recvIds.push(id); return id; }
    offRecvMsg(id) { this.manager.adapter.offRecvMsg(id); this._recvIds = this._recvIds.filter((x) => x !== id); }
    onBotCommand(fn) { const id = this.manager.adapter.onBotCommand(fn); this._cmdIds.push(id); return id; }
    offBotCommand(id) { this.manager.adapter.offBotCommand(id); this._cmdIds = this._cmdIds.filter((x) => x !== id); }
    onPrivateMsg(fn) { const id = this.manager.adapter.onPrivateMsg(fn); this._privateIds.push(id); return id; }
    offPrivateMsg(id) { this.manager.adapter.offPrivateMsg(id); this._privateIds = this._privateIds.filter((x) => x !== id); }
    onJoinRequest(fn) { const id = this.manager.adapter.onJoinRequest(fn); this._joinIds.push(id); return id; }
    offJoinRequest(id) { this.manager.adapter.offJoinRequest(id); this._joinIds = this._joinIds.filter((x) => x !== id); }
    onMemberJoin(fn) { const id = this.manager.adapter.onMemberJoin(fn); this._memberJoinIds.push(id); return id; }
    offMemberJoin(id) { this.manager.adapter.offMemberJoin(id); this._memberJoinIds = this._memberJoinIds.filter((x) => x !== id); }
    onMemberLeave(fn) { const id = this.manager.adapter.onMemberLeave(fn); this._memberLeaveIds.push(id); return id; }
    offMemberLeave(id) { this.manager.adapter.offMemberLeave(id); this._memberLeaveIds = this._memberLeaveIds.filter((x) => x !== id); }
    onBotJoinGroup(fn) { const id = this.manager.adapter.onBotJoinGroup(fn); this._botJoinIds.push(id); return id; }
    offBotJoinGroup(id) { this.manager.adapter.offBotJoinGroup(id); this._botJoinIds = this._botJoinIds.filter((x) => x !== id); }
    onBotLeaveGroup(fn) { const id = this.manager.adapter.onBotLeaveGroup(fn); this._botLeaveIds.push(id); return id; }
    offBotLeaveGroup(id) { this.manager.adapter.offBotLeaveGroup(id); this._botLeaveIds = this._botLeaveIds.filter((x) => x !== id); }
    onGroupNotifySwitch(fn) { const id = this.manager.adapter.onGroupNotifySwitch(fn); this._groupNotifyIds.push(id); return id; }
    offGroupNotifySwitch(id) { this.manager.adapter.offGroupNotifySwitch(id); this._groupNotifyIds = this._groupNotifyIds.filter((x) => x !== id); }
    onInteraction(fn) { const id = this.manager.adapter.onInteraction(fn); this._interactionIds.push(id); return id; }
    offInteraction(id) { this.manager.adapter.offInteraction(id); this._interactionIds = this._interactionIds.filter((x) => x !== id); }
    onReady(fn) { const id = this.manager.adapter.onReady(fn); this._readyIds.push(id); return id; }
    offReady(id) { this.manager.adapter.offReady(id); this._readyIds = this._readyIds.filter((x) => x !== id); }

    // ---- 命令注册（记录 key/id，卸载时自动注销） ----

    /**
     * 注册运行时命令。自动关联到本附属插件（等价于 5 参版 registerBotCommand）。
     * 也可显式传 addonName 覆盖：registerBotCommand(addonName, key, command, permission, pushMenu)。
     */
    registerBotCommand() {
        const args = Array.prototype.slice.call(arguments);
        let ok;
        if (args.length >= 5) {
            ok = this.manager.adapter.registerBotCommand.apply(this.manager.adapter, args);
            if (ok) this._cmdKeys.push(String(args[1] || '').trim());
        } else {
            ok = this.manager.adapter.registerBotCommand(this.name, args[0], args[1], args[2], args[3]);
            if (ok) this._cmdKeys.push(String(args[0] || '').trim());
        }
        return ok;
    }

    unregisterBotCommand(key) {
        const k = String(key || '').trim();
        this._cmdKeys = this._cmdKeys.filter((x) => x !== k);
        return this.manager.adapter.unregisterBotCommand(k);
    }

    registerRegexCommand(pattern, flags, handler) {
        const id = this.manager.adapter.registerRegexCommand(pattern, flags, handler);
        if (id > 0) this._regexIds.push(id);
        return id;
    }

    unregisterRegexCommand(id) {
        this._regexIds = this._regexIds.filter((x) => x !== id);
        return this.manager.adapter.unregisterRegexCommand(id);
    }

    /** 注册卸载回调（reload / 插件卸载时调用）。 */
    onUnload(fn) {
        if (typeof fn === 'function') this._unloadFns.push(fn);
    }

    // ---- 消息发送（透传） ----

    sendGroupText(groupOpenId, text, msgId) { return this.manager.adapter.sendGroupText(groupOpenId, text, msgId); }
    sendGroupMarkdown(groupOpenId, markdown, msgId, opts) { return this.manager.adapter.sendGroupMarkdown(groupOpenId, markdown, msgId, opts); }
    sendGroupKeyboard(groupOpenId, content, keyboard, msgId, opts) { return this.manager.adapter.sendGroupKeyboard(groupOpenId, content, keyboard, msgId, opts); }
    sendAllGroupsText(text) { return this.manager.adapter.sendAllGroupsText(text); }
    sendAllGroupsMarkdown(markdown) { return this.manager.adapter.sendAllGroupsMarkdown(markdown); }
    sendPrivateText(userOpenId, text, msgId) { return this.manager.adapter.sendPrivateText(userOpenId, text, msgId); }
    recallGroupMessage(groupOpenId, messageId) { return this.manager.adapter.recallGroupMessage(groupOpenId, messageId); }
    recallPrivateMessage(userOpenId, messageId) { return this.manager.adapter.recallPrivateMessage(userOpenId, messageId); }
    ackInteraction(interactionId, code) { return this.manager.adapter.ackInteraction(interactionId, code); }

    // ---- 群管理（透传，机器人需群管理员） ----

    muteMember(groupOpenId, memberOpenid, durationSeconds) {
        return this.manager.adapter.muteMember(groupOpenId, memberOpenid, durationSeconds);
    }

    unmuteMember(groupOpenId, memberOpenid) {
        return this.manager.adapter.unmuteMember(groupOpenId, memberOpenid);
    }

    getJoinRequests(groupOpenId, cursor, limit) {
        return this.manager.adapter.getJoinRequests(groupOpenId, cursor, limit);
    }

    approveJoinRequest(groupOpenId, memberOpenid, options) {
        return this.manager.adapter.approveJoinRequest(groupOpenId, memberOpenid, options);
    }

    // ---- 查询（透传） ----

    getAuthenticatedQq(groupOpenId, openId) { return this.manager.adapter.getAuthenticatedQq(groupOpenId, openId); }
    getBindingName(groupOpenId, openId) { return this.manager.adapter.getBindingName(groupOpenId, openId); }
    isAdmin(groupOpenId, openId) { return this.manager.adapter.isAdmin(groupOpenId, openId); }
    getBotInfo() { return this.manager.adapter.getBotInfo(); }
    getVersion() { return this.manager.adapter.getVersion(); }
    getGroups() { return this.manager.adapter.getGroups(); }

    // ---- 内部：统一卸载 ----

    _unload() {
        if (this._unloaded) return;
        this._unloaded = true;
        for (const fn of this._unloadFns) {
            try { fn(); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 ' + this.name + ' onUnload 回调出错：' + (e && e.stack || e));
            }
        }
        const a = this.manager.adapter;
        for (const id of this._recvIds) a.offRecvMsg(id);
        for (const id of this._cmdIds) a.offBotCommand(id);
        for (const id of this._privateIds) a.offPrivateMsg(id);
        for (const id of this._joinIds) a.offJoinRequest(id);
        for (const id of this._memberJoinIds) a.offMemberJoin(id);
        for (const id of this._memberLeaveIds) a.offMemberLeave(id);
        for (const id of this._botJoinIds) a.offBotJoinGroup(id);
        for (const id of this._botLeaveIds) a.offBotLeaveGroup(id);
        for (const id of this._groupNotifyIds) a.offGroupNotifySwitch(id);
        for (const id of this._interactionIds) a.offInteraction(id);
        for (const id of this._readyIds) a.offReady(id);
        for (const key of this._cmdKeys) a.unregisterBotCommand(key);
        for (const id of this._regexIds) a.unregisterRegexCommand(id);
        for (const id of this._unmatchedIds) a.offUnmatchedMessage(id);
        for (const name of this._serviceNames) this.manager.removeService(this.id, name);
        for (const name of this._consoleSubs) {
            if (this.manager.host && typeof this.manager.host._unregisterSubcommand === 'function') {
                this.manager.host._unregisterSubcommand(name);
            }
        }
        if (this.manager.host && this.manager.host.configService && this._configFacade) {
            this.manager.host.configService.unregister(this.id);
        }
        a.unregisterAddon(this.name);
        this._recvIds = []; this._cmdIds = []; this._privateIds = []; this._joinIds = [];
        this._memberJoinIds = []; this._memberLeaveIds = [];
        this._botJoinIds = []; this._botLeaveIds = [];
        this._groupNotifyIds = []; this._interactionIds = [];
        this._readyIds = []; this._cmdKeys = []; this._regexIds = []; this._unmatchedIds = [];
        this._serviceNames = []; this._consoleSubs = []; this._unloadFns = [];
    }
}

class AddonManager {
    /**
     * @param {object} adapter    Adapter 单例
     * @param {string} pluginRoot 插件根目录（addons/ 在其下）
     */
    constructor(adapter, pluginRoot, host) {
        this.adapter = adapter;
        this.dir = path.join(pluginRoot, 'addons');
        this.loaded = new Map(); // name -> AddonContext
        this.host = host || null;
        this._services = new Map();
    }

    provideService(addonId, name, api) {
        const n = String(name || '').trim();
        if (!n) return null;
        const key = addonId + '.' + n;
        this._services.set(key, api);
        return key;
    }

    getService(addonId, name) {
        return this._services.get(String(addonId) + '.' + String(name)) || null;
    }

    removeService(addonId, name) {
        return this._services.delete(String(addonId) + '.' + String(name));
    }

    /** 是否启用（features.load-addons，默认 true）。 */
    isEnabled(config) {
        return config ? config.getBool('features.load-addons', true) : true;
    }

    /** 扫描并加载 addons/ 目录下全部附属插件，返回成功加载数量。目录不存在时自动创建。 */
    loadAll() {
        let entries;
        try {
            if (!fs.existsSync(this.dir)) {
                // 首次运行自动创建 addons 目录，提示用户往里放附属插件
                fs.mkdirSync(this.dir, { recursive: true });
                log.info('[HuHoBotPenguin] 已创建附属插件目录：' + this.dir + '（将附属插件放入此目录即可自动加载）');
                return 0;
            }
            if (!fs.statSync(this.dir).isDirectory()) return 0;
            entries = fs.readdirSync(this.dir, { withFileTypes: true });
        } catch (e) {
            log.warn('[HuHoBotPenguin] 扫描 addons 目录失败：' + (e && e.message || e));
            return 0;
        }
        let count = 0;
        for (const ent of entries) {
            if (ent.isDirectory()) {
                if (this.load(ent.name)) count++;
            } else if (ent.isFile() && ent.name.endsWith('.js')) {
                if (this.load(ent.name.slice(0, -3))) count++;
            }
        }
        if (count > 0) log.info('[HuHoBotPenguin] 已加载 ' + count + ' 个附属插件（addons 目录）');
        return count;
    }

    /** 加载单个附属插件（目录名或 .js 文件名，不含扩展名）。 */
    load(entryName) {
        const dirPath = path.join(this.dir, entryName);
        const isDir = fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
        const entryPath = isDir ? path.join(dirPath, 'index.js') : path.join(this.dir, entryName + '.js');

        // 元数据：addon.json（可选），缺省用目录名
        let meta = { id: entryName, name: entryName, version: '', description: '', author: '', apiVersion: 0, permissions: [] };
        const manifestPath = path.join(dirPath, 'addon.json');
        if (isDir && fs.existsSync(manifestPath)) {
            try {
                const j = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                const rawId = String(j.id || entryName).trim();
                const safeId = /^[A-Za-z0-9_.-]{1,64}$/.test(rawId) && rawId !== '.' && rawId !== '..' && !rawId.includes('..')
                    ? rawId : entryName.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
                meta = {
                    id: safeId,
                    name: String(j.name || entryName).trim(),
                    version: String(j.version || '').trim(),
                    description: String(j.description || '').trim(),
                    author: String(j.author || '').trim(),
                    apiVersion: Number.isInteger(j.apiVersion) ? j.apiVersion : 0,
                    hostVersion: typeof j.hostVersion === 'string' ? j.hostVersion : '',
                    permissions: Array.isArray(j.permissions) ? j.permissions.map((x) => String(x)).filter(Boolean) : []
                };
            } catch (e) {
                log.warn('[HuHoBotPenguin] 附属插件 ' + entryName + ' 的 addon.json 解析失败，使用默认元数据：' + (e && e.message || e));
            }
        }
        if (!fs.existsSync(dirPath) && !fs.existsSync(entryPath)) {
            log.warn('[HuHoBotPenguin] 附属插件 ' + entryName + ' 不存在');
            return false;
        }

        if (meta.apiVersion && meta.apiVersion > 1) {
            log.error('[HuHoBotPenguin] 附属插件 ' + meta.name + ' 需要 apiVersion ' + meta.apiVersion + '，当前宿主仅支持 1，已跳过');
            return false;
        }
        if (meta.hostVersion && this.host && !satisfiesRange(this.host.version || '0.0.0', meta.hostVersion)) {
            log.error('[HuHoBotPenguin] 附属插件 ' + meta.name + ' 需要宿主版本 ' + meta.hostVersion + '，当前 ' + this.host.version + '，已跳过');
            return false;
        }
        const ctx = new AddonContext(this, meta, entryName);
        try {
            if (!fs.existsSync(entryPath)) {
                log.warn('[HuHoBotPenguin] 附属插件 ' + meta.name + ' 缺少入口文件 index.js：' + entryPath);
                return false;
            }
            // 清除 require 缓存：huhobot reload 后重新加载最新代码
            const resolved = require.resolve(entryPath);
            if (require.cache[resolved]) delete require.cache[resolved];
            const mod = require(resolved);
            const entry = typeof mod === 'function' ? mod
                : (mod && typeof mod.onLoad === 'function' ? mod.onLoad.bind(mod) : null);
            if (typeof entry !== 'function') {
                log.warn('[HuHoBotPenguin] 附属插件 ' + meta.name + ' 入口未导出 function(addon)，已跳过');
                return false;
            }
            this.adapter.registerAddon(meta.name, meta.version, meta.description, meta.author);
            entry(ctx);
            this.loaded.set(meta.name, ctx);
            log.info('[HuHoBotPenguin] 附属插件已加载：' + meta.name + (meta.version ? ' v' + meta.version : ''));
            return true;
        } catch (e) {
            // 撤销该插件已注册的任何资源，避免残留
            ctx._unload();
            log.error('[HuHoBotPenguin] 附属插件 ' + meta.name + ' 加载失败：' + (e && e.stack || e));
            return false;
        }
    }

    /** 卸载全部附属插件（撤销监听器/命令/元数据，调用 onUnload 回调）。 */
    unloadAll() {
        for (const [, ctx] of Array.from(this.loaded.entries())) {
            ctx._unload();
        }
        this.loaded.clear();
    }

    /**
     * 卸载单个附属插件（仅撤销运行时，不删文件）。
     * @param {string} name 已加载名称或目录名
     */
    unload(name) {
        const key = String(name || '').trim();
        if (!key) return false;
        let foundKey = null;
        let ctx = null;
        for (const [n, c] of this.loaded.entries()) {
            if (n === key || c.id === key || c.entryName === key || n.toLowerCase() === key.toLowerCase() ||
                String(c.id).toLowerCase() === key.toLowerCase()) {
                foundKey = n; ctx = c; break;
            }
        }
        if (!ctx) return false;
        ctx._unload();
        this.loaded.delete(foundKey);
        log.info('[HuHoBotPenguin] 附属插件已卸载：' + entryNameOf(ctx));
        return true;
    }

    /**
     * 卸载并删除 addons 下的插件目录/文件。
     * @param {string} name 目录名或已加载名
     * @returns {{ok:boolean, folder?:string, error?:string}}
     */
    uninstall(name) {
        const key = String(name || '').trim();
        if (!key) return { ok: false, error: '名称为空' };
        // 先按已加载名称 / 插件 id / 安装目录名定位并卸载
        let folder = key;
        for (const [, c] of Array.from(this.loaded.entries())) {
            if (c.id === key || c.name === key || c.entryName === key ||
                c.id.toLowerCase() === key.toLowerCase() || c.name.toLowerCase() === key.toLowerCase() ||
                c.entryName.toLowerCase() === key.toLowerCase()) {
                folder = c.entryName;
                this.unload(c.name);
                break;
            }
        }
        if (folder === '.' || folder === '..' || /[\\/]/.test(folder) || path.basename(folder) !== folder) {
            return { ok: false, error: '非法插件名称' };
        }
        const dirPath = path.join(this.dir, folder);
        const jsPath = path.join(this.dir, folder + '.js');
        const basePath = path.resolve(this.dir) + path.sep;
        if (!path.resolve(dirPath).startsWith(basePath) || !path.resolve(jsPath).startsWith(basePath)) {
            return { ok: false, error: '非法插件路径' };
        }
        try {
            if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
                fs.rmSync(dirPath, { recursive: true, force: true });
            } else if (fs.existsSync(jsPath)) {
                fs.rmSync(jsPath, { force: true });
            } else {
                return { ok: false, error: '未找到插件目录：' + folder };
            }
            log.info('[HuHoBotPenguin] 附属插件已删除：addons/' + folder);
            return { ok: true, folder };
        } catch (e) {
            return { ok: false, error: e && e.message || String(e) };
        }
    }

    /** 已加载的附属插件名列表。 */
    getNames() {
        return Array.from(this.loaded.keys());
    }

    /** 读取 addons 目录下已安装插件元数据（含未成功加载的）。 */
    listInstalledMeta() {
        const out = [];
        if (!fs.existsSync(this.dir)) return out;
        let entries;
        try {
            entries = fs.readdirSync(this.dir, { withFileTypes: true });
        } catch (e) {
            return out;
        }
        for (const ent of entries) {
            if (ent.isDirectory()) {
                let meta = { folder: ent.name, id: ent.name, name: ent.name, version: '', loaded: false };
                const mp = path.join(this.dir, ent.name, 'addon.json');
                if (fs.existsSync(mp)) {
                    try {
                        const j = JSON.parse(fs.readFileSync(mp, 'utf8'));
                        meta.id = String(j.id || ent.name).trim();
                        meta.name = String(j.name || ent.name).trim();
                        meta.version = String(j.version || '').trim();
                        meta.description = String(j.description || '').trim();
                        meta.author = String(j.author || '').trim();
                    } catch (e) { /* ignore */ }
                }
                // 已加载名可能与 folder 不同
                if (this.loaded.has(meta.name)) meta.loaded = true;
                else {
                    for (const [, c] of this.loaded.entries()) {
                        if (c.entryName === ent.name) { meta.loaded = true; break; }
                    }
                }
                out.push(meta);
            } else if (ent.isFile() && ent.name.endsWith('.js')) {
                const folder = ent.name.slice(0, -3);
                out.push({ folder, id: folder, name: folder, version: '', loaded: this.loaded.has(folder), description: '', author: '' });
            }
        }
        return out;
    }
}

module.exports = { AddonManager, AddonContext, satisfiesRange, compareSemver };
