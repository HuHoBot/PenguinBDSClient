'use strict';

/** 官方 WebUI 插件配置 schema（独立命名空间 huhobot-webui）。 */
const WEBUI_SCHEMA = {
    title: 'HuHoBot WebUI',
    description: '可选的本地管理面板；密码只保存 scrypt 哈希',
    version: 1,
    defaults: {
        'webui.enabled': false,
        'webui.host': '127.0.0.1',
        'webui.port': 8088,
        'webui.username': 'admin',
        'webui.password': '',
        'webui.tls.cert': '',
        'webui.tls.key': '',
        'webui.trust-proxy': false,
        'webui.public-hosts': [],
        'webui.session-hours': 12
    },
    fields: [
        { key: 'webui.enabled', type: 'bool', label: '启用 WebUI', group: 'webui' },
        { key: 'webui.host', type: 'string', label: '监听地址', group: 'webui', description: '默认 127.0.0.1；非回环必须启用 HTTPS' },
        { key: 'webui.port', type: 'number', min: 1, max: 65535, label: '端口', group: 'webui' },
        { key: 'webui.username', type: 'string', label: '用户名', group: 'webui', pattern: '^[^\\s]{1,64}$' },
        { key: 'webui.password', type: 'password', label: '管理员密码', group: 'webui', description: '至少 8 位；只保存 scrypt 哈希；留空表示不修改' },
        { key: 'webui.tls.cert', type: 'string', label: 'TLS 证书文件路径（PEM）', group: 'webui-tls' },
        { key: 'webui.tls.key', type: 'string', label: 'TLS 私钥文件路径（PEM）', group: 'webui-tls' },
        { key: 'webui.trust-proxy', type: 'bool', label: '信任本机反向代理的协议/来源头', group: 'webui' },
        { key: 'webui.public-hosts', type: 'csv', label: '允许的外部 Host（反向代理域名）', group: 'webui' },
        { key: 'webui.session-hours', type: 'number', min: 1, max: 168, label: '会话最长有效小时数', group: 'webui' }
    ]
};

module.exports = { WEBUI_SCHEMA };
