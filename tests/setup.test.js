'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { createTempCore, loadTempCore, cleanupCore, scanRuntimeForSecrets, waitFor } = require('./helpers');

/** 测试中避免真正连接 QQ 网关：替换临时副本里的 QQClient.start，同时保留完整重载流程。 */
function stubQQ(env) {
    const qq = require(path.join(env.tmp, 'lib', 'qqclient.js'));
    qq.QQClient.prototype.start = function startStub() { this.startedByStub = true; };
    return qq;
}

function stubQr(env) {
    const qr = require(path.join(env.tmp, 'lib', 'qrlogin.js'));
    const state = { calls: [], session: null };
    qr.startSession = (opts) => {
        const s = new EventEmitter();
        s.url = 'https://q.qq.com/qqbot/openclaw/connect.html?task_id=test-task&source=HuHoBotPenguin&_wv=2';
        s.state = 'waiting';
        s.stopped = false;
        s.snapshot = () => ({ state: s.state, url: s.url, taskId: 'test-task', credentials: null });
        state.calls.push(opts || {});
        state.session = s;
        return s;
    };
    // getSession 保持原实现即可：本测试不访问真实二维码服务
    return state;
}

test('首次启动未检测到配置：输出可选择的配置向导，不自动发起扫码', (t) => {
    const env = createTempCore({ addons: [] });
    const qr = stubQr(env);
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    const rt = loaded.runtime;
    assert.equal(rt.locked, false, rt.error || '');
    assert.equal(rt.hasQq, false);
    assert.equal(rt.client, null);
    assert.equal(qr.calls.length, 0, '新流程必须等待用户选择，不能自动拉起扫码');
    const joined = env.logs.join('\n');
    assert.match(joined, /首次启动：未检测到 config\.json/);
    assert.match(joined, /配置向导/);
    assert.match(joined, /\[1\] 二维码登录.*huhobot setup qr/);
    assert.match(joined, /\[2\] 手动配置.*huhobot setup manual/);
    assert.match(joined, /huhobot setup manual <AppID> <AppSecret>/);
    assert.ok(fs.existsSync(path.join(env.tmp, 'config.json')), '仍会自动生成默认配置文件');
    const cfg = JSON.parse(fs.readFileSync(path.join(env.tmp, 'config.json'), 'utf8'));
    assert.equal(cfg.setup['prompt-on-start'], true);
    assert.equal(cfg.bot['app-id'], '');
    assert.equal(cfg.bot.secret, undefined);

    // 重复查看菜单 / 空配置取消
    const mod = loaded.mod;
    let out = mod.__test.handleConsoleCommand(['setup']);
    assert.match(out, /huhobot setup qr/);
    out = mod.__test.handleConsoleCommand(['setup', 'cancel']);
    assert.match(out, /没有进行中的配置/);
    assert.match(out, /已重新显示配置向导/);
});

test('手动配置向导：逐步输入 AppID/AppSecret，不回显密钥，加密保存后自动重载连接', async (t) => {
    const env = createTempCore({ addons: [] });
    stubQr(env); // 若误触发扫码可被发现
    const qq = stubQQ(env);
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    const mod = loaded.mod;
    let rt = loaded.runtime;
    assert.equal(rt.locked, false, rt.error || '');
    assert.equal(rt.hasQq, false);

    // 未进入向导时直接设置字段应被拒绝
    assert.match(mod.__test.handleConsoleCommand(['setup', 'appid', '123456']), /当前未在手动配置向导中/);
    assert.match(mod.__test.handleConsoleCommand(['setup', 'secret', 'Whatever123']), /当前未在等待输入 AppSecret/);

    let out = mod.__test.handleConsoleCommand(['setup', 'manual']);
    assert.match(out, /已进入手动配置向导/);
    assert.match(out, /第 1\/2 步/);
    assert.match(out, /huhobot setup appid <AppID>/);

    // 非法 AppID 保持当前步骤并提示
    out = mod.__test.handleConsoleCommand(['setup', 'appid', 'bad id']);
    assert.match(out, /AppID 格式非法/);
    assert.match(out, /当前未在手动配置向导中|第 1\/2 步/);

    out = mod.__test.handleConsoleCommand(['setup', 'appid', '102888']);
    assert.match(out, /已记录 AppID：102888/);
    assert.match(out, /第 2\/2 步/);
    assert.match(out, /huhobot setup secret <AppSecret>/);

    // 非法密钥不回显原值
    out = mod.__test.handleConsoleCommand(['setup', 'secret', 'bad', 'secret']);
    assert.match(out, /AppSecret 格式非法/);
    assert.equal(out.includes('bad secret'), false);

    // 关闭推送指令面板，避免测试中的假客户端请求真实 QQ 接口
    rt.configService.update('core', { 'features.push-menu': false });
    const secret = 'ManualSecret!VeryPrivate_987';
    const oldRuntime = rt;
    out = mod.__test.handleConsoleCommand(['setup', 'secret', secret]);
    assert.match(out, /配置已保存/);
    assert.match(out, /AppSecret 已加密且不回显/);
    assert.match(out, /正在自动重载并连接 QQ/);
    assert.equal(out.includes(secret), false, '命令返回内容不能包含 AppSecret');
    assert.equal(env.logs.some((l) => l.includes(secret)), false, '日志不能包含 AppSecret');

    await waitFor(() => {
        const cur = mod.__test.getRuntime();
        return cur && cur !== oldRuntime && cur.hasQq === true;
    }, 5000, 30);
    rt = mod.__test.getRuntime();
    assert.equal(rt.locked, false, rt.error || '');
    assert.equal(rt.configService.getConfig('core').getString('bot.app-id', ''), '102888');
    assert.equal(rt.vault.get('core', 'bot.secret'), secret);
    assert.equal(rt.client && rt.client.startedByStub, true, '保存后应自动重载并启动 QQ 客户端');
    const coreFile = fs.readFileSync(path.join(env.tmp, 'config.json'), 'utf8');
    assert.equal(coreFile.includes(secret), false);
    assert.equal(JSON.parse(coreFile).bot.secret, undefined);
    assert.deepEqual(scanRuntimeForSecrets(env.tmp, [secret]), []);
    assert.ok(env.logs.some((l) => l.includes('正在自动重载并连接 QQ')));
});

