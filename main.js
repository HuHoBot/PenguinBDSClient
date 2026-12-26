'use strict';

/**
 * HuHoBotPenguin 唯一核心插件入口（v2）。
 *
 * 启动顺序：主密钥/加密库 → 旧数据迁移 → 配置服务 → 插件宿主 → 加载 addons/ 官方/第三方插件
 * → 有 QQ 凭据则启动网关与游戏监听；无凭据时宿主仍可用（可用 WebUI 完成扫码/配置）。
 *
 * AI 助理与 WebUI 管理面板均为可选附属插件，核心不引用它们。
 */

const path = require('path');
const fs = require('fs');
const { CORE_SCHEMA } = require('./config');
const { root: pluginRoot } = require('./lib/config');
const { loadOrCreateMasterKey, SecretBox, SecretVault } = require('./lib/secure-store');
const { ConfigService } = require('./lib/config-service');
const { migrateLegacyData } = require('./lib/migration');
const { CoreHost } = require('./lib/core-host');
const { State } = require('./lib/state');
const { QQClient } = require('./lib/qqclient');
const { CustomCommands } = require('./lib/customcommands');
const { handleGroupMessage } = require('./lib/commands');
const { Bot } = require('./lib/bot');
const { getSharedAdapter } = require('./lib/adapter');
const { AddonManager } = require('./lib/addonmanager');
const { TickMonitor } = require('./lib/tickmonitor');
const qrLogin = require('./lib/qrlogin');
const qrsvg = require('./lib/qrsvg');

const log = typeof logger !== 'undefined' ? logger : console;

let bot = null;
let runtime = null;
let activeHost = null;
let consoleCommandHandle = null;
let consoleCommandIsListener = false;
let consoleCommandRegistered = false;
let setupWizard = null;       // 手动配置向导状态：{ appId, step }
let setupReloadTimer = null;  // 配置保存后自动重载的延迟句柄

const VERSION = (() => {
    try { return require('./manifest.json').version || 'unknown'; } catch (e) { return 'unknown'; }
})();

async function runProbe() {
    log.info('[probe] process.version = ' + process.version);
    log.info('[probe] typeof mc = ' + typeof mc + '，typeof ll = ' + typeof ll);
    log.info('[probe] mc.runcmdEx = ' + typeof mc.runcmdEx + '，mc.broadcast = ' + typeof mc.broadcast);
    log.info('[probe] crypto/tls/net 模块 = ' +
        [typeof require('crypto'), typeof require('tls'), typeof require('net')].join(' / '));
    const tls = require('tls');
    await new Promise((resolve) => {
        const sock = tls.connect({ host: 'api.sgroup.qq.com', port: 443 }, () => {
            log.info('[probe] TLS 出口到 api.sgroup.qq.com:443 OK，加密套件=' + (sock.getCipher() && sock.getCipher().name));
            sock.destroy();
            resolve();
        });
        sock.on('error', (err) => { log.error('[probe] TLS 出口连接失败：' + err.message); resolve(); });
        sock.setTimeout(5000, () => { log.error('[probe] TLS 出口连接超时'); sock.destroy(); resolve(); });
    });
}

function buildOverview() {
    const rt = runtime;
    const c = rt && rt.client;
    return {
        plugin: 'HuHoBotPenguin-LLSE',
        version: VERSION,
        mode: rt && rt.locked ? 'locked' : 'core',
        startedAt: rt ? rt.startedAt : null,
        qq: {
            configured: !!(rt && rt.hasQq),
            connected: !!(c && c.connected),
            ready: !!(c && c.ready)
        },
        addons: rt && rt.addonMgr ? rt.addonMgr.getNames() : [],
        locked: !!(rt && rt.locked)
    };
}

