'use strict';

/**
 * 核心宿主：向声明了相应能力的插件提供稳定的 host 接口。
 * 第三方/AI/WebUI 插件都通过这里访问配置、服务器能力、插件生命周期与扫码服务，
 * 不再直接依赖内部 Bot / Config 文件。
 *
 * 说明：插件仍在同进程运行，这里的权限判定只是 API 门禁，不是沙箱。
 */

const path = require('path');
const {
    SecureJsonFile, randomToken, hashPassword, verifyPassword, safeEqual, redactText
} = require('./secure-store');
const addonCenter = require('./addoncenter');
const qrLogin = require('./qrlogin');
const qrsvg = require('./qrsvg');

const log = typeof logger !== 'undefined' ? logger : console;

/** 解析 BDS `allowlist list` 输出（新版 JSON 或旧文本）。 */
function parseWhitelistText(output) {
    const text = String(output || '').trim();
    if (!text) return [];
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
        try {
            const data = JSON.parse(m[0]);
            if (data && Array.isArray(data.result)) {
                return data.result.map((r) => String((r && r.name) || '').trim()).filter(Boolean);
            }
        } catch (e) { /* 非 JSON */ }
    }
    const m2 = text.match(/[:：][^:：]*$/);
    if (m2) {
        return m2[0].slice(1).trim().split(/[,，、]/).map((s) => s.trim()).filter((s) => s && s !== '无');
    }
    return null;
}

/** 解析 BDS `list` 输出为玩家名数组；无法识别返回 null。 */
function parsePlayerListText(output) {
    const text = String(output || '').trim();
    if (!text) return [];
    const m = text.match(/[:：][^:：]*$/);
    if (!m) return null;
    const namesPart = m[0].slice(1).trim();
    if (!namesPart) return [];
    if (/[。！？!?]/.test(namesPart) || /在线|online|players|玩家/i.test(namesPart)) return null;
    return namesPart.split(/[,，、]/).map((s) => s.trim())
        .filter((s) => s && s !== '无' && !/no players|无玩家|0\s*位|0\s*个|0\s*人/i.test(s) && !/^[-=]+$/.test(s));
}

class CoreHost {
    /**
     * @param {object} opts {version, baseDir, configService, vault, box, adapter, logger?}
     */
    constructor(opts) {
        this.version = opts.version || '0.0.0';
        this.baseDir = opts.baseDir;
        this.configService = opts.configService;
        this.vault = opts.vault;
        this.box = opts.box;
        this.adapter = opts.adapter;
        this.log = opts.logger || log;
        /** main.js 注入：{ reload(scope), getOverview(), getManager(), getRuntime() } */
        this.deps = {};
        this.consoleSubs = new Map(); // lower-case name -> {owner, handler}
        this.admin = this._buildAdmin();
        this.server = this._buildServer();
    }

    attachRuntime(deps) {
        this.deps = Object.assign(this.deps || {}, deps || {});
    }