test('手动配置一行完成：可选机器人名与群列表一并校验、加密保存并自动连接', async (t) => {
    const env = createTempCore({
        addons: [],
        config: {
            bot: { 'app-id': '', 'auto-qr': false },
            features: { 'push-menu': false }
        }
    });
    stubQQ(env);
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    const mod = loaded.mod;
    const oldRuntime = loaded.runtime;
    assert.equal(oldRuntime.hasQq, false);
    assert.ok(env.logs.some((l) => l.includes('未检测到完整的机器人凭据')), '已有默认配置但缺凭据也应提示');

    assert.match(mod.__test.handleConsoleCommand(['setup', 'manual', '2048']), /需要 AppID 和 AppSecret/);
    assert.match(mod.__test.handleConsoleCommand(['setup', 'manual', '2048', 'ValidSecret123', '']), /机器人显示名不能为空/);

    const secret = 'OneShotSecret!xyz789';
    let out = mod.__test.handleConsoleCommand(['setup', 'manual', '2048', secret, 'MyBot', 'groupA,groupB']);
    assert.match(out, /配置已保存/);
    assert.equal(out.includes(secret), false);
    await waitFor(() => {
        const cur = mod.__test.getRuntime();
        return cur && cur !== oldRuntime && cur.hasQq === true;
    }, 5000, 30);
    const rt = mod.__test.getRuntime();
    assert.equal(rt.configService.getConfig('core').getString('bot.app-id', ''), '2048');
    assert.equal(rt.configService.getConfig('core').getString('bot.name', ''), 'MyBot');
    assert.deepEqual(rt.configService.getConfig('core').getList('bot.groups'), ['groupA', 'groupB']);
    assert.equal(rt.vault.get('core', 'bot.secret'), secret);
    assert.equal(rt.client.startedByStub, true);
    assert.equal(env.logs.some((l) => l.includes(secret)), false);
});

test('已有 AppID 但缺 Secret：手动向导直接询问 AppSecret；可在向导中更换 AppID', (t) => {
    const env = createTempCore({
        addons: [],
        config: { bot: { 'app-id': 'ExistingAppId_77' }, features: { 'push-menu': false } }
    });
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    const rt = loaded.runtime;
    assert.equal(rt.hasQq, false);
    assert.ok(env.logs.some((l) => l.includes('未检测到完整的机器人凭据')));
    const out = loaded.mod.__test.handleConsoleCommand(['setup', 'manual']);
    assert.match(out, /已检测到现有 AppID：ExistingAppId_77/);
    assert.match(out, /第 2\/2 步/);
    const changed = loaded.mod.__test.handleConsoleCommand(['setup', 'appid', 'BrandNewId_88']);
    assert.match(changed, /已记录 AppID：BrandNewId_88/);
    assert.match(changed, /第 2\/2 步/);
});

test('选择 [1] 扫码登录：setup qr 走现有二维码绑定流程', async (t) => {
    const env = createTempCore({ addons: [] });
    const qr = stubQr(env);
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    const out = loaded.mod.__test.handleConsoleCommand(['setup', 'qr']);
    assert.match(out, /扫码登录已启动/);
    assert.equal(qr.calls.length, 1);
    assert.equal(qr.calls[0].source, 'HuHoBotPenguin');
    await waitFor(() => env.logs.some((l) => l.includes('扫码链接：')), 3000, 20);
    assert.ok(env.logs.some((l) => l.includes('请用手机 QQ 扫描')));
    // 向导选择后仍可取消会话
    assert.match(loaded.mod.__test.handleConsoleCommand(['setup', 'cancel']), /已取消|没有进行中的配置/);
});

test('setup.prompt-on-start=false 时首次启动不显示菜单，仍可手动执行 huhobot setup', (t) => {
    const env = createTempCore({
        addons: [],
        config: { bot: { 'app-id': '', 'auto-qr': false }, setup: { 'prompt-on-start': false } }
    });
    const loaded = loadTempCore(env);
    t.after(() => cleanupCore(env, loaded));
    assert.equal(loaded.runtime.hasQq, false);
    const joined = env.logs.join('\n');
    assert.equal(joined.includes('================ HuHoBotPenguin 配置向导'), false);
    assert.match(joined, /配置向导提示已关闭/);
    const out = loaded.mod.__test.handleConsoleCommand(['setup']);
    assert.match(out, /请按上方提示输入 huhobot setup qr/);
    assert.ok(env.logs.some((l) => l.includes('================ HuHoBotPenguin 配置向导')));
});