function main() {
    const baseDir = pluginRoot();
    const hadCoreConfig = fs.existsSync(path.join(baseDir, 'config.json'));
    let box = null;
    let vault = null;
    let adapter = null;
    try {
        // 1. 主密钥与加密库（任何失败都不得回退明文）
        const keyInfo = loadOrCreateMasterKey();
        box = new SecretBox(keyInfo.key);
        if (keyInfo.created) log.info('[HuHoBotPenguin] 已生成用户级主密钥：' + keyInfo.path);
        vault = new SecretVault({ file: path.join(baseDir, 'data', 'secrets.v1.json'), box, logger: log });
        migrateLegacyData({ baseDir, vault, box, logger: log });

        // 2. 核心配置
        const configService = new ConfigService({ baseDir, vault, box, logger: log });
        const config = configService.register(CORE_SCHEMA);

        if (config.getBool('debug.probe', false)) {
            runProbe().catch((e) => log.error('[probe] 探针执行出错：' + e.message));
        }

        // 3. 宿主与共享 Adapter
        adapter = getSharedAdapter();
        const host = new CoreHost({ version: VERSION, baseDir, configService, vault, box, adapter, logger: log });
        activeHost = host;
        host.attachRuntime({
            reload: reloadScope,
            getManager: () => (runtime && runtime.addonMgr) || currentManager,
            getOverview: buildOverview
        });

        const state = new State(config, { box, baseDir });
        const custom = new CustomCommands(config);
        const appId = config.getString('bot.app-id', '');
        const secret = config.getSecret('bot.secret', '');
        const hasQq = !!(appId && secret);
        const client = hasQq ? new QQClient(config) : null;
        bot = new Bot(config, state, client, custom);

        // 附属插件开放 API：单例挂在进程上，重载后旧 ll.imports 引用仍然有效
        adapter.attachBot(bot);
        adapter.setVersion(VERSION);
        bot.adapter = adapter;

        // 4. addons/ 加载（含官方 AI / WebUI 插件与第三方插件）
        const addonMgr = new AddonManager(adapter, baseDir, host);
        currentManager = addonMgr;
        if (addonMgr.isEnabled(config)) {
            try { addonMgr.loadAll(); } catch (e) {
                log.error('[HuHoBotPenguin] addons 目录加载失败：' + (e && e.stack || e));
            }
        }

        const aliveFlag = { alive: true };
        const startedAt = Date.now();

        if (!hasQq) {
            log.warn('[HuHoBotPenguin] 未检测到完整的机器人凭据（bot.app-id / bot.secret），QQ 机器人暂未启动；宿主服务与附属插件仍可用。');
            runtime = { locked: false, hasQq: false, client: null, addonMgr, aliveFlag, config, configService, vault, box, host, startedAt };
            if (config.getBool('setup.prompt-on-start', true)) {
                printSetupGuide(hadCoreConfig ? 'incomplete' : 'first-run');
            } else {
                log.info('[HuHoBotPenguin] 配置向导提示已关闭（setup.prompt-on-start=false）。需要配置时请在控制台执行 huhobot setup；也可通过 WebUI 配置凭据。');
            }
            return runtime;
        }

        const groups = config.getList('bot.groups');
        log.info('[HuHoBotPenguin] 群白名单配置：' + (groups.length === 0 ? '未配置（允许所有群）' : '已配置 ' + groups.length + ' 个群：' + JSON.stringify(groups)));

        client.on('groupMessage', (message) => handleGroupMessage(bot, message));
        client.on('ready', () => adapter.fireReady());
        client.on('privateMessage', (message) => adapter.firePrivateMsg(message));
        client.on('joinRequest', (request) => adapter.fireJoinRequest(request));
        client.on('memberJoin', (payload) => adapter.fireMemberJoin(payload));
        client.on('memberLeave', (payload) => adapter.fireMemberLeave(payload));
        client.on('botJoinGroup', (payload) => adapter.fireBotJoinGroup(payload));
        client.on('botLeaveGroup', (payload) => adapter.fireBotLeaveGroup(payload));
        client.on('groupMsgReceive', (payload) => adapter.fireGroupNotifySwitch(payload, true));
        client.on('groupMsgReject', (payload) => adapter.fireGroupNotifySwitch(payload, false));
        client.on('interaction', (payload) => {
            adapter.handleInteraction(payload, config.getBool('features.auto-ack-interaction', true));
        });

        // 游戏 → QQ（与 LuckyClover 桥接共用，1.5s 去重挂在进程级）
        const recentForwards = globalScope.__huohoBotPenguinRecentForwards ||
            (globalScope.__huohoBotPenguinRecentForwards = []);
        function forwardGameMessage(playerName, rawMsg) {
            if (!bot || !aliveFlag.alive) return;
            const startWith = config.getString('chat-format.start-with', '#');
            const raw = String(rawMsg || '');
            if (!raw || (startWith && !raw.startsWith(startWith))) return;
            const content = startWith ? raw.slice(startWith.length) : raw;
            const key = String(playerName || '') + '\n' + content;
            const now = Date.now();
            while (recentForwards.length && now - recentForwards[0].ts > 1500) recentForwards.shift();
            if (recentForwards.some((e) => e.key === key)) return;
            recentForwards.push({ key, ts: now });
            bot.auditText(content).then((filtered) => {
                if (!aliveFlag.alive || !bot) return;
                bot.sendToAllGroups(bot.formatGameMessage(playerName, filtered));
            });
        }

        const onChatHandle = mc.listen('onChat', (player, msg) => {
            if (!aliveFlag.alive) return;
            forwardGameMessage(player && player.name, msg);
        });

        const serverName = config.getString('serverName', '') || config.getString('bot.name', 'HuHoBot');
        const recentJoins = globalScope.__huohoBotPenguinRecentJoins ||
            (globalScope.__huohoBotPenguinRecentJoins = []);
        function notifyJoinLeave(player, isJoin) {
            if (!aliveFlag.alive) return;
            if (!bot || !config.getBool('join-leave.enabled', true)) return;
            const name = (player && player.name) || '未知';
            const now = Date.now();
            const key = (isJoin ? 'join|' : 'leave|') + name;
            while (recentJoins.length && now - recentJoins[0].ts > 2000) recentJoins.shift();
            if (recentJoins.some((e) => e.key === key)) return;
            recentJoins.push({ key, ts: now });
            const fmtKey = isJoin ? 'join-leave.join-format' : 'join-leave.leave-format';
            const defFmt = isJoin ? '[{server}] 🟢{name}进入服务器' : '[{server}] 🔴{name}退出服务器';
            const text = config.getString(fmtKey, defFmt).replace(/{server}/g, serverName).replace(/{name}/g, name);
            bot.sendToAllGroups(text);
        }
        const onPlayerJoinHandle = mc.listen('onJoin', (player) => notifyJoinLeave(player, true));
        const onPlayerLeftHandle = mc.listen('onLeft', (player) => notifyJoinLeave(player, false));

        const tickMonitor = new TickMonitor();
        bot.tick = tickMonitor;
        tickMonitor.start();

        runtime = {
            locked: false, hasQq: true, client, onChatHandle, onPlayerJoinHandle, onPlayerLeftHandle,
            tickMonitor, addonMgr, aliveFlag, config, configService, vault, box, host, startedAt
        };
        currentManager = addonMgr;

        client.start();
        log.info('[HuHoBotPenguin] HuHoBot Penguin 已加载（v' + VERSION + '）');

        if (config.getBool('features.push-menu', true)) adapter.panel.syncBuiltins();

        if (typeof ll.exports === 'function') {
            try {
                globalScope.__huohoBotPenguinForward = (playerName, rawMsg) => forwardGameMessage(String(playerName || ''), String(rawMsg || ''));
                ll.exports((playerName, rawMsg) => {
                    const fwd = globalScope.__huohoBotPenguinForward;
                    if (fwd) fwd(playerName, rawMsg);
                }, 'HuHoBotPenguin', 'send');
                registerAdapterExports(adapter);
            } catch (e) {
                log.warn('[HuHoBotPenguin] ll.exports 注册失败（不影响自身功能）：' + (e && e.message || e));
            }
        }
        return runtime;
    } catch (e) {
        const msg = e && e.message || String(e);
        log.error('[HuHoBotPenguin] 启动失败/安全存储已锁定：' + msg);
        try { if (currentManager) currentManager.unloadAll(); } catch (e2) { /* ignore */ }
        try { if (adapter) adapter.detachBot(); } catch (e2) { /* ignore */ }
        bot = null;
        activeHost = null;
        runtime = { locked: true, error: msg, hasQq: false, client: null, addonMgr: null, config: null, host: null, startedAt: Date.now() };
        currentManager = null;
        return runtime;
    }
}

