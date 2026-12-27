# v2.0 升级与迁移

v2.0 是一次架构与存储格式升级：核心只剩 `HuHoBotPenguin-LLSE`，原标准版能力全部在内；原 Llama 版的 AI 与 WebUI 分别拆为官方附属插件 `huhobot-ai`、`huhobot-webui`。

> **不能直接降级到不认识加密格式的旧版。** v2 第一次启动会把旧明文凭据/密码/状态迁移为加密/哈希格式。升级前请备份，但妥善保护备份（旧备份仍有明文），升级后建议轮换曾明文保存的 QQ AppSecret、AI API Key、WebUI 密码。

## 1. 升级前

1. 停止服务器（或至少停止插件）。
2. 备份旧插件目录（标准版 `plugins/HuHoBotPenguin-LLSE/`，或 Llama `plugins/HuHoBotPenguin-LLSE-Llama/`）。备份中可能含明文 Secret/API Key/密码，请妥善保管并在确认升级成功后安全删除。
3. 决定主密钥来源。生产环境建议显式设置 `HUHOBOT_MASTER_KEY`（base64 32 字节）或 `HUHOBOT_MASTER_KEY_FILE` 到 service 账号可读的位置；不设置时首次启动自动生成到用户目录（Windows `%LOCALAPPDATA%\HuHoBotPenguin\master.key`，Linux `~/.config/huhobot/master.key` 或 `$XDG_CONFIG_HOME/huhobot/master.key`）。**请单独备份该密钥**。

生成主密钥示例：`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`，或 Linux `openssl rand -base64 32`。

## 2. 升级步骤

1. 从旧插件目录取出运行时数据（如存在）：`config.json`、`command-state.json`、`ai-context.json`，以及旧 `addons/` 中第三方插件目录。旧版代码（`main.js`、`lib/`、`llama/`、`standard/` 等）不要拷贝。
2. 删除/移走旧的插件目录后，把当前 v2 核心包 `HuHoBotPenguin-LLSE-2.0.1.zip`（或新版本）解压到服务器的 `plugins/` 目录。核心 zip 已自带与 `manifest.json` 中插件名一致的顶层目录 `HuHoBotPenguin-LLSE/`，会直接得到 `plugins/HuHoBotPenguin-LLSE/`，无需手动改名。v2.0.1 起也可通过 `lip install github.com/HuHoBot/PenguinBDSClient` 安装/更新。
3. 将第 1 步的旧运行时数据放到该目录根部（`config.json` 同级）。
4. 按需安装官方插件：两个附属插件包仍保持各自的顶层目录 `huhobot-ai/`、`huhobot-webui/`，直接解压到 `plugins/HuHoBotPenguin-LLSE/addons/` 即可得到 `plugins/HuHoBotPenguin-LLSE/addons/huhobot-ai/`、`plugins/HuHoBotPenguin-LLSE/addons/huhobot-webui/`。只想用核心就不解压任何插件。
5. 如需保留第三方插件，把旧目录复制回新插件的 `addons/`。旧 `addon.json`（无 `apiVersion`）和旧入口 `module.exports = function(addon)` 保持兼容；`examples/demo-addon` 不再随发行包自动安装。
6. 启动服务器。首次加载会依次生成主密钥（如未配置）、迁移数据、初始化核心/插件。

## 3. 自动迁移的内容

| 旧位置（v1.8 Llama/标准） | v2 位置 |
|---|---|
| `config.json` → `bot.secret`、`audit.api-key` | 加密库 `data/secrets.v1.json`（命名空间 `core`）；从 JSON 删除 |
| `config.json` → `ai.*`（含明文 `ai.api-key`） | `data/addons/huhobot-ai/config.json`（不含密钥）；`ai.api-key` 进加密库命名空间 `huhobot-ai` |
| `config.json` → `webui.*`（含明文 `webui.password`） | `data/addons/huhobot-webui/config.json`（不含密码）；`webui.password` 转 scrypt 哈希并加密存储 |
| 根目录 `ai-context.json` | 加密为 `data/addons/huhobot-ai/contexts.enc.json`，删除旧明文文件 |
| 根目录 `command-state.json` | 加密为 `data/command-state.enc.json`，保留管理员/认证/全量转发/绑定/指令面板状态 |

