# HuHoBotPenguin v2 — 单核心 LLSE 插件 + 可选官方插件

把 **QQ 开放平台官方机器人** 接入 **Minecraft 基岩版 BDS 服务器** 的 LeviLamina（LLSE Node.js）插件，由 [HuHoBot/PenguinClient](https://github.com/HuHoBot/PenguinClient) Java 版移植。

v2 起仓库只构建**一个核心插件** `HuHoBotPenguin-LLSE`。原来的两套入口（标准版 / Llama AI 版）已合并：群聊天转发、群指令、白名单/认证、MOTD、TPS、扫码绑定、附属插件 API 全部留在核心；**AI 助理**和 **WebUI 管理面板**变成两个独立、可选、可单独安装/卸载的官方附属插件。

> 旧版升级请先阅读 [v2.0 升级与迁移说明](docs/UPGRADE-2.0.md)；安全边界与密钥管理见 [安全说明](docs/SECURITY.md)；插件开发见 [附属插件开发](docs/ADDON-DEV.md)。

## 目录结构

```text
main.js / config.js / manifest.json   ← 唯一核心入口与核心配置 schema
lip.toml                              ← lip 包清单（format 4，安装到 mods/HuHoBotPenguin-LLSE/）
lib/                                  ← 核心运行时（含 secure-store / config-service / addon-host / core-host）
addons/huhobot-ai/                    ← 官方 AI 插件源码
addons/huhobot-webui/                 ← 官方 WebUI 插件源码（assets/ 为外置前端）
examples/demo-addon/                  ← 示例附属插件（不打进发行包）
Markdown/online.md                    ← 可编辑的查在线 Markdown 模板
tools/secrets-cli.js                  ← 凭据库状态 / 主密钥轮换工具
tests/                                ← 零依赖 node:test 自动化测试
build.py                              ← 显式白名单分包脚本
CHANGELOG.md                          ← Keep a Changelog 格式更新日志
.github/workflows/release.yml         ← Release 自动校验/测试/构建/上传资产
scripts/release_notes.py              ← 从 CHANGELOG 提取 Release 说明
docs/                                 ← 升级、安全、插件开发文档
```

核心仍是纯 CommonJS、仅使用 Node 内置模块，不需要 `npm install`。二维码编码库仍内嵌在 `lib/vendor`（`dijkstrajs` 在其依赖目录），不会联网安装依赖。

## 发布物

| 包 | 内容 | 安装位置 |
|---|---|---|
| `dist/HuHoBotPenguin-LLSE-2.0.1.zip` | 仅核心（v2.0.1） | 解压到 `plugins/` → `plugins/HuHoBotPenguin-LLSE/` |
| `dist/addons/HuHoBotAI-2.0.0.zip` | AI 插件 `huhobot-ai` | 解压到 `plugins/HuHoBotPenguin-LLSE/addons/` → `plugins/HuHoBotPenguin-LLSE/addons/huhobot-ai/` |
| `dist/addons/HuHoBotWebUI-2.0.0.zip` | WebUI 插件 `huhobot-webui` | 解压到 `plugins/HuHoBotPenguin-LLSE/addons/` → `plugins/HuHoBotPenguin-LLSE/addons/huhobot-webui/` |

核心 zip 的顶层目录由 `manifest.json` 的 `name` 决定，为 `HuHoBotPenguin-LLSE/`（包内为 `HuHoBotPenguin-LLSE/main.js`、`HuHoBotPenguin-LLSE/lib/…`），直接解压到 `plugins/` 即得到 `plugins/HuHoBotPenguin-LLSE/`，插件加载器按同名目录识别，不需要手改目录名。两个附属插件 zip 保持各自原有的顶层目录 `huhobot-ai/`、`huhobot-webui/`，直接解压到 `plugins/HuHoBotPenguin-LLSE/addons/` 即可得到 `addons/huhobot-ai/`、`addons/huhobot-webui/`。AI 与 WebUI 互不依赖，只装其中一个也可以。

```bash
python build.py            # 构建全部
python build.py core       # 仅核心
python build.py ai         # 仅 AI 插件
python build.py webui      # 仅 WebUI 插件
python build.py all --check-tag v2.0.1   # 发布前校验版本/lip.toml/CHANGELOG/tag 一致性
```

## 通过 lip 安装（推荐）

已安装 [lip](https://levimc.org/zh-Hans/lip/)（0.42+）且工作区已有游戏与 LeviLamina 时，一条命令安装核心：

```bash
lip install github.com/HuHoBot/PenguinBDSClient
```

- `lip.toml` 使用 format 4，包 ID `github.com/HuHoBot/PenguinBDSClient`，依赖 `github.com/LiteLDev/LegacyScriptEngine#nodejs`（`>=0.23.0 <1.0.0`，会自动解析 Node.js 引擎与其 LeviLamina 依赖）。新服务器请先初始化游戏/LeviLamina（如 `lip install LeviLamina --accept-eula` 或 `lip setup`）。
- lip 将核心安装到 `mods/HuHoBotPenguin-LLSE/`（现代 LSE 的 `plugins/HuHoBotPenguin-LLSE/` 是指向它的目录联接）。运行时生成的 `config.json`、`data/`、`addons/` 与可编辑的 `Markdown/online.md` 已列入 `preserve`：升级不覆盖、卸载不删除。
- 更新/卸载：

  ```bash
  lip update github.com/HuHoBot/PenguinBDSClient
  lip uninstall github.com/HuHoBot/PenguinBDSClient
  ```

- 当前 lip 包只分发核心；官方 AI/WebUI 插件仍从 GitHub Release 下载对应 zip，解压到 `addons/`（或启用插件中心后在控制台/WebUI 安装）。
- 模组图标使用 HuHoBot GitHub 组织头像：`https://avatars.githubusercontent.com/u/197658304?v=4`。发布 tag 后满足 levimc.org 资源目录自动收录条件。

## 安装核心

1. 在服务器上安装 LSE Node 后端：`lip install github.com/LiteLDev/LegacyScriptEngine#nodejs`（必须指定 `#nodejs` 变体；使用上面的 lip 包安装方式时已自动处理），确认存在 `mods/legacy-script-engine-nodejs/`（或经 `plugins/` 联接访问）。
2. 解压核心包到 `plugins/`（zip 内已带 `HuHoBotPenguin-LLSE/` 顶层目录，解压后为 `plugins/HuHoBotPenguin-LLSE/`）。
3. 启动一次服务器：首次运行会自动生成 `config.json` 与用户级主密钥（见下）。未检测到完整机器人凭据（`bot.app-id` / `bot.secret`）时，控制台会输出**首次配置向导**，不再自动发起扫码，等待你选择：

   ```text
   ================ HuHoBotPenguin 配置向导 ================
   请选择配置方式（在控制台输入对应命令并回车）：
     [1] 二维码登录（推荐）：huhobot setup qr
     [2] 手动配置 AppID/AppSecret：huhobot setup manual
   手动配置也可一行完成：
         huhobot setup manual <AppID> <AppSecret> [机器人名] [群OpenID,群OpenID]
   ==========================================================
   ```

   - **二维码登录**：输入 `huhobot setup qr`（或 `huhobot qr`）。控制台打印二维码字符画/链接，过期自动刷新；手机 QQ 扫码确认后 `AppID` 自动写入配置、`AppSecret` 只写入加密凭据库，并自动重载连接。取消：`huhobot setup cancel` 或 `huhobot qrcancel`。
   - **手动向导**：输入 `huhobot setup manual`，按提示先输入 `huhobot setup appid <AppID>`，再输入 `huhobot setup secret <AppSecret>`。密钥不会回显；两项齐全后自动加密保存并重载连接 QQ。若已存在 AppID 只缺 Secret，会直接跳到 Secret 步骤；向导中输入 `huhobot setup appid <新AppID>` 可更换 AppID，`huhobot setup cancel` 取消。
   - **手动一行**：`huhobot setup manual <AppID> <AppSecret> [机器人名] [群OpenID,群OpenID]`，例如 `huhobot setup manual 102888 xxxxxxxx MyBot 群ID1,群ID2`。可选的机器人名/群列表省略时保持原值，完成后同样自动加密保存并连接。
   - 也可安装 WebUI 插件后在网页里扫码/填写；或手动编辑 `config.json` 的 `bot.app-id`（`bot.secret` 推荐用扫码/向导/WebUI 写入，手工写入明文后下次启动会被迁移进加密凭据库并从 JSON 中删除）。
   - 如果希望未配置时静默启动，可设置 `setup.prompt-on-start: false`；之后仍可随时在控制台输入 `huhobot setup` 打开向导。旧字段 `bot.auto-qr` 已废弃，不再自动拉起扫码。

4. 配置完成后新实例自动重载，控制台应看到 `QQ 机器人已连接` / `huhobot info` 可用。

控制台命令（核心）：

```text
huhobot reload      完整重载核心与插件
huhobot info        版本、运行模式、QQ 连接状态
huhobot addons      已加载附属插件
huhobot center [搜索词]
huhobot install <插件ID> [force]
huhobot uninstall <插件名>
huhobot setup [qr | manual [AppID AppSecret [机器人名] [群OpenID,...]] | cancel]
huhobot setup               重新查看/继续当前配置向导（也接受 setup 1 / setup 2）
huhobot qr | qrcancel
```

`huhobot webui reset-password` 由 WebUI 插件注册；安装后可用。

## 核心功能

- 群内 @机器人：内置/运行时/正则命令分发；游戏内 `#消息` 转发到配置的群；群普通消息可按群“全量转发”进游戏。
- 群指令：查信息、查在线、在线服务器、MOTD、发信息/发消息、管理员/白名单/认证/绑定管理、自定义命令、已加载插件等（`config.js` 的 `COMMAND_NAMES`）。
- 查在线/白名单/MOTD 的 Markdown 卡片，异常自动回退纯文本；实时 TPS；进服/退服通知（`onTick` 不可用时静默降级）。
- 敏感词：正则 + 内置词库 + `sensitive-words/*.txt` + 可选 OpenAI 兼容二审（`audit.api-key` 加密保存）。
- QQ 扫码绑定（二维码仅内存渲染/终端字符画，默认不写 SVG 文件）。
- 首次启动配置向导：无配置时输出二维码登录/手动配置选项；手动录入的 AppID/AppSecret 经核心配置服务校验并加密保存，完成后自动重载连接。
- 附属插件系统：兼容旧 `addons/<name>/index.js`、`addon.json` 与 `ll.imports("HuHoBotPenguin", ...)` API；新增 v2 宿主服务供官方/第三方插件使用。
- 插件中心：默认**关闭**（远程下载的是会以完整 Node 权限运行的代码，请只在信任来源时启用 `addon-center.enabled`）。

## 可选官方插件

### 🤖 HuHoBot AI（`addons/huhobot-ai`）

- OpenAI 兼容 `/chat/completions`，支持多轮上下文与 function calling；仅用 Node `http/https`。
- 只读工具：`query_online`、`query_whitelist`（`ai.tools.member-read` 控制普通群成员是否可用）。
- 写操作：`execute_command` 与所有自定义 Skill 都会执行控制台命令，**仅 `ai.admin-openids` 中的管理员可发起，且默认必须由同一群、同一管理员本人在 60 秒内回复 `确认 <确认码>` 才执行一次**（`ai.tools.confirm-write` 默认开）。
- WebUI 的 AI 调试页只能测试对话，默认不带工具；即使勾选“允许只读工具”也只暴露只读 schema，永远不在调试页执行写操作，更不会冒充 QQ 管理员 OpenID。
- 群聊上下文按群串行处理、有界并限流；上下文整文件加密保存到 `data/addons/huhobot-ai/contexts.enc.json`。
- 配置位于 `data/addons/huhobot-ai/config.json`（`ai.enabled` 默认 false）；`ai.api-key` 只存在加密凭据库。

### 🖥️ HuHoBot WebUI（`addons/huhobot-webui`）

- `webui.enabled` 默认 false；默认只监听 `127.0.0.1:8088`。
- **不再支持无密码免登录**：未设置密码时只在回环地址进入首次设置模式，30 分钟有效的一次性令牌打印在控制台；设置后只保存 scrypt 哈希。
- 非回环地址必须配置 `webui.tls.cert` / `webui.tls.key` 启用 HTTPS，否则拒绝启动明文远程服务。部署在反向代理后可保持回环监听，并显式配置 `webui.trust-proxy` 与 `webui.public-hosts`。
- 会话：随机令牌只存内存/仅 HttpOnly Cookie，`SameSite=Strict`，HTTPS 时加 `Secure`，30 分钟空闲 / 可配最长小时数；注销会服务端撤销；修改密码使全部旧会话失效。
- 所有写请求校验同源 `Origin/Referer` 与每会话 CSRF 头；Host 白名单防 DNS rebinding；登录限流只信 socket 地址（除非显式信任回环代理），失败会短暂锁定。
- 安全响应头：严格 CSP（静态 JS/CSS 外置，无内联脚本）、`X-Frame-Options: DENY`、`nosniff`、`no-referrer`、接口 `no-store`；动态数据全部用 `textContent`/DOM API 输出。
- 配置 API 是 schema 驱动的**脱敏读取 + 局部校验更新**：密钥/密码永不回显，空值/掩码表示不修改，未知键/错误类型/原型污染被拒；保存后只重载对应插件或核心。
- 可选 AI 页：仅当 AI 插件提供服务时出现，WebUI 与 AI 插件互不引用内部实现。
- 重置密码：在服务器控制台执行 `huhobot webui reset-password`，用打印的一次性令牌打开 WebUI 设置新密码。

完整配置项见各插件 `config-schema.js`，或在 WebUI“配置”页查看标签与说明。

## 密钥与敏感数据

| 数据 | 存储方式 |
|---|---|
| `bot.secret`、`audit.api-key`、`ai.api-key` 等可逆凭据 | AES-256-GCM，HKDF-SHA256 派生子密钥，每条随机 96 位 nonce，AAD 绑定命名空间+字段；密文在 `data/secrets.v1.json`；`config.json` 中不再保存这些字段 |
| WebUI 密码 | Node `crypto.scrypt`（N=32768,r=8,p=1，随机盐），哈希再经凭据库加密；校验 `timingSafeEqual` |
| `command-state.json`（管理员/认证 OpenID、白名单绑定、指令面板） | 整文件加密为 `data/command-state.enc.json` |
| `ai-context.json` 群聊上下文 | 迁移后加密为 `data/addons/huhobot-ai/contexts.enc.json` |
| QQ access_token、WebUI 会话令牌、扫码凭据 | 仅内存 |
| 搬运中的密钥 | 主密钥只在插件目录之外，默认用户级密钥文件，环境变量可覆盖 |

主密钥 32 字节，按以下优先级获取：

1. 环境变量 `HUHOBOT_MASTER_KEY`（base64 编码的 32 字节）；
2. 环境变量 `HUHOBOT_MASTER_KEY_FILE` 指向的密钥文件；
3. 首次自动生成：Windows `%LOCALAPPDATA%\HuHoBotPenguin\master.key`；Linux `$XDG_CONFIG_HOME/huhobot/master.key` 或 `~/.config/huhobot/master.key`（目录 0700 / 文件 0600，Windows 依赖用户目录 ACL）。

**请单独备份主密钥**（不要与插件目录备份放在一起）。主密钥丢失或错误时核心会进入锁定状态并拒绝启动相关功能，不会覆盖密文，也不会回退写明文；此时只能恢复正确密钥，或重新扫码/重填凭据并重建加密状态。

```bash
# 查看凭据库指纹与条目数（不输出任何明文）
HUHOBOT_MASTER_KEY_FILE=/path/master.key node tools/secrets-cli.js status --base plugins/HuHoBotPenguin-LLSE
# 生成新密钥并原子重加密全部凭据；随后把运行环境切到新密钥
HUHOBOT_MASTER_KEY_FILE=/path/old.key node tools/secrets-cli.js rotate \
  --base plugins/HuHoBotPenguin-LLSE --new-key-file /path/new.key
```

安全边界与限制见 [SECURITY.md](docs/SECURITY.md)。简而言之：加密保护配置副本/备份/日志/发行包泄漏与非进程所有者读取；不能抵御已经控制 BDS 进程或主机的攻击者。附属插件在同进程运行，**不是沙箱**，只安装可信插件。

## 开发与测试

环境：Node.js ≥ 18（构建测试使用 Node 22/24；插件运行遵循 LSE Node 后端），Python ≥ 3.11（构建脚本使用标准库 `tomllib`）。

```bash
npm test            # = node --test tests/*.test.js，零第三方测试依赖
python build.py
```

### 发布新版本（维护者）

1. 同步修改 `manifest.json`、`package.json`、`lip.toml` 的 `version`，并在 `CHANGELOG.md` 顶部新增 `## [x.y.z] - YYYY-MM-DD` 章节（官方 AI/WebUI 插件版本按需独立修改）。
2. 本地执行 `python build.py all --check-tag vX.Y.Z` 与 `npm test`；`build.py` 会拒绝版本/ID/资源 URL/日志/tag 不一致。
3. 提交并推送，然后以该提交创建 tag `vX.Y.Z` 并在 GitHub 发布 Release（或先推送 tag 再在 Releases 选择该 tag 创建并 Publish）。发布后 `.github/workflows/release.yml` 会自动在 Ubuntu + Node 22 上校验、测试、构建并上传三份 zip，同时用 `CHANGELOG.md` 对应章节更新 Release 说明；也可在 Actions 中 `workflow_dispatch` 输入已存在的 tag 手动重跑。
4. lip 只认带正确 `lip.toml` 且 `version` 与 tag 一致的 `vX.Y.Z`；上传的核心资产名必须是 `HuHoBotPenguin-LLSE-X.Y.Z.zip`。仅打标签/推送代码不会自动创建 GitHub Release，需手动 Publish 或由维护者触发。

> 当前发布说明：`v2.0.0` 的 tag/Release 已发布但该提交不含 `lip.toml`，lip 会忽略它；请使用补发的 `v2.0.1`（核心功能同 2.0.0，官方 AI/WebUI 仍为 2.0.0）。`v2.0.1` 的 tag 必须打在包含 `lip.toml` 的提交上。

测试覆盖：加解密/AAD/篡改/轮换/密码哈希；配置 schema、脱敏、原型污染、迁移幂等与失败保留；旧版明文凭据/密码/上下文/状态迁移后全盘扫描无明文；首次启动配置向导菜单、手动向导逐步/一行录入、校验失败保持步骤、Secret 不回显、加密保存并自动重载连接、扫码入口与关闭提示；核心无 QQ 凭据仍加载插件、旧 demo 插件兼容、卸载自动撤销服务/监听；mock LLM 验证 AI 成员/管理员权限、二次确认、防重放、WebUI 调试无写工具、上下文加密；真实临时 HTTP 服务验证 WebUI 首次设置、Cookie/CSRF/Host/安全头/限流/改密/热重载；恶意 ZIP 路径穿越/符号链接/重复项/坏 CRC/压缩炸弹/原子回滚与传输降级拒绝。

自动化测试不连接真实 QQ/LLM 服务；强烈建议在测试服再手工验证扫码绑定、`huhobot reload` 和 WebUI 配置保存。

## License

[MIT](LICENSE) © 2026 HuHoBot