let currentManager = null;

/** 注册附属插件开放 API 导出（调用仍保持稳定）。 */
function registerAdapterExports(adapter) {
    const ns = 'HuHoBotPenguin';
    const exp = (fn, name) => {
        if (!ll.exports || typeof ll.exports !== 'function') return;
        try { ll.exports(fn, ns, name); } catch (e) { log.warn('[HuHoBotPenguin] ll.exports ' + name + ' 注册失败：' + (e && e.message || e)); }
    };
    exp((fn) => adapter.onRecvMsg(fn), 'onRecvMsg');
    exp((id) => adapter.offRecvMsg(id), 'offRecvMsg');
    exp((fn) => adapter.onBotCommand(fn), 'onBotCommand');
    exp((id) => adapter.offBotCommand(id), 'offBotCommand');
    exp(function () { return adapter.registerBotCommand.apply(adapter, arguments); }, 'registerBotCommand');
    exp((key) => adapter.unregisterBotCommand(key), 'unregisterBotCommand');
    exp((fn, opts) => adapter.onUnmatchedMessage(fn, opts), 'onUnmatchedMessage');
    exp((id) => adapter.offUnmatchedMessage(id), 'offUnmatchedMessage');
    exp((groupOpenId, openId) => adapter.getAuthenticatedQq(groupOpenId, openId), 'getAuthenticatedQq');
    exp((groupOpenId, openId) => adapter.getBindingName(groupOpenId, openId), 'getBindingName');
    exp((groupOpenId, text, msgId) => adapter.sendGroupText(groupOpenId, text, msgId), 'sendGroupText');
    exp((groupOpenId, markdown, msgId) => adapter.sendGroupMarkdown(groupOpenId, markdown, msgId), 'sendGroupMarkdown');
    exp((text) => adapter.sendAllGroupsText(text), 'sendAllGroupsText');
    exp((markdown) => adapter.sendAllGroupsMarkdown(markdown), 'sendAllGroupsMarkdown');
    exp((fn) => adapter.onReady(fn), 'onReady');
    exp((id) => adapter.offReady(id), 'offReady');
    exp((fn) => adapter.onPrivateMsg(fn), 'onPrivateMsg');
    exp((id) => adapter.offPrivateMsg(id), 'offPrivateMsg');
    exp((fn) => adapter.onJoinRequest(fn), 'onJoinRequest');
    exp((id) => adapter.offJoinRequest(id), 'offJoinRequest');
    exp((fn) => adapter.onMemberJoin(fn), 'onMemberJoin');
    exp((id) => adapter.offMemberJoin(id), 'offMemberJoin');
    exp((fn) => adapter.onMemberLeave(fn), 'onMemberLeave');
    exp((id) => adapter.offMemberLeave(id), 'offMemberLeave');
    exp((fn) => adapter.onBotJoinGroup(fn), 'onBotJoinGroup');
    exp((id) => adapter.offBotJoinGroup(id), 'offBotJoinGroup');
    exp((fn) => adapter.onBotLeaveGroup(fn), 'onBotLeaveGroup');
    exp((id) => adapter.offBotLeaveGroup(id), 'offBotLeaveGroup');
    exp((fn) => adapter.onGroupNotifySwitch(fn), 'onGroupNotifySwitch');
    exp((id) => adapter.offGroupNotifySwitch(id), 'offGroupNotifySwitch');
    exp((fn) => adapter.onInteraction(fn), 'onInteraction');
    exp((id) => adapter.offInteraction(id), 'offInteraction');
    exp((g, m) => adapter.recallGroupMessage(g, m), 'recallGroupMessage');
    exp((u, m) => adapter.recallPrivateMessage(u, m), 'recallPrivateMessage');
    exp((id, code) => adapter.ackInteraction(id, code), 'ackInteraction');
    exp((g, c, k, m, o) => adapter.sendGroupKeyboard(g, c, k, m, o), 'sendGroupKeyboard');
    exp((pattern, flags, handler) => adapter.registerRegexCommand(pattern, flags, handler), 'registerRegexCommand');
    exp((id) => adapter.unregisterRegexCommand(id), 'unregisterRegexCommand');
    exp(() => adapter.getVersion(), 'getVersion');
    exp(() => adapter.getGroups(), 'getGroups');
    exp((groupOpenId, openId) => adapter.isAdmin(groupOpenId, openId), 'isAdmin');
    exp(() => adapter.getBotInfo(), 'getBotInfo');
    exp((userOpenId, text, msgId) => adapter.sendPrivateText(userOpenId, text, msgId), 'sendPrivateText');
    exp((g, m, d) => adapter.muteMember(g, m, d), 'muteMember');
    exp((g, m) => adapter.unmuteMember(g, m), 'unmuteMember');
    exp((g, c, l) => adapter.getJoinRequests(g, c, l), 'getJoinRequests');
    exp((g, m, o) => adapter.approveJoinRequest(g, m, o), 'approveJoinRequest');
    exp((n, v, d, a) => adapter.registerAddon(n, v, d, a), 'registerAddon');
    exp((n) => adapter.unregisterAddon(n), 'unregisterAddon');
    exp(() => adapter.getAddons(), 'getAddons');
    log.info('[HuHoBotPenguin] 已导出附属插件 API（namespace="HuHoBotPenguin"）');
}

