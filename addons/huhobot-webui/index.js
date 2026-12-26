'use strict';

/**
 * 官方 WebUI 附属插件入口。
 * 仅通过核心 host.admin 访问脱敏配置、插件生命周期和扫码服务；AI 页面为可选集成。
 */

const { WEBUI_SCHEMA } = require('./config-schema');
const { WebUIServer } = require('./server');

module.exports = function huhobotWebUIAddon(addon) {
    const config = addon.configure(WEBUI_SCHEMA);
    if (!addon.host || !addon.host.admin) throw new Error('HuHoBot WebUI 需要声明 admin 权限并运行在核心宿主 v2 上');
    const server = new WebUIServer({ addon, config, hostView: addon.host });
    addon.provide('webui', {
        isRunning: () => server.running,
        issueSetupToken: (reason) => server._issueSetupToken(reason || 'reset')
    });
    addon.registerConsoleSubcommand('webui', (args) => server.consoleCommand(args));
    addon.onUnload(() => { server.stop(); });
    server.start();
};
