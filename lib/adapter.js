'use strict';

/**
 * 附属插件开放 API（对齐 Java 版 HuHoBotPenguin 适配器公共 API）。
 *
 * 通过 ll.exports 以命名空间 "HuHoBotPenguin" 导出给其他 LLSE 插件使用：
 *   - 事件监听：onRecvMsg / offRecvMsg、onBotCommand / offBotCommand
 *     （回调签名 fn(msgPack, event)；event 提供 replyText/replyMarkdown/setCancelled/isCancelled）
 *   - 运行时命令：registerBotCommand(key, command, permission, pushMenu) / unregisterBotCommand(key)
 *   - 认证查询：getAuthenticatedQq(groupOpenId, openId)
 *     （官方机器人 API 无法获取真实 QQ 号，已认证时返回该用户 OpenID 作为唯一标识）
 *   - 群发送：sendGroupText / sendGroupMarkdown / sendAllGroupsText / sendAllGroupsMarkdown
 *
 * 采用 globalThis 单例：huhobot reload 重建 Bot 后，附属插件持有的 API 引用仍然有效。
 */

const { renderCommand } = require('./customcommands');
const { PanelSync } = require('./panel');

const log = typeof logger !== 'undefined' ? logger : console;

const SINGLETON_KEY = '__huohoBotPenguinAdapter';

class Adapter {
    constructor() {
        this.bot = null;
        this.version = null;
        this._nextId = 1;
        this._recvListeners = new Map();   // id -> fn(msgPack, event)
        this._cmdListeners = new Map();    // id -> fn(msgPack, event)
        this._runtimeCommands = new Map(); // key -> { command, permission, pushMenu }
        this._readyListeners = new Map();      // id -> fn({version})
        this._privateListeners = new Map();    // id -> fn(msgPack, event)
        this._joinRequestListeners = new Map(); // id -> fn(msgPack, event)
        this._memberJoinListeners = new Map();  // id -> fn(pack, event)
        this._memberLeaveListeners = new Map(); // id -> fn(pack, event)
        this._botJoinListeners = new Map();     // id -> fn(pack, event) GROUP_ADD_ROBOT
        this._botLeaveListeners = new Map();    // id -> fn(pack, event) GROUP_DEL_ROBOT
        this._groupNotifyListeners = new Map(); // id -> fn(pack, event) 接收开关
        this._interactionListeners = new Map(); // id -> fn(pack, event) INTERACTION_CREATE
        this._regexCommands = new Map();       // id -> { regex, handler }
        this._unmatchedHandlers = new Map();   // id -> { fn, priority, seq }
        this._addons = new Map();              // name -> { name, version, description, author, registeredAt, commandCount }
        this.panel = new PanelSync();
        this._ackedInteractions = new Set();
        this._runtimeGeneration = 0;
    }

    /** 每次 startRuntime 时把新 Bot 门面挂到单例上。 */
    attachBot(bot) {
        this._runtimeGeneration++;
        this.bot = bot;
        this.panel.attachBot(bot);
    }

    /** 运行实例停止：使旧事件控制器失效，异步插件不能再用旧引用回复消息。 */
    detachBot() {
        this.bot = null;
        this._runtimeGeneration++;
    }

    /** 插件版本（main.js 启动时传入）。 */
    setVersion(version) {
        this.version = version;
    }

    getVersion() {
        if (this.version) return this.version;
        try {
            return require('../manifest.json').version || 'unknown';
        } catch (e) {
            return 'unknown';
        }
    }

    _ready() {
        return !!(this.bot && this.bot.qqclient);
    }

    _isEventActive(generation) {
        return generation === this._runtimeGeneration && !!this.bot;
    }

    // ---- MsgPack 快照 ----

    /**
     * 构造不可变消息快照（对齐 Java MsgPack 字段；官方群事件不含真实群号/附件，
     * groupId 恒为 null、mentions/attachments 恒为空数组）。
     * @param {object} message qqclient 发出的原始消息 { id, groupId, content, userId, username, memberRole, timestamp }
     * @param {object} [extras] 覆盖字段（如 commandKey / commandArguments）
     */
    buildMsgPack(message, extras) {
        const m = message || {};
        const pack = {
            messageId: String(m.id || ''),
            groupOpenId: String(m.groupId || ''),
            groupId: null,
            sender: {
                id: String(m.userId || ''),
                username: String(m.username || ''),
                memberRole: String(m.memberRole || '')
            },
            content: String(m.content == null ? '' : m.content),
            rawContent: String(m.rawContent == null ? (m.content == null ? '' : m.content) : m.rawContent),
            timestamp: m.timestamp || null,
            messageSequence: 0,
            commandKey: null,
            commandArguments: null,
            mentions: [],
            attachments: []
        };
        return Object.assign(pack, extras || {});
    }

