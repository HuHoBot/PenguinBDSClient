# Changelog

本项目的所有重要变更都会记录在此文件。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [2.0.1] - 2026-12-27

> 发布渠道更新：核心插件补发 `2.0.1`，新增 lip 官方包分发与 GitHub Release 自动发布流水线。核心功能与安全行为与 `2.0.0` 相同；官方 AI / WebUI 插件代码未变，版本保持 `2.0.0`。

### Added

- **lip 安装**：新增 format 4 `lip.toml`，包 ID `github.com/HuHoBot/PenguinBDSClient`，版本 `2.0.1`；服务端 `win-x64`，依赖 `github.com/LiteLDev/LegacyScriptEngine#nodejs`（`>=0.23.0 <1.0.0`），自动解析 Node.js 引擎与 LeviLamina 等依赖。
  - `lip install github.com/HuHoBot/PenguinBDSClient` 安装核心到 `mods/HuHoBotPenguin-LLSE/`（现代 LSE 的 `plugins/` 联接同样可访问）。
  - `preserve` 保护运行时 `config.json`、`data/`、`addons/` 与可编辑的 `Markdown/online.md`：升级不覆盖、卸载不删除。
  - 包图标使用 HuHoBot GitHub 组织头像（`https://avatars.githubusercontent.com/u/197658304?v=4`）。
  - 当前 lip 包只分发核心；官方 AI/WebUI 仍为独立 Release 资产，解压到核心 `addons/`。
- **自动发布工作流**：`.github/workflows/release.yml` 在 GitHub Release 发布后于 Ubuntu + Python 3.12 + Node 22 环境校验版本、运行测试、构建并上传三份 zip，并用 `CHANGELOG.md` 对应章节更新 Release 说明；支持 `workflow_dispatch` 输入已有 tag 重跑。
- **版本一致性校验**：`python build.py all --check-tag vX.Y.Z` 校验 `manifest.json`、`package.json`、`lip.toml`、`CHANGELOG.md` 最新版本与 Git tag，并校验 lip 包 ID、logo 与资源 URL 模板；`scripts/release_notes.py` 提取版本更新日志。
- 文档补充 lip 安装/更新/卸载、依赖变体、`preserve` 说明与维护者发布流程。

### Changed

- 核心版本同步升级为 `2.0.1`（`manifest.json`、`package.json`、`lip.toml`、`lib` 内实际版本读取自 manifest）；核心发行包为 `HuHoBotPenguin-LLSE-2.0.1.zip`。
- 官方 AI / WebUI 插件保持独立语义化版本 `2.0.0`，无需重新安装或修改配置；它们声明兼容核心宿主 `>=2.0.0 <3.0.0`。
- 修正文档中 LSE 手动安装命令必须显式指定 `nodejs` 变体（`LegacyScriptEngine#nodejs`）。

### Notes

- `v2.0.0` 已发布 tag/Release 保持不变（其 tag 提交不含 `lip.toml`，lip 会忽略该 tag）；要使用 lip 请安装 `v2.0.1` 或更新版本。
- 从 `2.0.0` 升级到 `2.0.1` 不改变配置、密钥库或状态文件格式，可直接覆盖/通过 lip 更新。混合安装时请勿同时保留手动解压与 lip 管理两份核心目录。

## [2.0.0] - 2026-12-27

> 重大架构与安全更新：单核心插件 + 可选官方 AI / WebUI 附属插件；凭据加密存储、WebUI/AI/插件中心安全加固、首次启动控制台配置向导。升级前请备份并阅读迁移说明。

### Added

- **首次启动控制台配置向导**：未检测到 `config.json` 或机器人凭据不完整时输出可选择的配置方式，不再自动拉起扫码。
  - `huhobot setup qr` / `huhobot qr`：二维码登录，扫码后自动加密保存凭据并重载。
  - `huhobot setup manual`：分步输入 `huhobot setup appid <AppID>`、`huhobot setup secret <AppSecret>`，完成后自动加密保存并重载连接。
  - `huhobot setup manual <AppID> <AppSecret> [机器人名] [群OpenID,...]`：一行完成。
  - `huhobot setup cancel`、`huhobot setup` 重新查看/继续向导；`setup.prompt-on-start`（默认 true）可关闭启动提示。
- **可选官方 AI 插件 `huhobot-ai`**：OpenAI 兼容多轮对话、function calling、在线/白名单只读工具、自定义 Skill、群聊上下文加密持久化；不依赖 WebUI。
- **可选官方 WebUI 插件 `huhobot-webui`**：本地管理面板，配置 schema 表单、扫码绑定、附属插件/插件中心管理、只读 AI 调试页；仅通过核心宿主管理 API 访问数据。
- **附属插件宿主 API v2**：`apiVersion:1`、`addon.configure` schema 配置、`host.storage.sealedJson` 加密文件、`host.security`、`host.server`、`host.admin`、`host.console`、服务 `provide/getService`、`onUnmatchedMessage` 多处理器兜底、控制台子命令；旧 `addons/` 插件与 `ll.imports` API 保持兼容。
- **加密凭据库** `data/secrets.v1.json`：AES-256-GCM、HKDF-SHA256 子密钥、随机 nonce、AAD 绑定命名空间/字段；支持主密钥环境变量/密钥文件/用户级自动生成。
- **`tools/secrets-cli.js`**：`status` 查看凭据库指纹/条目数，`rotate` 使用新主密钥原子重加密凭据库。
- **自动迁移 v1.8 及更早明文数据**：旧 `bot.secret` / `audit.api-key` / `ai.api-key` 入加密库，旧 WebUI 明文密码转 scrypt 哈希，旧 `ai-context.json` / `command-state.json` 整文件加密；未安装插件也先移出核心明文凭据。
- 安全文档 `docs/SECURITY.md`、附属插件开发文档 `docs/ADDON-DEV.md`、升级说明 `docs/UPGRADE-2.0.md`。

