'use strict';

/**
 * 官方 AI 附属插件入口。
 * 依赖核心宿主 v2 API；不引用核心内部模块，不依赖 WebUI。
 */

const { AI_SCHEMA } = require('./config-schema');
const { Agent } = require('./agent');

module.exports = function huhobotAiAddon(addon) {
    const config = addon.configure(AI_SCHEMA);
    const host = addon.host;
    if (!host || !host.storage || !host.server) throw new Error('HuHoBot AI 需要核心宿主 v2 提供 storage/server 能力');
    // AAD 必须与旧 ai-context.json 迁移时使用的一致
    const storage = host.storage.sealedJson('contexts.enc.json', 'addons/huhobot-ai/contexts');
    const agent = new Agent({ config, server: host.server, storage, log: addon.logger });

    // 供 WebUI 等管理插件可选消费的稳定服务
    addon.provide('ai', {
        getStatus: () => agent.status(),
        isEnabled: () => agent.isEnabled(),
        getTools: () => agent.getTools(),
        getSkills: () => agent.getSkills(),
        testChat: (messages, actor, options) => agent.testChat(messages, actor, options)
    });

    if (agent.status().error) addon.logger.warn(agent.status().error);

    // 仅兜底未被核心命令、运行时命令、正则命令或全量转发处理的消息
    addon.onUnmatchedMessage((bot, message, event) => {
        if (!agent.isEnabled() || agent.stopped) return false;
        const ctx = {
            groupId: message.groupId,
            userId: message.userId,
            username: message.username,
            memberRole: message.memberRole,
            msgId: message.id,
            content: String(message.content || ''),
            event
        };
        agent.handleMessage(ctx).then((reply) => {
            if (!reply || agent.stopped) return;
            if (event && typeof event.isActive === 'function' && !event.isActive()) return;
            if (event && typeof event.replyText === 'function') event.replyText(reply);
        }).catch((e) => {
            addon.logger.error('AI 回复失败：' + (e && e.message || e));
        });
        return true;
    }, { priority: 100 });

    addon.onUnload(() => { agent.stop(); });
};