    /** 构造事件控制器：replyText / replyMarkdown / setCancelled / isCancelled。 */
    _makeEvent(pack) {
        const self = this;
        const generation = self._runtimeGeneration;
        let cancelled = false;
        const target = pack.groupOpenId || pack.userOpenId;
        const isPrivate = !pack.groupOpenId;
        // 消息事件用 msg_id；状态/互动事件用 event_id（原始完整 id，可含 INTERACTION_CREATE: 前缀）
        const eventId = pack.eventId || '';
        const msgId = pack.messageId || '';
        /** 主动/被动发送参数：有 event_id 用事件，否则用 msg_id，都没有则主动消息。 */
        function passiveOpts() {
            if (eventId) return { eventId };
            return {};
        }
        function activeOpts() {
            // 回退路径：绝不带 event_id
            if (msgId) return {};
            return {};
        }
        function active() { return self._isEventActive(generation); }
        /** 发送并在 event_id 无效（40034025/40034027）时回退为主动消息。 */
        function sendWithFallback(fnWithEvent, fnActive) {
            const p = eventId
                ? fnWithEvent(eventId).catch((err) => {
                    const m = String(err && err.message || '');
                    if (m.includes('40034025') || m.includes('40034027') || m.includes('event_id')) {
                        log.warn('[HuHoBotPenguin] event_id 被拒，改为主动消息：' + m.slice(0, 160));
                        return fnActive();
                    }
                    throw err;
                })
                : fnActive();
            p.catch((err) => {
                log.error('[HuHoBotPenguin] 事件回复失败：' + (err && err.message || err));
            });
        }
        return {
            pack,
            /** 回复触发消息（群消息被动回复 / 单聊被动回复 / 事件 event_id），返回是否已提交发送。 */
            replyText(text) {
                if (!active() || !self._ready() || !target || text === undefined || text === null) return false;
                sendWithFallback(
                    (eid) => isPrivate
                        ? self.bot.qqclient.sendPrivateMessage(target, String(text), undefined, 0, { eventId: eid })
                        : self.bot.qqclient.sendGroupMessage(target, String(text), undefined, { eventId: eid }),
                    () => isPrivate
                        ? self.bot.qqclient.sendPrivateMessage(target, String(text), msgId || undefined, 0, activeOpts())
                        : self.bot.qqclient.sendGroupMessage(target, String(text), msgId || undefined, activeOpts())
                );
                return true;
            },
            /** 回复 Markdown（msg_type=2），返回是否已提交发送。 */
            replyMarkdown(markdown) {
                if (!active() || !self._ready() || !target || markdown === undefined || markdown === null) return false;
                sendWithFallback(
                    (eid) => isPrivate
                        ? self.bot.qqclient.sendPrivateMessage(target, String(markdown), undefined, 2, { eventId: eid })
                        : self.bot.qqclient.sendMarkdown(target, String(markdown), undefined, { eventId: eid }),
                    () => isPrivate
                        ? self.bot.qqclient.sendPrivateMessage(target, String(markdown), msgId || undefined, 2, activeOpts())
                        : self.bot.qqclient.sendMarkdown(target, String(markdown), msgId || undefined, activeOpts())
                );
                return true;
            },
            /** 回复带内嵌键盘的消息，返回是否已提交发送。 */
            replyKeyboard(text, keyboard) {
                if (!active() || !self._ready() || !target || !keyboard || text === undefined || text === null) return false;
                if (typeof self.bot.qqclient.sendGroupKeyboard !== 'function') return false;
                sendWithFallback(
                    (eid) => self.bot.qqclient.sendGroupKeyboard(target, String(text), keyboard, undefined, {
                        msgType: 2,
                        eventId: eid
                    }),
                    () => self.bot.qqclient.sendGroupKeyboard(target, String(text), keyboard, msgId || undefined, {
                        msgType: 2
                    })
                );
                return true;
            },
            /** 取消事件，阻止后续默认处理（内置命令执行 / 命令模板执行 / 全量转发）。 */
            setCancelled() { cancelled = true; },
            isCancelled() { return cancelled; },
            /** 运行时实例是否仍存活（重载后旧异步任务应放弃回复）。 */
            isActive() { return active(); }
        };
    }

