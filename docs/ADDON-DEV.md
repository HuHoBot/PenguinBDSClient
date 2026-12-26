# 附属插件开发（宿主 API v2）

附属插件是放在 `<插件根>/addons/` 下的目录（含 `index.js`）或单个 `.js`。核心启动时自动加载；`huhobot reload` 或卸载会调用 `onUnload` 并撤销该插件注册的监听、命令、服务、控制台子命令与配置 schema。**插件与核心同进程、拥有完整 Node 权限；宿主门禁不是沙箱。**

官方实现可直接参考 `addons/huhobot-ai` 与 `addons/huhobot-webui`。

## 1. 清单 `addon.json`

旧格式仅 `{ name, version, description, author }` 继续可用（legacy）。v2 API 插件：

```json
{
  "id": "my-addon",
  "name": "My Addon",
  "version": "1.0.0",
  "apiVersion": 1,
  "hostVersion": ">=2.0.0 <3.0.0",
  "permissions": ["config", "server"],
  "description": "示例",
  "author": "Author"
}
```

- `id`：稳定的数据目录/服务命名空间（字母数字 `_.-`，不能含 `..`）；官方插件与安装目录同名。
- `apiVersion`：当前宿主支持 1；大于 1 或 `hostVersion` 不满足时拒绝加载。不写 `apiVersion` 按 legacy 加载，无法使用新 `host`/`configure`（调用会抛错）。
- `permissions`：`admin` 才会在 `addon.host` 上获得 `admin` 与 `console`；`config`、`server` 为声明性标签，便于审计。不是权限隔离。
- 更新/卸载只会操作 `addons/<目录>`；插件运行数据应放 `addon.dataDir`（即 `<插件根>/data/addons/<id>/`），默认不会被卸载删除。

## 2. 入口与生命周期

```js
module.exports = function myAddon(addon) {
  const config = addon.configure({
    title: 'My Addon',
    version: 1,
    defaults: { 'my.enabled': false, 'my.token': '', 'my.target': '' },
    fields: [
      { key: 'my.enabled', type: 'bool', label: '启用', group: 'my' },
      { key: 'my.token', type: 'secret', label: 'Token', group: 'my' },
      { key: 'my.target', type: 'string', label: '目标', group: 'my' }
    ]
  });
  addon.logger.info('loaded');
  // addon.id / addon.name / addon.dataDir / addon.host / addon.config
  addon.onUnload(() => { /* 停止定时器、HTTP、flush 状态 */ });
};
```

也可 `exports.onLoad = function(addon){}`。入口抛异常会撤销该插件已注册的资源并记录日志。

### 配置 schema

`addon.configure(spec)` 向核心 ConfigService 注册命名空间 `spec.id`（强制等于 `addon.id`），返回仅作用域内的 `Config` 门面；`addon.config` 后续可取同一对象。配置存 `data/addons/<id>/config.json`，版本 `config-version` 自动管理。

- 字段类型：`bool`、`number`（默认整数时校验整数，可配 `min/max`）、`step`（浮点，可配 `min/max`）、`string/textarea/url`（`maxLength/pattern`；url 仅 http/https 且不能内嵌凭据）、`select`（`options`）、`csv`（raw 存字符串数组）、`json`（默认数组/对象）、`secret`、`password`。
- `label/group/description/hidden/options/min/max/maxLength/pattern` 供 WebUI 渲染与校验；未在 `defaults` 声明的字段会在注册时拒绝。
- `Config` 读取：`getString/getInt/getBool/getList/getSection/getSecret`。`getSecret(key, fallback)` 只用于 `secret` 类型，从核心加密库解密；`password` 类型不提供读取接口。
- `secret`：只进 `data/secrets.v1.json`（AES-256-GCM，AAD 绑定插件+字段）；`config.json` 无该键。`password`：自动 scrypt 哈希并加密保存。WebUI/管理 API 永不回显二者；更新时空字符串/`********` 表示不修改，`null` 清除，新密码至少 8 位。插件自身若要校验密码，使用 `host.admin.verifyPassword`（仅 admin 插件）或在宿主提供的安全 API 范围内处理；官方 AI/WebUI 通过此机制。
- `ConfigService.update(id, patch)` 是唯一写入口：事件循环内同步原子写，配置/扫码/WebUI 不会互相覆盖旧值。热重载由核心调度，新实例重新 `register` 读取最新值；运行中的插件若需即时感知配置变化，应在 `onUnload` 正确停止并等待重载（官方 AI/WebUI 即此模型）。

## 3. `addon.host` 能力（apiVersion 1）

