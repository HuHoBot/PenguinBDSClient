'use strict';

/** 官方 AI 插件配置 schema（独立命名空间 huhobot-ai）。 */
const AI_SCHEMA = {
    title: 'HuHoBot AI',
    description: 'OpenAI 兼容 LLM 助理、function calling 与自定义 Skill',
    version: 1,
    defaults: {
        'ai.enabled': false,
        'ai.base-url': '',
        'ai.api-key': '',
        'ai.model': 'gpt-4o-mini',
        'ai.system-prompt': '你是服务器管理助理，用中文简洁回复。',
        'ai.max-tokens': 1000,
        'ai.temperature': 0.7,
        'ai.context-limit': 10,
        'ai.timeout': 15000,
        'ai.admin-openids': [],
        'ai.skills': [],
        'ai.tools.member-read': true,
        'ai.tools.confirm-write': true
    },
    fields: [
        { key: 'ai.enabled', type: 'bool', label: '启用 AI', group: 'ai' },
        { key: 'ai.base-url', type: 'url', label: 'OpenAI 兼容接口地址', group: 'ai', description: '非回环地址必须使用 https://' },
        { key: 'ai.api-key', type: 'secret', label: 'API 密钥', group: 'ai', description: 'AES-256-GCM 加密保存；留空表示不修改' },
        { key: 'ai.model', type: 'string', label: '模型', group: 'ai' },
        { key: 'ai.system-prompt', type: 'textarea', label: '系统提示词', group: 'ai' },
        { key: 'ai.max-tokens', type: 'number', min: 1, max: 32768, label: '最大 tokens', group: 'ai', hidden: true },
        { key: 'ai.temperature', type: 'step', min: 0, max: 2, label: '温度', group: 'ai', hidden: true },
        { key: 'ai.context-limit', type: 'number', min: 0, max: 100, label: '每群上下文条数', group: 'ai', hidden: true },
        { key: 'ai.timeout', type: 'number', min: 1000, max: 120000, label: '超时 (ms)', group: 'ai', hidden: true },
        { key: 'ai.admin-openids', type: 'csv', label: 'AI 管理员 OpenID（可确认写操作）', group: 'ai' },
        { key: 'ai.skills', type: 'json', label: '自定义 Skill（JSON 数组）', group: 'skills', hidden: true },
        { key: 'ai.tools.member-read', type: 'bool', label: '允许普通群成员调用只读查询工具', group: 'ai' },
        { key: 'ai.tools.confirm-write', type: 'bool', label: '写操作需要管理员二次确认', group: 'ai', description: '强烈建议保持开启' }
    ]
};

module.exports = { AI_SCHEMA };