/** 停止当前运行实例：使旧事件失效 → 卸载插件 → 停止网关/监听。幂等。 */
function stopRuntime() {
    if (setupReloadTimer) {
        clearTimeout(setupReloadTimer);
        setupReloadTimer = null;
    }
    setupWizard = null;
    if (!runtime) return false;
    const rt = runtime;
    if (rt.addonMgr) {
        try { rt.addonMgr.unloadAll(); } catch (e) { /* ignore */ }
    }
    if (rt.aliveFlag) rt.aliveFlag.alive = false;
    const adapter = getSharedAdapter();
    try { adapter.detachBot(); } catch (e) { /* ignore */ }
    if (rt.client) { try { rt.client.stop(); } catch (e) { /* ignore */ } }
    for (const h of [rt.onChatHandle, rt.onPlayerJoinHandle, rt.onPlayerLeftHandle]) {
        if (h) { try { mc.removeListener(h); } catch (e) { /* ignore */ } }
    }
    if (rt.tickMonitor) { try { rt.tickMonitor.stop(); } catch (e) { /* ignore */ } }
    runtime = null;
    currentManager = null;
    bot = null;
    activeHost = null;
    return true;
}

function startRuntime() {
    setupWizard = null;
    setupReloadTimer = null;
    runtime = main();
    return runtime;
}

/**
 * 按作用域重载：
 *  - all / core：完整重载核心运行时（插件保持独立生命周期，配置已持久化）
 *  - 插件 id：仅卸载并重新加载该插件
 */
function reloadScope(scope) {
    if (!scope || scope === 'all' || scope === 'core') {
        log.info('[HuHoBotPenguin] 正在完整重载运行时（scope=' + (scope || 'all') + '）…');
        stopRuntime();
        startRuntime();
        return true;
    }
    if (!runtime || !runtime.addonMgr) return false;
    const mgr = runtime.addonMgr;
    let target = null;
    for (const [, ctx] of mgr.loaded.entries()) {
        if (ctx.id === scope || ctx.name === scope || ctx.entryName === scope) { target = ctx; break; }
    }
    if (!target) return false;
    const entryName = target.entryName;
    const okUnload = mgr.unload(target.name);
    if (!okUnload) return false;
    const okLoad = mgr.load(entryName);
    log.info('[HuHoBotPenguin] 已重载插件 ' + scope + (okLoad ? '' : '（加载失败，请查看日志）'));
    return okLoad;
}

// ---------------------------------------------------------------------------
// 首次配置向导：未检测到凭据时在控制台给出选项；扫码或手动配置完成后自动保存并重载
// ---------------------------------------------------------------------------