| 能力 | 说明 |
|---|---|
| `host.version` | 核心版本号，如 `2.0.0` |
| `host.dataDir` | 本插件数据目录（不存在时写入时自建） |
| `host.config.register(spec)` / `readOwn()` | 注册/脱敏读取自身命名空间；`addon.configure` 已封装 |
| `host.storage.sealedJson(relName, aad)` | 返回 `{read(),write(obj),exists()}`；文件位于 `dataDir/relName`，AES-256-GCM 整文件读写、回读校验；`relName` 只能是文件名，不含路径分隔符/`..`。`aad` 应稳定（重命名/改 AAD 会无法解密） |
| `host.security` | `randomToken(bytes)`、`safeEqual(a,b)`、`hashPassword(p)`、`verifyPassword(p, storedHash)`、`redact(text, secrets)` |
| `host.server.runCommand(command, actor)` | 执行 BDS 控制台命令 `{success,output,error?}`；`actor={source,userId?,groupId?,username?}`，写审计日志。命令 ≤2000 字符、不能含换行/NUL。**调用方负责权限判断** |
| `host.server.queryOnline()` | 只读 `{success, players[], parseable, raw}` |
| `host.server.queryWhitelist()` | 只读 `{success, players[], parseable, raw}` |
| `host.admin`（仅 `permissions` 含 `admin`） | `getOverview()`、`listConfigSchemas()`、`getConfig(id)`（脱敏）、`updateConfig(id,patch)`、`verifyPassword(id,field,candidate)`、`hasPassword`、`reload(scope)`、`listAddons()`、`getVersion()`、`admin.center.{state(),list(search),install(id,force),uninstall(name)}`、`admin.qr.{start(),status(),cancel()}` |
| `host.console.registerSubcommand(ownerId, name, handler)` | 仅 admin 插件；handler(args: string[]) 返回字符串，核心以 `huhobot <name> ...` 分发并打印 |

`host.admin.updateConfig` 不会自动重载；调用方安排 `reload(id)`（`'core'`/`'all'` 完整重载，其他为插件 id）。WebUI 保存配置先回响应，再定时触发以允许 HTTP 完成及自身安全重载。

## 4. 事件、命令与服务

### 未命中消息兜底 `addon.onUnmatchedMessage(fn, {priority})`

- 仅当核心内置命令、运行时命令、正则命令与全量转发均未处理后调用；`priority` 越小越先，默认 100，同优先级按注册顺序。
- 签名 `fn(bot, message, event)`；同步返回 truthy 即认领，后续处理器不再调用；抛异常被隔离。
- 异步回复：保存 `event`，完成后先检查 `event.isActive()`；重载/卸载后旧事件永久失效，`replyText/replyMarkdown/replyKeyboard` 返回 false，不会把旧结果发到新实例。
- `event`：`isActive()`、`replyText(text)`、`replyMarkdown(md)`、`replyKeyboard(text, keyboard)`、`setCancelled()/isCancelled()`（用于 onRecvMsg/onBotCommand/正则等可取消事件）。返回 id，可用 `addon.offUnmatchedMessage(id)`；卸载自动注销。

### 其他上下文方法

保留原有全部：`onRecvMsg/offRecvMsg`、`onBotCommand/offBotCommand`、`onRegex...`（`registerRegexCommand/unregisterRegexCommand`）、`onReady`、`onPrivateMsg`、`onJoinRequest`、`onMemberJoin/Leave`、`onBotJoinGroup/LeaveGroup`、`onGroupNotifySwitch`、`onInteraction`、`registerBotCommand`（4/5 参）、`unregisterBotCommand`、发送/撤回/键盘/禁言/入群审批等透传、`getAuthenticatedQq/getBindingName/isAdmin/getBotInfo/getVersion/getGroups`、`onUnload`。全部写入 `_ids` 自动撤销。

### 服务注册

```js
addon.provide('api', { hello: () => 'world' });          // 键为 my-addon.api
const other = addon.getService('huhobot-ai', 'ai');       // 不存在返回 null
if (other) { const status = other.getStatus(); }
```

服务随提供方卸载自动移除；消费方应每次请求时检查可用性，不要缓存为永久依赖。AI 提供 `huhobot-ai.ai`：`{isEnabled,getStatus,getTools,getSkills,testChat(messages, actor, {allowTools})}`。

## 5. 安全要求与打包

- 不记录/不返回密钥、密码、Authorization、Cookie；敏感状态用 `host.storage.sealedJson`。不要自建弱加密或把密钥写进插件目录。
- 外部输入（群消息、远端元数据、模型输出）视为不可信：写操作要权限校验 + 显式确认或等效保护；HTML 用 `textContent`/DOM API，禁止把远端文本拼进 `innerHTML`；网络请求设超时与大小上限；不要 eval/vm 执行远端脚本。
- `huhobot install`/WebUI 插件中心按 zip 安装：顶层应含 `<id>/addon.json` 与 `<id>/index.js`；禁止符号链接/穿越/重复条目/加密项；建议使用官方 `build.py` 的显式白名单方式，绝不打入运行时配置、`data/`、密钥或测试文件。
- 旧的 `ll.imports("HuHoBotPenguin", ...)` 外部调用仍然有效；v2 新增 `onUnmatchedMessage/offUnmatchedMessage` 导出，其余旧导出保持。`lib/commands.js` 不再有单槽 `registerFallbackHandler`（不再是公开 API）。
