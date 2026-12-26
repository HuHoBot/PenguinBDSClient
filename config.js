'use strict';

/**
 * 唯一核心插件 HuHoBotPenguin-LLSE 的配置 schema。
 *
 * 这里只声明核心配置；ai.* 属于官方插件 huhobot-ai，webui.* 属于官方插件 huhobot-webui。
 * secret 类型只进入加密凭据库，不会写入 config.json。
 */

const CONFIG_VERSION = 9;

const COMMAND_NAMES = [
    '查信息', '查管理', '加管理', '删管理', '管理方式', '添加白名单', '删除白名单',
    '查白名单', '查在线', '在线服务器', 'motd', '发信息', '发消息', '执行命令',
    '执行', '管理员执行', '全量', '认证', '解除认证', '绑定白名单', '解绑白名单',
    '解除绑定', '已加载插件'
];

const DEFAULTS = {
    'config-version': CONFIG_VERSION,
    'bot.app-id': '',
    'bot.secret': '',
    'bot.name': 'HuHoBot',
    'bot.groups': [],
    'bot.auto-qr': true, // 已废弃：仅为兼容旧配置保留，不再自动发起扫码
    'setup.prompt-on-start': true,
    'serverName': '',

    'chat-format.from-game': '[游戏] {name}: {message}',
    'chat-format.from-group': '[QQ] {name}: {message}',
    'chat-format.post-chat': true,
    'chat-format.start-with': '#',

    'whitelist.add-command': 'whitelist add {name}',
    'whitelist.del-command': 'whitelist remove {name}',

    'filter-regex': [],
    'admin.mode': 'both',
    'admin.openids': [],

    'features.full-amount': false,
    'features.markdown-query-online': true,
    'features.markdown-whitelist': true,
    'features.push-menu': true,
    'features.online-tps': true,
    'features.load-addons': true,
    'features.auto-ack-interaction': true,

    'addon-center.enabled': false,
    'addon-center.api-base': 'https://addon.txssb.cn/api.php',
    'addon-center.filter-lse-only': true,

    'motd.ip': '',
    'motd.port': 19132,
    'motd.use-markdown': true,
    'motd.api': 'https://motd.minebbs.com/api/status_img?ip={ip}&port={port}',
    'motd.text': '当前在线：{online} 人\n{players}',

    'join-leave.enabled': true,
    'join-leave.join-format': '[{server}] 🟢{name}进入服务器',
    'join-leave.leave-format': '[{server}] 🔴{name}退出服务器',

    'audit.base-url': '',
    'audit.api-key': '',
    'audit.model': 'gpt-4o-mini',

    'custom-commands': [],
    'debug.probe': false,
    'debug.log-events': false
};