/** 输出配置方式选择菜单（每行带插件前缀，便于 BDS 控制台阅读）。 */
function printSetupGuide(mode) {
    const configured = !!(runtime && runtime.hasQq);
    const cfg = runtime && runtime.config;
    const appId = cfg ? String(cfg.getString('bot.app-id', '') || '').trim() : '';
    const lines = [];
    if (mode === 'first-run') lines.push('首次启动：未检测到 config.json，已生成默认配置。');
    else if (mode === 'incomplete') lines.push('未检测到完整的机器人凭据（bot.app-id / bot.secret）。');
    if (configured) lines.push('当前已配置机器人（AppID=' + appId + '）；重新选择配置方式会覆盖现有凭据。');
    lines.push('================ HuHoBotPenguin 配置向导 ================');
    lines.push('请选择配置方式（在控制台输入对应命令并回车）：');
    lines.push('  [1] 二维码登录（推荐）：huhobot setup qr');
    lines.push('  [2] 手动配置 AppID/AppSecret：huhobot setup manual');
    lines.push('手动配置也可一行完成：');
    lines.push('      huhobot setup manual <AppID> <AppSecret> [机器人名] [群OpenID,群OpenID]');
    lines.push('手动向导中可随时输入 huhobot setup cancel 取消。');
    lines.push('完成后会自动加密保存并重载以连接 QQ。');
    lines.push('提示：部分服务端会记录控制台原始输入；如不希望 AppSecret 留在日志/历史中，请选扫码或 WebUI。');
    lines.push('==========================================================');
    for (const line of lines) log.info('[HuHoBotPenguin] ' + line);
}

function isValidAppId(raw) {
    return /^[A-Za-z0-9._-]{1,128}$/.test(String(raw || ''));
}

function normalizeAppId(raw) {
    const v = String(raw == null ? '' : raw).trim();
    return isValidAppId(v) ? v : null;
}

function normalizeSecret(raw) {
    const v = String(raw == null ? '' : raw).trim();
    if (v.length < 4 || v.length > 512) return null;
    if (/[\s\x00-\x1f\x7f]/.test(v)) return null;
    return v;
}

function normalizeBotName(raw) {
    const v = String(raw == null ? '' : raw).trim();
    if (!v) return '';
    if (v.length > 64 || /[\x00-\x1f\x7f]/.test(v)) return null;
    return v;
}

function normalizeGroups(raw) {
    let values;
    if (Array.isArray(raw)) values = raw;
    else values = String(raw == null ? '' : raw).replace(/，/g, ',').split(/[\s,]+/);
    const out = [];
    for (const item of values) {
        const v = String(item || '').trim();
        if (!v) continue;
        if (v.length > 128 || /[\x00-\x1f\x7f]/.test(v)) return null;
        if (!out.includes(v)) out.push(v);
    }
    return out;
}

function wizardPrompt() {
    if (!setupWizard) return '当前没有进行中的手动配置向导。';
    if (setupWizard.step === 'appid') {
        return '已进入手动配置向导（取消：huhobot setup cancel）。\n' +
            '第 1/2 步：请输入机器人 AppID：\n' +
            '  huhobot setup appid <AppID>';
    }
    return '手动配置向导（取消：huhobot setup cancel）。\n' +
        '已记录 AppID：' + setupWizard.appId + '\n' +
        '第 2/2 步：请输入机器人 AppSecret（不会回显，保存时加密）：\n' +
        '  huhobot setup secret <AppSecret>\n' +
        '更换 AppID：huhobot setup appid <新AppID>';
}

function startManualWizard(host) {
    if (setupReloadTimer) return '配置已保存，正在自动重载并连接 QQ，请稍候…';
    if (!host || !runtime || !runtime.configService) {
        return runtime && runtime.locked ? '安全存储已锁定，无法保存配置：' + (runtime.error || '') : '配置服务不可用';
    }
    const existing = runtime.config ? String(runtime.config.getString('bot.app-id', '') || '').trim() : '';
    if (existing && isValidAppId(existing)) {
        setupWizard = { appId: existing, step: 'secret' };
        return '已检测到现有 AppID：' + existing + '。\n' + wizardPrompt();
    }
    setupWizard = { appId: '', step: 'appid' };
    return wizardPrompt();
}

/** 保存手动配置：AppSecret 只进入加密库，随后自动完整重载。 */
function finishManualSetup(host, creds, extras) {
    if (!host || !runtime || !runtime.configService) {
        return runtime && runtime.locked ? '安全存储已锁定，无法保存配置：' + (runtime.error || '') : '配置服务不可用';
    }
    if (setupReloadTimer) return '配置已保存，正在自动重载并连接 QQ，请稍候…';
    const patch = { 'bot.app-id': creds.appId, 'bot.secret': creds.appSecret };
    const opts = extras || {};
    if (opts.botName) patch['bot.name'] = opts.botName;
    if (Array.isArray(opts.groups)) patch['bot.groups'] = opts.groups;
    try {
        runtime.configService.update('core', patch);
    } catch (e) {
        log.error('[HuHoBotPenguin] 手动配置保存失败：' + (e && e.message || e));
        return '保存配置失败：' + (e && e.message || e);
    }
    setupWizard = null;
    log.info('[HuHoBotPenguin] 手动配置已加密保存（AppID=' + creds.appId + '，AppSecret 不回显）。正在自动重载并连接 QQ…');
    setupReloadTimer = setTimeout(() => {
        setupReloadTimer = null;
        reloadScope('all');
    }, 100);
    return '配置已保存（AppID=' + creds.appId + '，AppSecret 已加密且不回显）。正在自动重载并连接 QQ，请稍候查看连接日志。';
}