    dataDirFor(id) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(String(id || '')) || String(id).includes('..')) {
            throw new Error('非法插件 id：' + id);
        }
        return path.join(this.baseDir, 'data', 'addons', id);
    }

    /** 为单个插件生成受限视图（按 manifest.permissions 暴露 admin 能力）。 */
    forAddon(ctx) {
        const host = this;
        const isAdmin = Array.isArray(ctx.meta.permissions) && ctx.meta.permissions.includes('admin');
        const view = {
            version: this.version,
            dataDir: ctx.dataDir,
            config: {
                register: (spec) => host.configService.register(Object.assign({}, spec, { id: ctx.id, title: spec.title || ctx.meta.name })),
                readOwn: () => host.configService.readRedacted(ctx.id)
            },
            storage: {
                /** 插件数据目录内的整文件加密 JSON（relName 不允许路径穿越）。 */
                sealedJson: (relName, aad) => {
                    const rel = String(relName || '');
                    if (!rel || rel.includes('..') || path.isAbsolute(rel) || /[\\/]/.test(rel)) {
                        throw new Error('sealedJson 仅允许数据目录内的文件名');
                    }
                    return new SecureJsonFile({
                        file: path.join(ctx.dataDir, rel),
                        box: host.box,
                        aad: String(aad || ('addon:' + ctx.id + ':' + rel)),
                        logger: host.log
                    });
                }
            },
            security: {
                randomToken: (n) => randomToken(n),
                safeEqual: (a, b) => safeEqual(a, b),
                hashPassword: (p) => hashPassword(p),
                verifyPassword: (p, stored) => verifyPassword(p, stored),
                redact: (text, secrets) => redactText(text, secrets)
            },
            server: this.server
        };
        if (isAdmin) {
            view.admin = this.admin;
            view.console = {
                registerSubcommand: (ownerId, name, handler) => host._registerSubcommand(ownerId, name, handler),
                unregisterSubcommand: (name) => host._unregisterSubcommand(name)
            };
        }
        return view;
    }

    _registerSubcommand(ownerId, name, handler) {
        const n = String(name || '').trim().toLowerCase();
        if (!/^[a-z0-9_-]{1,32}$/.test(n) || typeof handler !== 'function') return false;
        if (this.consoleSubs.has(n)) return false;
        this.consoleSubs.set(n, { owner: ownerId, handler });
        return true;
    }

    _unregisterSubcommand(name) {
        const n = String(name || '').trim().toLowerCase();
        return this.consoleSubs.delete(n);
    }

    dispatchConsoleSubcommand(name, args) {
        const item = this.consoleSubs.get(String(name || '').toLowerCase());
        if (!item) return null;
        try { return item.handler(Array.isArray(args) ? args : []); } catch (e) {
            this.log.error('[HuHoBotPenguin] 插件控制台子命令 ' + name + ' 出错：' + (e && e.message || e));
            return '子命令执行失败';
        }
    }

    // ---- 服务器能力 ----

    _buildServer() {
        const runRaw = (command, actor) => {
            const cmd = String(command == null ? '' : command).trim();
            if (!cmd) return { success: false, output: '', error: '命令为空' };
            if (cmd.length > 2000 || /[\r\n\0]/.test(cmd)) return { success: false, output: '', error: '命令格式非法' };
            const who = actor && typeof actor === 'object' ? actor : {};
            this.log.info('[HuHoBotPenguin] 插件执行控制台命令（source=' + String(who.source || 'plugin') +
                ' user=' + String(who.userId || who.username || '?') + '）');
            if (typeof mc === 'undefined' || typeof mc.runcmdEx !== 'function') {
                return { success: false, output: '', error: 'mc.runcmdEx 不可用' };
            }
            try {
                const raw = mc.runcmdEx(cmd);
                if (raw && typeof raw === 'object') {
                    return { success: raw.success !== undefined ? !!raw.success : !!raw.status, output: String(raw.output || '') };
                }
                return { success: false, output: String(raw || '') };
            } catch (e) {
                this.log.error('[HuHoBotPenguin] 插件执行命令失败：' + (e && e.message || e));
                return { success: false, output: '', error: '执行异常' };
            }
        };
        return {
            runCommand: (command, actor) => runRaw(command, actor),
            queryOnline: () => {
                const res = runRaw('list', { source: 'plugin-query', userId: 'server' });
                const out = String(res.output || '').trim();
                if (!res.success || !out) return { success: !!res.success, players: [], raw: out };
                const players = parsePlayerListText(out);
                return { success: true, players: players === null ? [] : players, parseable: players !== null, raw: out };
            },
            queryWhitelist: () => {
                const res = runRaw('allowlist list', { source: 'plugin-query', userId: 'server' });
                const out = String(res.output || '').trim();
                if (!res.success || !out) return { success: !!res.success, players: [], raw: out };
                const names = parseWhitelistText(out);
                return { success: true, players: names === null ? [] : names, parseable: names !== null, raw: out };
            }
        };
    }

    // ---- 管理能力（仅 admin 权限插件可见） ----

    _buildAdmin() {
        const host = this;
        const cfg = () => host.configService.getConfig('core');
        const mgr = () => (host.deps && typeof host.deps.getManager === 'function' ? host.deps.getManager() : null);
        const centerConfig = () => {
            const c = cfg();
            return {
                enabled: c.getBool('addon-center.enabled', false),
                apiBase: c.getString('addon-center.api-base', '') || addonCenter.DEFAULT_API,
                installRoot: path.join(host.baseDir, 'addons')
            };
        };
        const ensureQrBound = (s) => {
            if (s.__coreQrBound) return;
            s.__coreQrBound = true;
            s.on('success', (creds) => {
                try {
                    host.configService.update('core', { 'bot.app-id': creds.appId, 'bot.secret': creds.appSecret });
                    host.log.info('[HuHoBotPenguin] 扫码凭据已保存（AppSecret 加密存储），正在重载…');
                    if (host.deps && typeof host.deps.reload === 'function') host.deps.reload('all');
                } catch (e) {
                    host.log.error('[HuHoBotPenguin] 扫码成功但保存凭据失败：' + (e && e.message || e));
                }
            });
        };
        return {
            getOverview: () => (host.deps && typeof host.deps.getOverview === 'function' ? host.deps.getOverview() : {}),
            listConfigSchemas: () => host.configService.listSchemas(),
            getConfig: (id) => host.configService.readRedacted(id),
            updateConfig: (id, patch) => host.configService.update(id, patch),
            verifyPassword: (id, field, candidate) => host.configService.verifyPassword(id, field, candidate),
            hasPassword: (id, field) => host.configService.hasPassword(id, field),
            reload: (scope) => {
                if (host.deps && typeof host.deps.reload === 'function') return host.deps.reload(scope || 'all');
                return false;
            },
            listAddons: () => {
                const m = mgr();
                return {
                    installed: m ? m.listInstalledMeta() : [],
                    registered: host.adapter ? host.adapter.getAddons() : []
                };
            },
            getVersion: () => host.version,
            center: {
                state: () => {
                    const c = centerConfig();
                    return { enabled: c.enabled, apiBase: c.apiBase, filterLse: cfg().getBool('addon-center.filter-lse-only', true) };
                },
                list: async (search) => {
                    const c = centerConfig();
                    if (!c.enabled) throw new Error('插件中心已关闭（addon-center.enabled=false）');
                    const data = await addonCenter.listPlugins(c.apiBase, { search: search || '' });
                    return data.plugins || [];
                },
                install: async (id, force) => {
                    const c = centerConfig();
                    if (!c.enabled) throw new Error('插件中心已关闭（addon-center.enabled=false）');
                    const m = mgr();
                    if (!m) throw new Error('插件加载器未运行');
                    const pluginId = String(id || '').trim();
                    if (!pluginId) throw new Error('缺少插件 ID');
                    const detail = await addonCenter.pluginDetail(c.apiBase, pluginId).catch((e) => {
                        host.log.warn('[HuHoBotPenguin] 获取插件详情失败（继续下载）：' + e.message);
                        return null;
                    });
                    const meta = detail && detail.plugin ? detail.plugin : detail;
                    if (meta && !addonCenter.isLsePlugin(meta)) {
                        const err = new Error('该插件不是 LLSE/LSE 类型，无法安装'); err.code = 'ERR_NOT_LSE'; throw err;
                    }
                    const installed = m.listInstalledMeta();
                    const norm = (s) => String(s || '').toLowerCase().replace(/[\s_\-]+/g, '');
                    const hit = installed.find((it) => norm(it.name) === norm(meta && meta.name) || norm(it.folder) === norm(meta && meta.name)) || null;
                    let replacedFolder = null;
                    if (hit && meta) {
                        if (!(addonCenter.compareVersions(meta.version, hit.version) > 0) && !force) {
                            const err = new Error('已安装 ' + hit.name + (hit.version ? ' v' + hit.version : '') + '（与中心版本一致）。覆盖请加 force');
                            err.code = 'EEXIST'; throw err;
                        }
                        // 更新/强制覆盖：先仅卸载运行实例（不删除文件），staging 校验成功后再原子替换；失败可重载旧版本
                        replacedFolder = hit.folder || hit.name;
                        m.unload(replacedFolder);
                    } else if (hit && !force) {
                        const err = new Error('插件目录已存在：' + (hit.folder || hit.name) + '。确认覆盖请使用 force');
                        err.code = 'EEXIST'; throw err;
                    }
                    let r;
                    try {
                        r = await addonCenter.downloadAndInstall({
                            apiBase: c.apiBase, id: pluginId, installRoot: c.installRoot,
                            force: !!(force || replacedFolder)
                        });
                    } catch (e) {
                        if (replacedFolder) {
                            try { m.load(replacedFolder); } catch (e2) { /* 旧版本仍在磁盘上，记录原始错误 */ }
                        }
                        throw e;
                    }
                    const loaded = m.load(r.folder);
                    return { ok: true, name: r.name, version: r.version, folder: r.folder, loaded: !!loaded };
                },
                uninstall: (name) => {
                    const m = mgr();
                    if (!m) return { ok: false, error: '附属插件管理器不可用' };
                    return m.uninstall(name);
                }
            },
            qr: {
                start: async () => {
                    let s = qrLogin.getSession();
                    if (!s || s.stopped || !(s.state === 'waiting' || s.state === 'starting')) {
                        s = qrLogin.startSession({ source: 'HuHoBotPenguin', force: true });
                    }
                    ensureQrBound(s);
                    const got = await new Promise((resolve) => {
                        if (s.url && (s.state === 'waiting' || s.state === 'success')) return resolve(s.url);
                        let done = false;
                        const finish = (u) => { if (!done) { done = true; resolve(u || ''); } };
                        const timer = setTimeout(() => finish(''), 8000);
                        s.once('qr', (e) => { clearTimeout(timer); finish(e && e.url); });
                        s.once('error', () => { clearTimeout(timer); finish(''); });
                    });
                    const url = got || s.url || '';
                    if (!url) return { ok: false, error: '创建扫码任务超时，请重试', state: s.snapshot() };
                    let svg = '';
                    try { svg = qrsvg.toSvg(url, { size: 220 }); } catch (e) { /* ignore */ }
                    return { ok: true, url, svg, state: s.snapshot() };
                },
                status: () => {
                    const s = qrLogin.getSession();
                    if (!s) return { ok: true, state: 'idle', url: '', credentials: null };
                    return Object.assign({ ok: true }, s.snapshot());
                },
                cancel: () => qrLogin.cancelSession()
            }
        };
    }
}

module.exports = { CoreHost, parseWhitelistText, parsePlayerListText };