    // ---- 事件监听 ----

    /** 注册 QQ 消息监听（在公共命令处理前触发），返回监听器 id。 */
    onRecvMsg(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._recvListeners.set(id, fn);
        return id;
    }

    offRecvMsg(id) {
        return this._recvListeners.delete(Number(id));
    }

    /** 注册自定义命令命中监听（pack 含 commandKey/commandArguments），返回监听器 id。 */
    onBotCommand(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._cmdListeners.set(id, fn);
        return id;
    }

    offBotCommand(id) {
        return this._cmdListeners.delete(Number(id));
    }

    /**
     * 触发 OnBotRecvMsg。任一监听器取消即短路。
     * @returns {{cancelled: boolean}}
     */
    fireRecvMsg(message) {
        const result = { cancelled: false };
        if (this._recvListeners.size === 0) return result;
        const pack = this.buildMsgPack(message);
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(this._recvListeners.entries())) {
            try {
                fn(pack, event);
            } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 onRecvMsg 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) {
                result.cancelled = true;
                break;
            }
        }
        return result;
    }

    /**
     * 触发 OnBotCommand（pack 需带 commandKey/commandArguments）。
     * @param {object} pack buildMsgPack 的产物
     * @returns {{cancelled: boolean}}
     */
    fireBotCommand(pack) {
        const result = { cancelled: false };
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(this._cmdListeners.entries())) {
            try {
                fn(pack, event);
            } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 onBotCommand 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) {
                result.cancelled = true;
                break;
            }
        }
        return result;
    }

    // ---- 就绪 / 单聊 / 入群申请事件 ----

    /** 注册机器人就绪监听（网关 READY 后触发一次），返回监听器 id。 */
    onReady(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._readyListeners.set(id, fn);
        return id;
    }

    offReady(id) {
        return this._readyListeners.delete(Number(id));
    }

    fireReady() {
        if (this._readyListeners.size === 0) return;
        const pack = { version: this.getVersion() };
        for (const [id, fn] of Array.from(this._readyListeners.entries())) {
            try { fn(pack); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 onReady 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
        }
    }

    /** 注册单聊消息监听（C2C_MESSAGE_CREATE），返回监听器 id。 */
    onPrivateMsg(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._privateListeners.set(id, fn);
        return id;
    }

    offPrivateMsg(id) {
        return this._privateListeners.delete(Number(id));
    }

    firePrivateMsg(message) {
        if (this._privateListeners.size === 0) return;
        const pack = {
            messageId: String(message.id || ''),
            userOpenId: String(message.userOpenId || ''),
            content: String(message.content == null ? '' : message.content),
            timestamp: message.timestamp || null,
            mentions: [],
            attachments: []
        };
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(this._privateListeners.entries())) {
            try { fn(pack, event); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 onPrivateMsg 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) break;
        }
    }

    /** 注册入群申请监听（GROUP_JOIN_REQUEST，机器人需为群管理员），返回监听器 id。 */
    onJoinRequest(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._joinRequestListeners.set(id, fn);
        return id;
    }

    offJoinRequest(id) {
        return this._joinRequestListeners.delete(Number(id));
    }

    fireJoinRequest(request) {
        if (this._joinRequestListeners.size === 0) return;
        const pack = {
            groupOpenId: String(request.groupOpenId || ''),
            memberOpenid: String(request.memberOpenid || ''),
            username: String(request.username || ''),
            joinRequestId: String(request.joinRequestId || ''),
            applyAt: String(request.applyAt || ''),
            verifyMessage: String(request.verifyMessage || ''),
            mentions: [],
            attachments: []
        };
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(this._joinRequestListeners.entries())) {
            try { fn(pack, event); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 onJoinRequest 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) break;
        }
    }

    // ---- 群成员加入 / 退出 ----

    /** 注册群成员加入监听（GROUP_MEMBER_ADD），返回监听器 id。 */
    onMemberJoin(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._memberJoinListeners.set(id, fn);
        return id;
    }

    offMemberJoin(id) {
        return this._memberJoinListeners.delete(Number(id));
    }

    fireMemberJoin(payload) {
        this._fireMemberEvent(this._memberJoinListeners, 'onMemberJoin', payload);
    }

    /** 注册群成员退出监听（GROUP_MEMBER_REMOVE），返回监听器 id。 */
    onMemberLeave(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._memberLeaveListeners.set(id, fn);
        return id;
    }

    offMemberLeave(id) {
        return this._memberLeaveListeners.delete(Number(id));
    }

    fireMemberLeave(payload) {
        this._fireMemberEvent(this._memberLeaveListeners, 'onMemberLeave', payload);
    }

    _fireMemberEvent(map, label, payload) {
        if (!map || map.size === 0) return;
        const pack = {
            groupOpenId: String((payload && payload.groupOpenId) || ''),
            memberOpenid: String((payload && payload.memberOpenid) || ''),
            userOpenid: String((payload && payload.userOpenid) || ''),
            timestamp: payload && payload.timestamp != null ? payload.timestamp : null,
            eventId: String((payload && payload.eventId) || ''),
            mentions: [],
            attachments: []
        };
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(map.entries())) {
            try { fn(pack, event); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 ' + label + ' 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) break;
        }
    }

    // ---- 机器人进出群 / 群通知开关 / 互动 ----

    /** 注册机器人加入群监听（GROUP_ADD_ROBOT），返回监听器 id。 */
    onBotJoinGroup(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._botJoinListeners.set(id, fn);
        return id;
    }

    offBotJoinGroup(id) {
        return this._botJoinListeners.delete(Number(id));
    }

    fireBotJoinGroup(payload) {
        this._fireGroupStateEvent(this._botJoinListeners, 'onBotJoinGroup', payload);
    }

    /** 注册机器人退出群监听（GROUP_DEL_ROBOT），返回监听器 id。 */
    onBotLeaveGroup(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._botLeaveListeners.set(id, fn);
        return id;
    }

    offBotLeaveGroup(id) {
        return this._botLeaveListeners.delete(Number(id));
    }

    fireBotLeaveGroup(payload) {
        this._fireGroupStateEvent(this._botLeaveListeners, 'onBotLeaveGroup', payload);
    }

    /**
     * 注册群资料页「通知」开关监听（GROUP_MSG_RECEIVE 开 / GROUP_MSG_REJECT 关）。
     * 官方文档有此事件（Intent 1<<25），但实测 QQ 往往不往 WS 推送；
     * 勿与 INTERACTION type 18/19「允许主动发言」授权混淆。
     * fn(pack, event)，pack.enabled=true 表示开启。
     */
    onGroupNotifySwitch(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._groupNotifyListeners.set(id, fn);
        return id;
    }

    offGroupNotifySwitch(id) {
        return this._groupNotifyListeners.delete(Number(id));
    }

    fireGroupNotifySwitch(payload, enabled) {
        if (this._groupNotifyListeners.size === 0) {
            log.debug && log.debug('[HuHoBotPenguin] 群通知开关事件无监听器，丢弃 enabled=' + !!enabled);
            return;
        }
        const pack = {
            groupOpenId: String((payload && payload.groupOpenId) || ''),
            opMemberOpenid: String((payload && payload.opMemberOpenid) || ''),
            enabled: !!enabled,
            timestamp: payload && payload.timestamp != null ? payload.timestamp : null,
            eventId: String((payload && payload.eventId) || ''),
            mentions: [],
            attachments: []
        };
        log.info('[HuHoBotPenguin] 分发群通知开关：enabled=' + pack.enabled +
            ' group=' + pack.groupOpenId + ' 监听器=' + this._groupNotifyListeners.size);
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(this._groupNotifyListeners.entries())) {
            try { fn(pack, event); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 onGroupNotifySwitch 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) break;
        }
    }

    _fireGroupStateEvent(map, label, payload) {
        if (!map || map.size === 0) return;
        const pack = {
            groupOpenId: String((payload && payload.groupOpenId) || ''),
            opMemberOpenid: String((payload && payload.opMemberOpenid) || ''),
            timestamp: payload && payload.timestamp != null ? payload.timestamp : null,
            eventId: String((payload && payload.eventId) || ''),
            mentions: [],
            attachments: []
        };
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(map.entries())) {
            try { fn(pack, event); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 ' + label + ' 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) break;
        }
    }

    /**
     * 注册互动事件监听（INTERACTION_CREATE：键盘按钮 type=11 / 快捷菜单 type=12 等）。
     * 默认在分发前已自动 PUT 应答 type=11/12（见 handleInteraction）。
     * fn(pack, event)：pack 含 id / type / scene / buttonId / buttonData / groupOpenId / userOpenId。
     */
    onInteraction(fn) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        this._interactionListeners.set(id, fn);
        return id;
    }

    offInteraction(id) {
        return this._interactionListeners.delete(Number(id));
    }

    fireInteraction(payload) {
        if (this._interactionListeners.size === 0) return;
        const p = payload || {};
        const pack = {
            messageId: '',
            groupOpenId: String(p.groupOpenId || ''),
            userOpenId: String(p.userOpenId || ''),
            interactionId: String(p.id || ''),
            type: p.type != null ? Number(p.type) : 0,
            scene: String(p.scene || ''),
            chatType: p.chatType != null ? Number(p.chatType) : null,
            groupMemberOpenid: String(p.groupMemberOpenid || ''),
            buttonId: String(p.buttonId || ''),
            buttonData: String(p.buttonData || ''),
            featureId: String(p.featureId || ''),
            messageOpenId: String(p.messageOpenId || ''),
            authorize: p.authorize || null,
            timestamp: p.timestamp != null ? p.timestamp : null,
            // 消息 event_id 用原始完整 id；interactionId 已剥 INTERACTION_CREATE: 前缀供 PUT
            eventId: String(p.eventId || p.id || ''),
            mentions: [],
            attachments: [],
            raw: p.raw || null
        };
        const event = this._makeEvent(pack);
        for (const [id, fn] of Array.from(this._interactionListeners.entries())) {
            try { fn(pack, event); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件 onInteraction 监听器 #' + id + ' 出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) break;
        }
    }

    /**
     * 应答互动事件（PUT /interactions/{id}）。type=11/12 同一 id 只能应答一次。
     * @param {string} interactionId
     * @param {number} [code] 0=成功（默认）
     * @returns {Promise<object>}
     */
    ackInteraction(interactionId, code) {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        const id = String(interactionId || '').replace(/^INTERACTION_CREATE:/, '');
        if (!id) return Promise.reject(new Error('interactionId 为空'));
        if (this._ackedInteractions.has(id)) {
            return Promise.reject(new Error('互动已应答过：' + id));
        }
        this._ackedInteractions.add(id);
        if (this._ackedInteractions.size > 500) {
            const it = this._ackedInteractions.values();
            this._ackedInteractions.delete(it.next().value);
        }
        return this.bot.qqclient.ackInteraction(id, code);
    }

    /**
     * 处理互动事件：必要时自动应答，再分发给附属插件。
     * @param {object} payload qqclient interaction 事件
     * @param {boolean} autoAck 是否对 type=11/12 自动 PUT 应答
     */
    handleInteraction(payload, autoAck) {
        const p = payload || {};
        const needsAck = p.type === 11 || p.type === 12;
        if (autoAck && needsAck && this._ready()) {
            this.bot.qqclient.ackInteraction(p.id, 0).catch((err) => {
                log.warn('[HuHoBotPenguin] 互动自动应答失败 id=' + p.id + '：' + err.message);
            });
            this._ackedInteractions.add(String(p.id));
            if (this._ackedInteractions.size > 500) {
                const it = this._ackedInteractions.values();
                this._ackedInteractions.delete(it.next().value);
            }
        }
        this.fireInteraction(p);
    }

    // ---- 正则命令 ----

    /**
     * 注册正则命令：群消息未命中内置/运行时命令时，依次尝试正则匹配。
     * handler 签名 fn(msgPack, match, event)；event.setCancelled 可取消后续默认处理。
     * @returns {number} 监听器 id，参数非法返回 -1
     */
    registerRegexCommand(pattern, flags, handler) {
        if (typeof handler !== 'function' || !pattern) return -1;
        let regex;
        try {
            regex = new RegExp(String(pattern), String(flags || ''));
        } catch (e) {
            log.warn('[HuHoBotPenguin] registerRegexCommand 正则非法：' + (e && e.message || e));
            return -1;
        }
        const id = this._nextId++;
        this._regexCommands.set(id, { regex, handler });
        log.info('[HuHoBotPenguin] 附属插件注册正则命令：/' + pattern + '/' + (flags || ''));
        return id;
    }

    unregisterRegexCommand(id) {
        return this._regexCommands.delete(Number(id));
    }

    /**
     * 触发正则命令匹配（cleaned 为去 @ 前缀的消息文本）。
     * @returns {{cancelled: boolean}} cancelled=true 时取消后续默认处理
     */
    fireRegexCommands(cleaned, message) {
        const result = { cancelled: false };
        if (this._regexCommands.size === 0) return result;
        for (const [, item] of Array.from(this._regexCommands.entries())) {
            const match = item.regex.exec(cleaned);
            if (!match) continue;
            const pack = this.buildMsgPack(message, { regexMatches: match.slice(0) });
            const event = this._makeEvent(pack);
            try { item.handler(pack, match, event); } catch (e) {
                log.error('[HuHoBotPenguin] 附属插件正则命令出错：' + (e && e.stack || e));
            }
            if (event.isCancelled()) {
                result.cancelled = true;
                break;
            }
        }
        return result;
    }

    // ---- 兜底消息处理器（核心命令/正则/全量转发均未处理后调用） ----

    /**
     * 注册未命中消息处理器。多个处理器按 priority 升序（小者优先）执行，
     * 同一优先级按注册顺序；同步返回 truthy 即认领该消息，后续处理器不再调用。
     * 处理器签名 fn(bot, message)；异步工作应在内部执行，并用事件控制器回复。
     * @param {Function} fn
     * @param {{priority?: number}} [opts]
     * @returns {number} id，非法参数返回 -1
     */
    onUnmatchedMessage(fn, opts) {
        if (typeof fn !== 'function') return -1;
        const id = this._nextId++;
        const priority = opts && Number.isFinite(Number(opts.priority)) ? Number(opts.priority) : 100;
        this._unmatchedHandlers.set(id, { fn, priority, seq: id });
        return id;
    }

    offUnmatchedMessage(id) {
        return this._unmatchedHandlers.delete(Number(id));
    }

    /**
     * 触发兜底处理器。返回 {claimed:boolean, id?:number}。
     * 任一处理器异常只记录日志，不影响后续处理器或核心。
     */
    fireUnmatchedMessage(bot, message) {
        const result = { claimed: false, id: null };
        if (this._unmatchedHandlers.size === 0) return result;
        const pack = this.buildMsgPack(message);
        const event = this._makeEvent(pack);
        const ordered = Array.from(this._unmatchedHandlers.entries())
            .sort((a, b) => (a[1].priority - b[1].priority) || (a[1].seq - b[1].seq));
        for (const [id, item] of ordered) {
            try {
                if (item.fn(bot, message, event)) {
                    result.claimed = true;
                    result.id = id;
                    return result;
                }
            } catch (e) {
                log.error('[HuHoBotPenguin] 未命中消息处理器 #' + id + ' 出错：' + (e && e.stack || e));
            }
        }
        return result;
    }

    // ---- 附属插件元数据注册 ----

    /**
     * 注册附属插件元数据（WebUI「附属插件」页与「已加载插件」群指令展示用）。
     * 附属插件加载时调用一次即可；重复注册覆盖更新（如 reload 后重新注册）。
     * @returns {boolean} 是否注册成功
     */
    registerAddon(name, version, description, author) {
        const n = String(name || '').trim();
        if (!n) return false;
        const prev = this._addons.get(n);
        this._addons.set(n, {
            name: n,
            // 对齐 Java Addon 默认版本 "1.0.0"
            version: String(version || '').trim() || '1.0.0',
            description: String(description || '').trim(),
            author: String(author || '').trim(),
            registeredAt: new Date().toISOString(),
            commandCount: prev ? prev.commandCount : 0
        });
        log.info('[HuHoBotPenguin] 附属插件已注册：' + n +
            ' v' + (String(version || '').trim() || '1.0.0') + (author ? '（' + author + '）' : ''));
        return true;
    }

    unregisterAddon(name) {
        const removed = this._addons.delete(String(name || '').trim());
        if (removed) log.info('[HuHoBotPenguin] 附属插件已注销：' + name);
        return removed;
    }

    /** 已注册附属插件列表（数组，按注册顺序）。 */
    getAddons() {
        return Array.from(this._addons.values());
    }

    // ---- 元信息与管理能力包装 ----

    /** 配置的群 OpenID 列表副本。 */
    getGroups() {
        return this.bot ? this.bot.config.getList('bot.groups').slice() : [];
    }

    /**
     * 判断是否管理员（基于配置 admin.openids + 手动管理员；不含群 QQ 管理员角色，
     * 角色只在消息上下文可知）。
     */
    isAdmin(groupOpenId, openId) {
        if (!this.bot || !groupOpenId || !openId) return false;
        return this.bot.state.isManualAdmin(groupOpenId, openId);
    }

    /** 获取机器人信息（GET /users/@me），返回 Promise<{id, username, avatar}>。 */
    getBotInfo() {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        return this.bot.qqclient.getBotInfo();
    }

    /** 发送单聊文本消息，返回是否已提交发送。 */
    sendPrivateText(userOpenId, text, msgId) {
        if (!this._ready() || !userOpenId || text === undefined || text === null) return false;
        this.bot.qqclient.sendPrivateMessage(String(userOpenId), String(text), msgId || undefined);
        return true;
    }

    /**
     * 撤回群消息，返回 Promise。发送超 2 分钟不可撤；须为群管理员才能撤他人消息。
     * 成功后可用 sendGroupText 的发送响应 id，或消息事件里的 messageId。
     */
    recallGroupMessage(groupOpenId, messageId) {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        return this.bot.qqclient.recallGroupMessage(groupOpenId, messageId);
    }

    /** 撤回单聊消息（仅机器人自己发的），返回 Promise。 */
    recallPrivateMessage(userOpenId, messageId) {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        return this.bot.qqclient.recallPrivateMessage(userOpenId, messageId);
    }

    /**
     * 发送带内嵌键盘的群消息，返回 Promise（响应含 id 可用于撤回）。
     * @param {string} groupOpenId
     * @param {string} content 文本或 Markdown
     * @param {object} keyboard { id } 或 { content: { rows } }
     * @param {string} [msgId]
     * @param {object} [opts] { msgType?: 0|2, eventId?: string }
     */
    sendGroupKeyboard(groupOpenId, content, keyboard, msgId, opts) {
        if (!this._ready() || !groupOpenId || !keyboard) {
            return Promise.reject(new Error('参数不足或 QQ 机器人未启动'));
        }
        return this.bot.qqclient.sendGroupKeyboard(String(groupOpenId), String(content), keyboard, msgId || undefined, opts);
    }

    /** 禁言群成员（机器人需群管理员，最长 30 天），返回 Promise。 */
    muteMember(groupOpenId, memberOpenid, durationSeconds) {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        return this.bot.qqclient.muteMember(groupOpenId, memberOpenid, durationSeconds);
    }

    /** 解除群成员禁言，返回 Promise。 */
    unmuteMember(groupOpenId, memberOpenid) {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        return this.bot.qqclient.unmuteMember(groupOpenId, memberOpenid);
    }

    /** 拉取入群申请列表，返回 Promise<{list, next_cursor}>。 */
    getJoinRequests(groupOpenId, cursor, limit) {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        return this.bot.qqclient.getJoinRequests(groupOpenId, cursor, limit);
    }

    /** 审批入群申请（options: {approve, joinRequestId, rejectReason, addToBlacklist}），返回 Promise。 */
    approveJoinRequest(groupOpenId, memberOpenid, options) {
        if (!this._ready()) return Promise.reject(new Error('QQ 机器人未启动'));
        return this.bot.qqclient.approveJoinRequest(groupOpenId, memberOpenid, options);
    }

    // ---- 运行时命令 ----

    /**
     * 注册运行时自定义命令（对齐 Java registerBotCommand）。
     * 4 参：registerBotCommand(key, command, permission, pushMenu) — 独立命令
     * 5 参：registerBotCommand(addonName, key, command, permission, pushMenu) — 关联到已注册扩展
     * pushMenu=true 时把命令同步到 QQ 官方 group 指令面板（异步，不阻塞注册）。
     */
    registerBotCommand() {
        const args = Array.prototype.slice.call(arguments);
        let addonName = null;
        let key, command, permission, pushMenu;
        if (args.length >= 5) {
            addonName = String(args[0] || '').trim() || null;
            key = args[1];
            command = args[2];
            permission = args[3];
            pushMenu = args[4];
        } else {
            key = args[0];
            command = args[1];
            permission = args[2];
            pushMenu = args[3];
        }
        const k = String(key || '').trim();
        const c = String(command || '');
        if (!k || !c) {
            log.warn('[HuHoBotPenguin] registerBotCommand 参数非法：key/command 不能为空');
            return false;
        }
        const perm = Number(permission) > 0 ? 1 : 0;
        const menu = !!pushMenu;
        const prev = this._runtimeCommands.get(k);
        this._runtimeCommands.set(k, { command: c, permission: perm, pushMenu: menu, addonName });
        // 关联扩展时维护命令计数（换绑先从旧扩展扣掉）
        if (prev && prev.addonName && prev.addonName !== addonName) {
            this._bumpAddonCommandCount(prev.addonName, -1);
        }
        if (addonName) this._bumpAddonCommandCount(addonName, 1);
        log.info('[HuHoBotPenguin] 附属插件注册运行时命令：' + k + ' → ' + c +
            (addonName ? '（' + addonName + '）' : '') +
            '（permission=' + perm + (menu ? '，pushMenu' : '') + '）');
        if (menu) this.panel.addCommand(k, perm > 0);
        return true;
    }

    /** 增减某扩展的命令计数（未注册的扩展静默忽略）。 */
    _bumpAddonCommandCount(name, delta) {
        const a = this._addons.get(String(name || '').trim());
        if (!a) return;
        a.commandCount = Math.max(0, (a.commandCount || 0) + delta);
    }

    unregisterBotCommand(key) {
        const k = String(key || '').trim();
        const item = this._runtimeCommands.get(k);
        const removed = this._runtimeCommands.delete(k);
        if (removed) {
            log.info('[HuHoBotPenguin] 附属插件注销运行时命令：' + k);
            if (item && item.addonName) this._bumpAddonCommandCount(item.addonName, -1);
            // 曾同步过面板（或无法确认）时尝试移除；removeCommand 本地镜像无记录时不发请求
            if (!item || item.pushMenu) this.panel.removeCommand(k);
        }
        return removed;
    }

    /** 按命令名长度降序匹配运行时命令（与内置命令同规则）。 */
    matchRuntimeCommand(cleaned) {
        const keys = Array.from(this._runtimeCommands.keys()).sort((a, b) => b.length - a.length);
        for (const key of keys) {
            if (cleaned === key || cleaned.startsWith(key + ' ')) {
                return { key, params: cleaned === key ? '' : cleaned.slice(key.length).trim() };
            }
        }
        return null;
    }

    /** 执行运行时命令模板（未被监听器取消时调用）。 */
    executeRuntimeCommand(match, message) {
        const item = this._runtimeCommands.get(match.key);
        if (!item || !this.bot) return false;
        const command = renderCommand(item.command, match.params, message.groupId, message.userId, 'huhobot adapter');
        this.bot.sendCommand(command);
        return true;
    }

    // ---- 认证查询 ----

    /**
     * 查询指定群指定用户的认证状态（对齐 Java getAuthenticatedQq）。
     * 官方机器人 API 拿不到真实 QQ 号，已认证时返回该用户 OpenID，未认证返回 null。
     */
    getAuthenticatedQq(groupOpenId, openId) {
        if (!this.bot || !groupOpenId || !openId) return null;
        return this.bot.state.isAuthenticated(groupOpenId, openId) ? String(openId) : null;
    }

    /** 查询绑定游戏名（LLSE 版扩展），无绑定返回 null。 */
    getBindingName(groupOpenId, openId) {
        if (!this.bot || !groupOpenId || !openId) return null;
        return this.bot.state.getBindingName(groupOpenId, openId);
    }

    // ---- 群发送 ----

    sendGroupText(groupOpenId, text, msgId) {
        if (!this._ready() || !groupOpenId || text === undefined || text === null) return false;
        this.bot.qqclient.sendGroupMessage(String(groupOpenId), String(text), msgId || undefined);
        return true;
    }

    sendGroupMarkdown(groupOpenId, markdown, msgId, opts) {
        if (!this._ready() || !groupOpenId || markdown === undefined || markdown === null) return false;
        if (typeof this.bot.qqclient.sendMarkdown !== 'function') return false;
        this.bot.qqclient.sendMarkdown(String(groupOpenId), String(markdown), msgId || undefined, opts);
        return true;
    }

    sendAllGroupsText(text) {
        if (!this._ready() || text === undefined || text === null) return false;
        this.bot.sendToAllGroups(String(text));
        return true;
    }

    sendAllGroupsMarkdown(markdown) {
        if (!this._ready() || markdown === undefined || markdown === null) return false;
        if (typeof this.bot.qqclient.sendMarkdown !== 'function') return false;
        for (const groupId of this.bot.config.getList('bot.groups')) {
            this.bot.qqclient.sendMarkdown(groupId, String(markdown));
        }
        return true;
    }
}

/**
 * 取跨热重载共享的单例：挂在 process 上（同一 Node 进程内跨脚本上下文可见），
 * globalThis 在 LSE 热重载的新上下文中是隔离的，不可用于跨 reload 共享。
 */
function getSharedAdapter() {
    const scope = (typeof process !== 'undefined' && process) ||
        (typeof globalThis !== 'undefined' ? globalThis : global);
    if (!scope[SINGLETON_KEY]) scope[SINGLETON_KEY] = new Adapter();
    return scope[SINGLETON_KEY];
}

module.exports = { Adapter, getSharedAdapter };