function handleSetupCommand(parts) {
    const argv = Array.isArray(parts) ? parts : [];
    const action = String(argv[0] || '').trim().toLowerCase();
    const rest = argv.slice(1);
    const host = activeHost;
    if (!host) return runtime && runtime.locked ? '安全存储已锁定，无法配置：' + (runtime.error || '') : '宿主未运行';
    const usage = '用法：huhobot setup [qr | manual [AppID AppSecret [机器人名] [群OpenID,群OpenID]] | cancel]';

    if (!action || action === 'menu' || action === 'help' || action === 'guide') {
        if (setupWizard) return wizardPrompt();
        printSetupGuide('menu');
        return '请按上方提示输入 huhobot setup qr 或 huhobot setup manual 进行配置。';
    }
    if (action === 'qr' || action === 'qrcode' || action === '1') {
        setupWizard = null;
        return runQrLogin(host);
    }
    if (action === '2' || action === 'manual') {
        if (!rest.length) return startManualWizard(host);
        if (rest.length < 2) return '手动配置需要 AppID 和 AppSecret：huhobot setup manual <AppID> <AppSecret> [机器人名] [群OpenID,群OpenID]';
        const appId = normalizeAppId(rest[0]);
        if (!appId) return 'AppID 格式非法（仅允许字母、数字、点、下划线、连字符，长度 1~128），未保存。';
        const secret = normalizeSecret(rest[1]);
        if (!secret) return 'AppSecret 格式非法（长度需 4~512 且不能包含空白/控制字符），未保存。';
        let botName;
        let groups;
        if (rest.length >= 3) {
            botName = normalizeBotName(rest[2]);
            if (botName === null) return '机器人显示名格式非法（最多 64 字符、不能含控制字符），未保存。';
            if (!botName) return '机器人显示名不能为空；不需要设置时请省略该参数。';
        }
        if (rest.length >= 4) {
            groups = normalizeGroups(rest[3]);
            if (groups === null) return '群 OpenID 列表格式非法，未保存。';
        }
        return finishManualSetup(host, { appId, appSecret: secret }, { botName, groups });
    }
    if (action === 'appid' || action === 'app-id') {
        if (!setupWizard) return '当前未在手动配置向导中。请先输入 huhobot setup manual。';
        if (!rest.length) return '用法：huhobot setup appid <AppID>';
        const appId = normalizeAppId(rest.join(' '));
        if (!appId) return 'AppID 格式非法（仅允许字母、数字、点、下划线、连字符，长度 1~128），请重新输入。\n' + wizardPrompt();
        setupWizard = { appId, step: 'secret' };
        return wizardPrompt();
    }
    if (action === 'secret' || action === 'app-secret') {
        if (!setupWizard || setupWizard.step !== 'secret' || !setupWizard.appId) {
            return '当前未在等待输入 AppSecret。请先输入 huhobot setup manual。';
        }
        if (!rest.length) return '用法：huhobot setup secret <AppSecret>';
        const secret = normalizeSecret(rest.join(' '));
        if (!secret) return 'AppSecret 格式非法（长度需 4~512 且不能包含空白/控制字符），未保存，请重新输入。\n' + wizardPrompt();
        return finishManualSetup(host, { appId: setupWizard.appId, appSecret: secret }, {});
    }
    if (action === 'cancel') {
        const hadWizard = !!setupWizard;
        setupWizard = null;
        let cancelledQr = false;
        try { if (qrLogin.getSession()) cancelledQr = qrLogin.cancelSession(); } catch (e) { /* ignore */ }
        if (hadWizard || cancelledQr) {
            printSetupGuide('menu');
            return '已取消' + (hadWizard ? '手动配置向导' : '') + (hadWizard && cancelledQr ? '并' : '') + (cancelledQr ? '扫码会话' : '') + '。';
        }
        printSetupGuide('menu');
        return '当前没有进行中的配置；已重新显示配置向导。';
    }
    return usage;
}