### Changed

- **单核心架构**：合并原标准版与 Llama 版入口为唯一核心 `HuHoBotPenguin-LLSE`，移除 `standard/`、`llama/` 与独立 Llama 发布物；脚本示例移到 `examples/demo-addon`，不再随发行包自动安装。
- **配置拆分**：核心 `config.json` 只保留核心普通配置（`config-version` 9）；AI/WebUI 各自使用 `data/addons/<id>/config.json`，敏感字段不再写入普通 JSON。
- **运行数据**：`command-state.json` 加密为 `data/command-state.enc.json`；AI 上下文加密为 `data/addons/huhobot-ai/contexts.enc.json`。
- **发行包布局**：核心 zip 顶层目录由 `manifest.json` 的 `name` 决定（`HuHoBotPenguin-LLSE/`）；AI/WebUI zip 保持 `huhobot-ai/`、`huhobot-webui/` 顶层目录。`build.py` 采用显式白名单，不打包运行时配置、`data/`、密钥、日志或测试。
- `bot.auto-qr` 已废弃并被忽略，由 `setup.prompt-on-start` 与 `huhobot setup ...` 取代。
- 附属插件更新/强制覆盖改为先仅卸载运行实例，再 staging 校验并原子替换，失败恢复/重载旧版本；载入元数据以目录/id 为主键并校验 `hostVersion`。

### Deprecated

- `bot.auto-qr`：保留字段仅为读取旧配置兼容，不再自动发起扫码。

### Removed

- 移除独立 `HuHoBotPenguin-LLSE-Llama` 插件入口与旧 `standard/`、`llama/` 目录。
- WebUI 的“密码为空 = 免登录”模式、明文远程 HTTP 监听、旧专用 Skill 管理页。
- 插件中心对下载的远端 `aes.js` 使用 `vm.runInContext` 执行的行为。

### Security

- **WebUI**：未设密码仅回环首次设置模式 + 控制台一次性 30 分钟令牌（单次有效）；密码只存 Node scrypt 哈希（N=32768,r=8,p=1，随机盐）+ 常量时间校验；非回环必须 HTTPS（TLS≥1.2），支持显式可信回环代理、`public-hosts`；随机内存会话、HttpOnly/SameSite=Strict/按需 Secure Cookie、服务端注销与过期清理、改密清全部会话；同源 + 每会话 CSRF、Host 白名单、真实源地址登录限流、请求体/超时限制、严格 CSP 与安全响应头；配置接口脱敏、schema 校验、拒绝原型污染/非法类型/URL 凭据；新增 `huhobot webui reset-password`。
- **AI**：写命令 `execute_command` 与全部自定义 Skill（含 `permission:0`）仅 `ai.admin-openids` 可发起，默认需同一管理员本人在同群 60 秒内回复一次性 `确认 <码>` 才执行；防他人代确认、错误码、过期、重放。授权绑定真实发送者，模型文本/工具输出视为不可信数据；新增 `ai.tools.member-read`、`ai.tools.confirm-write`。WebUI 调试不再冒充 QQ 管理员、默认无工具、开启也只读且永不执行写操作。非回环 `ai.base-url` 强制 HTTPS，限制响应体/超时/轮次/输出。API Key 加密保存，不回显不写日志。
- **插件中心/供应链**：新安装默认关闭 `addon-center.enabled`（升级保留旧值）；禁止非回环明文 HTTP、URL 内嵌凭据，限制重定向/响应大小；ZIP 校验路径穿越、绝对路径/盘符/UNC/ADS/保留名、符号链接、重复条目、加密项、坏 CRC、伪造大小/压缩炸弹，先 staging 后原子替换并回滚旧版本；安装前提示插件以完整 Node 权限运行。
- 插件与核心同进程、不是沙箱；仅安装可信代码。二维码默认不再写 `qr-login.svg`；日志不输出凭据/密码。

### Upgrade Notes

- v2 加密/拆分后的存储格式不向后兼容旧插件代码，不能直接降级。升级前备份，旧明文备份需妥善保管并在升级后轮换曾明文保存的 QQ Secret、AI Key、WebUI 密码。
- 将旧 `config.json`、`command-state.json`、`ai-context.json` 放到新核心目录根部再启动，自动迁移为加密数据；删除旧 Llama 插件目录，避免双实例重复连接。
- 生产环境请显式设置并单独备份主密钥（`HUHOBOT_MASTER_KEY` / `HUHOBOT_MASTER_KEY_FILE`）或备份自动生成的用户级密钥。丢失/错误的主密钥无法恢复加密数据。
- `tools/secrets-cli.js rotate` 当前只轮换凭据库，不会重新加密整文件状态与 AI 上下文；切换新密钥前需按文档处理旧加密状态文件，否则核心/上下文会锁定。
- 详细步骤见 `docs/UPGRADE-2.0.md`、`docs/SECURITY.md`、`docs/ADDON-DEV.md`。