const FIELDS = [
    { key: 'bot.app-id', type: 'string', label: '机器人 AppID', group: 'bot' },
    { key: 'bot.secret', type: 'secret', label: '机器人 Secret', group: 'bot', description: '加密保存；留空表示不修改' },
    { key: 'bot.name', type: 'string', label: '机器人显示名', group: 'bot' },
    { key: 'bot.groups', type: 'csv', label: '允许/推送的群 OpenID', group: 'bot', description: '逗号分隔；留空表示允许所有群' },
    { key: 'bot.auto-qr', type: 'bool', label: '（已废弃）旧版自动扫码开关', group: 'bot', hidden: true },
    { key: 'setup.prompt-on-start', type: 'bool', label: '首次/未配置时在控制台显示配置向导', group: 'bot' },
    { key: 'serverName', type: 'string', label: '服务器名（进服通知前缀）', group: 'bot' },
    { key: 'chat-format.from-game', type: 'string', label: '游戏 → 群格式', group: 'chat' },
    { key: 'chat-format.from-group', type: 'string', label: '群 → 游戏格式', group: 'chat' },
    { key: 'chat-format.post-chat', type: 'bool', label: '群普通消息转发进游戏', group: 'chat' },
    { key: 'chat-format.start-with', type: 'string', label: '游戏聊天触发前缀（空=全部）', group: 'chat' },
    { key: 'whitelist.add-command', type: 'string', label: '添加白名单命令模板', group: 'whitelist' },
    { key: 'whitelist.del-command', type: 'string', label: '删除白名单命令模板', group: 'whitelist' },
    { key: 'admin.mode', type: 'select', options: ['both', 'qq', 'manual'], label: '管理员判定方式', group: 'admin' },
    { key: 'admin.openids', type: 'csv', label: '全局手动管理员 OpenID', group: 'admin' },
    { key: 'features.full-amount', type: 'bool', label: '默认开启全量转发', group: 'features' },
    { key: 'features.markdown-query-online', type: 'bool', label: '查在线使用 Markdown 卡片', group: 'features' },
    { key: 'features.markdown-whitelist', type: 'bool', label: '查白名单使用 Markdown 卡片', group: 'features' },
    { key: 'features.push-menu', type: 'bool', label: '同步 QQ 指令面板', group: 'features' },
    { key: 'features.online-tps', type: 'bool', label: '查在线附带 TPS', group: 'features' },
    { key: 'features.load-addons', type: 'bool', label: '加载 addons/ 附属插件', group: 'features' },
    { key: 'features.auto-ack-interaction', type: 'bool', label: '自动应答键盘互动', group: 'features' },
    { key: 'addon-center.enabled', type: 'bool', label: '启用插件中心（远程下载插件代码）', group: 'addon-center', description: '插件以完整 Node 权限运行，仅安装可信来源' },
    { key: 'addon-center.api-base', type: 'url', label: '插件中心 API', group: 'addon-center' },
    { key: 'addon-center.filter-lse-only', type: 'bool', label: '仅显示 LSE/LLSE 插件', group: 'addon-center' },
    { key: 'motd.ip', type: 'string', label: 'MOTD 服务器公网地址', group: 'motd' },
    { key: 'motd.port', type: 'number', min: 1, max: 65535, label: 'MOTD 端口', group: 'motd' },
    { key: 'motd.use-markdown', type: 'bool', label: 'Markdown 总开关', group: 'motd' },
    { key: 'motd.api', type: 'string', label: '状态图 URL 模板', group: 'motd' },
    { key: 'motd.text', type: 'textarea', label: '查在线纯文本模板', group: 'motd' },
    { key: 'join-leave.enabled', type: 'bool', label: '进服/退服通知', group: 'join-leave' },
    { key: 'join-leave.join-format', type: 'string', label: '进服通知模板', group: 'join-leave' },
    { key: 'join-leave.leave-format', type: 'string', label: '退服通知模板', group: 'join-leave' },
    { key: 'audit.base-url', type: 'url', label: '二审 OpenAI 兼容地址', group: 'audit' },
    { key: 'audit.api-key', type: 'secret', label: '二审 API Key', group: 'audit', description: '加密保存；留空表示不修改' },
    { key: 'audit.model', type: 'string', label: '二审模型', group: 'audit' },
    { key: 'filter-regex', type: 'json', label: '敏感词正则列表（JSON 数组）', group: 'filter' },
    { key: 'custom-commands', type: 'json', label: '自定义命令（JSON 数组）', group: 'custom' },
    { key: 'debug.probe', type: 'bool', label: '启动时输出网络探针', group: 'debug' },
    { key: 'debug.log-events', type: 'bool', label: '记录群事件调试日志', group: 'debug' }
];

for (const name of COMMAND_NAMES) {
    DEFAULTS['commands.' + name] = true;
    DEFAULTS['command-panel.' + name] = true;
    FIELDS.push({ key: 'commands.' + name, type: 'bool', label: '启用内置命令：' + name, group: 'commands', hidden: true });
    FIELDS.push({ key: 'command-panel.' + name, type: 'bool', label: '在指令面板展示：' + name, group: 'commands', hidden: true });
}

const CORE_SCHEMA = {
    id: 'core',
    title: 'HuHoBotPenguin 核心',
    description: 'QQ 机器人与 BDS 服务器的桥接核心',
    version: CONFIG_VERSION,
    defaults: DEFAULTS,
    fields: FIELDS
};

module.exports = { CORE_SCHEMA, DEFAULTS, FIELDS, CONFIG_VERSION, COMMAND_NAMES };