/** 控制台命令处理：huhobot reload / info / addons / center / install / uninstall / qr / setup，以及插件注册的子命令。 */
function handleConsoleCommand(args) {
    const argv = Array.isArray(args) ? args : [];
    const sub = String(argv[0] || '').toLowerCase();
    const host = activeHost;
    if (sub === 'reload') {
        reloadScope('all');
        return '已重载配置文件。';
    }
    if (sub === 'info') {
        const ov = buildOverview();
        return '平台：LeviLamina（LLSE Node.js 后端）\n版本：v' + VERSION + '\n模式：' + (ov.locked ? '安全存储锁定' : '单核心 + 可选插件') +
            '\nQQ：' + (ov.qq.ready ? '已连接' : (ov.qq.configured ? '未连接' : '未配置凭据'));
    }
    if (sub === 'addons') {
        if (!runtime || !runtime.addonMgr) return runtime && runtime.locked ? '宿主未启动（' + runtime.error + '）' : '附属插件加载器未运行';
        const names = runtime.addonMgr.getNames();
        return names.length ? '已加载附属插件（' + names.length + ' 个）：' + names.join('、') : '未加载任何附属插件（addons 目录为空或不存在）';
    }
    if (sub === 'center' || sub === 'list') return runCenterList(argv.slice(1));
    if (sub === 'install') return runCenterInstall(argv.slice(1));
    if (sub === 'uninstall') return runUninstall(argv.slice(1));
    if (sub === 'setup' || sub === 'wizard') return handleSetupCommand(argv.slice(1));
    if (sub === 'qr' || sub === 'qrcode' || sub === 'login') return runQrLogin(host);
    if (sub === 'qrcancel' || sub === 'qrlogout') {
        return qrLogin.cancelSession() ? '已取消扫码会话。' : '当前没有进行中的扫码会话。';
    }
    if (host) {
        const out = host.dispatchConsoleSubcommand(sub, argv.slice(1));
        if (out !== null && out !== undefined) return String(out);
    }
    return '用法：huhobot reload | info | addons | center [搜索词] | install <插件ID> [force] | uninstall <插件名> | setup [qr | manual | cancel] | qr | qrcancel';
}

function runCenterList(queryParts) {
    const host = activeHost;
    if (!host) return '宿主未运行';
    const c = host.admin.center.state();
    if (!c.enabled) return '插件中心已关闭（addon-center.enabled=false；可在 config.json 或 WebUI 中显式开启）';
    const search = (queryParts || []).join(' ').trim();
    log.info('[HuHoBotPenguin] 正在查询插件中心' + (search ? '：' + search : '') + '…');
    host.admin.center.list(search).then((plugins) => {
        if (!plugins.length) { log.info('[HuHoBotPenguin] 插件中心没有匹配结果'); return; }
        const lines = ['插件中心共 ' + plugins.length + ' 个结果：'];
        plugins.slice(0, 20).forEach((p, i) => {
            lines.push((i + 1) + '. ' + p.name + ' v' + (p.version || '?') + ' [' + p.id + '] ' + (p.author || '') +
                (p.downloads != null ? ' 下载' + p.downloads : ''));
        });
        log.info('[HuHoBotPenguin]\n' + lines.join('\n'));
        log.info('[HuHoBotPenguin] 安装：huhobot install <插件ID> [force]');
    }).catch((e) => log.error('[HuHoBotPenguin] 查询插件中心失败：' + e.message));
    return '正在查询插件中心…（结果稍后打印到控制台）';
}

function runCenterInstall(parts) {
    const host = activeHost;
    if (!host) return '宿主未运行';
    const c = host.admin.center.state();
    if (!c.enabled) return '插件中心已关闭（addon-center.enabled=false）';
    const id = String((parts && parts[0]) || '').trim();
    if (!id) return '用法：huhobot install <插件ID> [force]';
    const force = (parts || []).slice(1).some((a) => a === 'force' || a === '强制');
    log.info('[HuHoBotPenguin] 开始从插件中心安装 ' + id + (force ? '（force）' : '') + '…');
    host.admin.center.install(id, force).then((r) => {
        log.info('[HuHoBotPenguin] 已安装 ' + r.name + (r.version ? ' v' + r.version : '') + ' → addons/' + r.folder + (r.loaded ? '，并已热加载' : '（加载失败，见上方日志）'));
    }).catch((e) => {
        if (e && e.code === 'EEXIST') { log.error('[HuHoBotPenguin] ' + e.message + '。确认覆盖请加 force'); return; }
        log.error('[HuHoBotPenguin] 安装失败：' + (e && e.message || e));
    });
    return '开始下载安装插件 ' + id + '…（结果稍后打印到控制台）';
}

function runUninstall(parts) {
    const host = activeHost;
    if (!host || !runtime || !runtime.addonMgr) return '附属插件加载器未运行';
    const name = String((parts && parts[0]) || '').trim();
    if (!name) {
        const names = runtime.addonMgr.getNames();
        return '用法：huhobot uninstall <插件名>\n当前已加载：' + (names.length ? names.join('、') : '（无）');
    }
    const r = host.admin.center.uninstall(name);
    return r.ok ? ('已卸载并删除 addons/' + r.folder + '（插件数据保留在 data/addons/ 中）') : ('卸载失败：' + (r.error || '未知错误'));
}