- 即使没有安装 AI/WebUI 插件，也会把对应凭据/密码/设置从核心配置迁出到命名空间数据中，不会在 `config.json` 残留明文；以后安装插件会自动读取。
- 迁移顺序固定为“写加密/哈希产物并回读验证 → 重写配置 → 最后删除旧明文状态”。任一步失败会抛错并保留旧文件，修复后可重试；每一步幂等，不会覆盖迁移后用户的新修改。
- 未知/未来字段保留在核心配置。
- 主密钥错误/丢失时核心进入锁定模式（日志 `启动失败/安全存储已锁定`），不会覆盖密文也不会明文回退。恢复正确密钥即可；确实无法恢复时需人工移走加密凭据/状态后重新扫码/填写凭据（加密数据无法破解恢复）。

## 4. 升级后的行为变化

- **单核心**：不再有 `HuHoBotPenguin-LLSE-Llama` 入口。若保留旧 Llama 文件与新核心同时加载，会形成两个插件；请删除旧插件目录/旧 Llama 代码，只保留一个核心目录。
- **首次配置向导**：未配置完整 `bot.app-id` / `bot.secret` 时，不再因旧 `bot.auto-qr=true` 自动拉起扫码，而是在控制台输出配置向导，由用户输入 `huhobot setup qr` 选择二维码登录，或 `huhobot setup manual` 进入 AppID/AppSecret 手动向导；也支持 `huhobot setup manual <AppID> <AppSecret> [机器人名] [群OpenID,...]` 一行完成。校验通过后由 ConfigService 加密保存凭据并自动完整重载连接。旧 `bot.auto-qr` 已废弃并被忽略；新增 `setup.prompt-on-start`（默认 true），设为 false 可在未配置时静默启动，之后仍可手动执行 `huhobot setup`。已配置凭据的升级用户不受影响。
- **AI**：`ai.enabled` 等旧值保留。所有会执行控制台命令的工具（含 `permission: 0` 的 Skill）现在都要求发送者在 `ai.admin-openids` 且默认由本人回复 `确认 <确认码>`；`ai.admin-openids` 旧的错误行为（WebUI 测试冒充第一位管理员）已移除。新增 `ai.tools.member-read`（默认 true）、`ai.tools.confirm-write`（默认 true）可在 AI 配置中调整。**任何普通群成员可触发的 `permission: 0` Skill 现在必须管理员确认，会改变旧用法，这是有意的安全收紧。**
- **WebUI**：旧的 `webui.enabled`/端口/用户名保留；已有密码转为哈希，原密码仍可登录。原来“密码留空 = 免登录”的部署会进入首次设置模式（仅回环，需控制台一次性令牌）；如原配置监听 `0.0.0.0` 却无 HTTPS，现在会拒绝启动明文远程服务，请改回回环并通过 TLS 反向代理，或配置 `webui.tls.cert/key`。
- WebUI 保存自身凭据（密码/用户名）后旧会话失效并要求重新登录；保存 AI 配置只重载 AI，不注销 WebUI；保存核心配置会重启核心（会话内存存储在同一进程内保留）。
- 插件中心：新安装默认 `addon-center.enabled=false`；旧配置中已有的值保留。远程安装继续需要管理员显式确认，且下载/解压链路已加固。
- `config-version`：核心升到 9；插件配置各自有独立 version。迁移后无需再保留旧 `config.json` 中的 `ai`/`webui` 节。
- 二维码不再自动写 `qr-login.svg`；如旧目录有该文件可手动删除。

## 5. 升级后检查清单

- 控制台 `huhobot info`：v2.0.1（或更新版本）、QQ 已连接；`huhobot addons`：仅显示实际安装的官方/第三方插件。
- 配置目录不应再有明文：`config.json` 的 `bot` 中无 `secret`、`audit` 中无 `api-key`、根目录无 `ai-context.json`/`command-state.json`；`data/secrets.v1.json` 值均为 `v1.` 密文长串。
- 如曾把主密钥自动生成在用户目录：将 `%LOCALAPPDATA%\HuHoBotPenguin\master.key` 或 `~/.config/huhobot/master.key` 备份到安全位置。
- 验证群指令/转发/绑定状态；仅 AI 管理员测试写命令需二次确认；WebUI 登录、保存配置、改密可控。
- 建议轮换凭据：在 WebUI/配置文件重新保存新的 QQ Secret、AI Key、WebUI 密码；需要定期轮换主密钥时使用 `tools/secrets-cli.js rotate` 并切换环境。