/** 扫码绑定：控制台打印字符画；凭据通过宿主服务保存（Secret 加密）并重载。 */
function runQrLogin(host) {
    const target = host || activeHost;
    if (!target) return '宿主未运行';
    const s = qrLogin.getSession();
    if (s && !s.stopped && (s.state === 'waiting' || s.state === 'starting')) {
        return '已有进行中的扫码会话：\n' + (s.url || '（创建中）') + '\n取消请用：huhobot qrcancel';
    }
    target.admin.qr.start().then((r) => {
        if (!r || !r.ok || !r.url) {
            log.error('[HuHoBotPenguin] 启动扫码失败：' + (r && r.error || '未获取到二维码'));
            return;
        }
        log.info('[HuHoBotPenguin] 扫码链接：' + r.url);
        try {
            const art = qrsvg.toTerminal(r.url);
            log.info('[HuHoBotPenguin] ┌─ 请用手机 QQ 扫描 ─┐');
            for (const line of art.split('\n')) log.info('[HuHoBotPenguin] │' + line + '│');
            log.info('[HuHoBotPenguin] └────────────────────┘');
        } catch (err) {
            log.warn('[HuHoBotPenguin] 控制台二维码渲染失败（仍可用上方链接）：' + (err && err.message || err));
        }
        const cur = qrLogin.getSession();
        if (cur && !cur.__coreLogBound) {
            cur.__coreLogBound = true;
            cur.on('expired', () => log.info('[HuHoBotPenguin] 二维码已过期，正在刷新…'));
            cur.on('error', (e) => log.error('[HuHoBotPenguin] 扫码登录失败：' + (e && e.message || e)));
        }
    }).catch((e) => log.error('[HuHoBotPenguin] 启动扫码失败：' + (e && e.message || e)));
    return '扫码登录已启动：控制台将打印二维码字符画，请用手机 QQ 扫描；过期会自动刷新。取消：huhobot qrcancel';
}

/** 注册控制台命令（优先 mc.regConsoleCmd，旧引擎回退 onConsoleCmd 监听；跨热重载复用注册）。 */
function registerConsoleCommands() {
    const shared = getConsoleState();
    shared.handler = handleConsoleCommand;
    if (shared.registered) {
        consoleCommandHandle = shared.handle;
        consoleCommandRegistered = true;
        consoleCommandIsListener = shared.kind === 'listener';
        return consoleCommandHandle;
    }
    if (typeof mc !== 'undefined' && typeof mc.regConsoleCmd === 'function') {
        try {
            consoleCommandHandle = mc.regConsoleCmd('huhobot', 'HuHoBotPenguin 控制台命令', (args) => {
                const argsArr = Array.isArray(args) ? args : [];
                const text = shared.handler ? shared.handler(argsArr) : '';
                log.info('[HuHoBotPenguin] ' + text);
                return true;
            });
            shared.registered = true; shared.kind = 'command'; shared.handle = consoleCommandHandle;
            consoleCommandRegistered = true; consoleCommandIsListener = false;
            return consoleCommandHandle;
        } catch (e) {
            log.warn('[HuHoBotPenguin] 注册 huhobot 控制台命令失败，回退事件监听：' + e.message);
        }
    }
    if (typeof mc !== 'undefined' && typeof mc.listen === 'function') {
        try {
            consoleCommandHandle = mc.listen('onConsoleCmd', (cmd) => {
                const text = String(cmd || '').trim();
                if (!text.toLowerCase().startsWith('huhobot')) return;
                const args = text.split(/\s+/).slice(1);
                if (shared.handler) log.info('[HuHoBotPenguin] ' + shared.handler(args));
            });
            shared.registered = true; shared.kind = 'listener'; shared.handle = consoleCommandHandle;
            consoleCommandRegistered = false; consoleCommandIsListener = true;
            return consoleCommandHandle;
        } catch (e) {
            log.warn('[HuHoBotPenguin] 注册 huhobot 控制台命令失败：' + e.message);
        }
    }
}

function getConsoleState() {
    const key = '__huohoBotPenguinConsoleState';
    if (!globalScope[key]) globalScope[key] = { registered: false, kind: '', handle: null, handler: null };
    return globalScope[key];
}

// 入口文件每被引擎加载一次就执行一次：先停掉进程内所有旧实例，避免双网关/旧插件残留。
const globalScope = (typeof process !== 'undefined' && process) || (typeof globalThis !== 'undefined' ? globalThis : global);
const STOPPERS_KEY = '__huohoBotPenguinStoppers';
const stopperRegistry = Array.isArray(globalScope[STOPPERS_KEY]) ? globalScope[STOPPERS_KEY] : (globalScope[STOPPERS_KEY] = []);
let stoppedOrphans = 0;
for (const stop of stopperRegistry.splice(0)) {
    try { if (stop()) stoppedOrphans++; } catch (e) {
        log.warn('[HuHoBotPenguin] 停止旧运行实例失败：' + (e && e.message || e));
    }
}
if (stoppedOrphans > 0) log.warn('[HuHoBotPenguin] 已停止 ' + stoppedOrphans + ' 个未卸载的旧运行实例（防止双连接/消息双发）');

consoleCommandHandle = registerConsoleCommands();
startRuntime();
stopperRegistry.push(stopRuntime);

if (typeof ll !== 'undefined' && ll.onUnload) {
    ll.onUnload(() => {
        stopRuntime();
        const shared = getConsoleState();
        if (shared.kind === 'listener' && shared.handle) {
            try { mc.removeListener(shared.handle); } catch (e) { /* ignore */ }
        }
        shared.registered = false; shared.handle = null; shared.handler = null;
        const idx = stopperRegistry.indexOf(stopRuntime);
        if (idx !== -1) stopperRegistry.splice(idx, 1);
        log.info('[HuHoBotPenguin] 插件已卸载');
    });
}

// 测试/诊断钩子（不改变 LLSE 加载行为）
module.exports = {
    __test: {
        getRuntime: () => runtime,
        stopRuntime,
        startRuntime,
        reloadScope,
        handleConsoleCommand,
        getHost: () => activeHost
    }
};
