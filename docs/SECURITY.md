# 安全说明（v2.0）

## 1. 威胁模型与边界

**目标**：凭据、密码、群绑定/认证状态、AI 对话上下文不会以可直接读取的明文留在插件目录、配置副本、备份、日志或发行包中；WebUI、AI 工具和插件安装链路不能被未授权者利用。

**非目标 / 限制**：

- 附属插件与核心运行在同一个 Node 进程，能够 `require('fs')`、读取进程内存与环境变量。`addon.json` 的 `permissions` 只决定宿主是否向该插件暴露 `host.admin` / 控制台注册能力，**不是沙箱**。只能安装可信插件。
- 加密不能抵御已控制 BDS 进程或主机的攻击者；也不能替代磁盘/备份加密。
- 纯 JS 无法保证密钥或明文在内存中被可靠擦除。实现通过尽量少的副本、局部解密、缩短令牌生命周期降低暴露。
- 旧版明文文件被覆盖/删除后，底层存储、SSD 磨损均衡、文件历史或旧备份仍可能保留历史副本。升级说明要求备份妥善保管并轮换曾以明文保存的凭据。
- Windows 上 Node 的 `chmod` 不能设置完整 ACL；用户级主密钥的保护依赖 `%LOCALAPPDATA%` 目录继承的 ACL。高安全环境可通过 `HUHOBOT_MASTER_KEY` / `HUHOBOT_MASTER_KEY_FILE` 把密钥放到宿主提供的受限位置。

## 2. 主密钥与凭据库

- 主密钥：32 字节随机值。优先级 `HUHOBOT_MASTER_KEY`（base64）→ `HUHOBOT_MASTER_KEY_FILE` → 自动生成的用户级密钥文件（`%LOCALAPPDATA%\HuHoBotPenguin\master.key` 或 `$XDG_CONFIG_HOME/huhobot/master.key` / `~/.config/huhobot/master.key`）。**永不写入插件目录/发行包**。
- 派生：HKDF-SHA256(master, salt=`HuHoBotPenguin`, info=`secret-box:v1`) → 256 位加密子密钥。
- 字段加密：AES-256-GCM，每条独立随机 96 位 nonce + 128 位 tag；AAD = `vault:v1:<命名空间>:<字段名>`，阻止密文跨字段/跨插件调换。
- `data/secrets.v1.json` 只保存密文信封、版本和子密钥指纹。指纹不匹配立即报 `ERR_KEY_MISMATCH`，核心进入锁定状态。
- 整个加密状态文件（`data/command-state.enc.json`、AI 上下文）同样是 AES-256-GCM，AAD 绑定文件类型；写入内部回读验证，损坏/错误密钥时不读取也不覆盖旧文件。
- 所有写入为同目录临时文件 + `fsync` + 原子重命名；POSIX 权限 0600 / 目录 0700。凭据库轮换用 `tools/secrets-cli.js rotate`：旧钥解密 → 新钥重加密 → 原子替换。轮换后必须将运行环境切到新密钥并单独备份；丢失新密钥只能重新扫码/重填凭据并重建加密状态。

### 数据分类

| 类型 | 示例 | 存储 |
|---|---|---|
| 可逆凭据 | `bot.secret`、`audit.api-key`、`ai.api-key` | AES-256-GCM 加密库 |
| 口令 | WebUI 管理员密码 | scrypt 哈希（随机盐、参数写入哈希），哈希密文存加密库；永不回显 |
| 敏感状态 | 群管理员/认证 OpenID、游戏名绑定、指令面板、AI 群聊上下文 | 整文件 AES-256-GCM |
| 仅内存 | QQ access_token、WebUI 会话令牌、扫码任务密钥/凭据、待确认的 AI 写操作 | 不落盘 |
| 普通配置 | 群列表、聊天格式、开关、模型名、管理员 OpenID 配置 | 明文 JSON + 0600 权限（不含凭据） |

日志不输出 Secret、API Key、密码、Authorization、Cookie、会话令牌或工具参数全文；AI 日志只记录群/用户与截断结果摘要。扫码默认只在内存/终端展示，不再自动写 `qr-login.svg`。控制台手动配置向导/一行命令不会由插件回显或记录 AppSecret，但 BDS 或其他服务端软件可能把控制台原始输入保存在日志/命令历史中；对 Secret 留痕敏感时请优先使用扫码或 WebUI，并在手动配置后妥善保护/清理服务端日志。

## 3. WebUI 插件

- 默认 `webui.enabled=false`。启用但没有密码时**只允许回环监听**并进入首次设置模式：仅 `/api/setup`（需控制台打印的一次性 30 分钟令牌）可设置密码；业务接口全部 401。此前“未设密码就免认证且可监听 0.0.0.0”的行为已移除。
- 非回环监听必须同时配置 `webui.tls.cert` 与 `webui.tls.key`（TLS≥1.2），否则拒绝启动。反向代理场景保持回环监听，并显式配置 `webui.trust-proxy=true` 与 `webui.public-hosts`；仅当 socket 来自回环时才采信代理头。
- 口令：Node `crypto.scrypt`，N=32768,r=8,p=1,keylen=64，每密码随机 16 字节盐；`timingSafeEqual` 比较。未知用户/坏哈希也执行等价 scrypt，减少枚举差异。修改密码会清空全部会话；`huhobot webui reset-password` 清空会话并签发一次性重设令牌。
- 会话：256 位随机令牌，只保存其 SHA-256 于内存；Cookie `huhobot_webui` 为 `HttpOnly; SameSite=Strict; Path=/; Max-Age`，TLS/可信代理下加 `Secure`。30 分钟空闲过期 + 可配最长 12 小时（1~168）。注销删除服务端记录。进程重启/插件卸载会丢失内存会话（需要重新登录）。
- 请求防护：Host 必须属于本机回环名、配置的监听主机或 `webui.public-hosts`；写请求必须有同源 `Origin/Referer`（或用 `Sec-Fetch-Site` 拦截跨站）以及会话绑定的 `X-CSRF-Token`；登录失败按 socket 源地址 + 用户名限流，`X-Forwarded-For` 仅在显式信任回环代理时使用；请求体上限 512 KiB、请求头/整体超时限制，防慢速连接。
- 输出防护：独立静态 JS/CSS，CSP `default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`；无内联事件属性。远端插件元数据、Skill、配置值都以 `textContent`/DOM 创建输出；仅核心本地二维码编码器生成的 SVG 注入容器。响应 `no-store`、`nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。
- 配置接口永不回传 secret/password；只回传 `secretStatus` 布尔值。空值/掩码不覆盖旧值，`null` 才清除。局部 patch 经 schema 校验，未知键、危险原型键、非法类型/范围/URL 内嵌凭据均拒绝。配置/扫码写入全部经 ConfigService 原子写，避免旧 WebUI 整文件读改写覆盖。

## 4. AI 插件

- `ai.api-key` 只从加密库解密到内存用于 `Authorization: Bearer`。非回环 `ai.base-url` 必须 HTTPS；URL 不能内嵌凭据；响应体上限 1 MiB，可配超时；出错不返回上游正文/密钥。
- 只读工具 `query_online` / `query_whitelist` 可由普通成员使用（`ai.tools.member-read` 可关）。所有会执行控制台命令的工具——`execute_command` 与全部自定义 Skill（包括 `permission: 0`）——只允许 `ai.admin-openids` 中的发送者发起，并且默认需两步确认：模型只得到“等待确认 + 8 位确认码”，管理员本人在同一群 60 秒内发送 `确认 <码>` 才执行一次；其他成员、错误码、过期、重放均被拒绝。`ai.tools.confirm-write=false` 可关闭二次确认，但管理员校验仍生效，不推荐。
- 授权绑定真实发送者 `userId`，不信任模型生成的用户身份或工具参数中的文本；群聊/工具输出/模型回复均被当作不可信数据，系统提示明确其不能改变权限与确认规则。工具循环最多 6 轮，输入/输出截断，群内队列串行且有界。
- WebUI `testChat`：使用已认证 WebUI 会话 actor，只接受 user/assistant 历史，丢弃客户端 system 角色；默认不带 tools。`allowTools=true` 时仅提供两个只读 schema；若模型仍返回 `execute_command`/`skill__*`，返回拒绝文本且绝不执行。最多 4 轮，不写群上下文。
- AI 上下文在 `data/addons/huhobot-ai/contexts.enc.json` 加密保存，写入节流 250ms；卸载/停止时 flush 并中断未完成请求。无法解密时不覆盖旧文件。

## 5. 插件中心与供应链

- 插件是完整 Node 代码，安装即获得与服务器进程同等权限。远程中心新装默认关闭；启用、安装、更新前应确认来源可信。官方 AI/WebUI 随本仓库发布，不需要通过中心下载。
- 不再下载并在 `vm` 中执行远端 `aes.js` 处理 slowAES Cookie 挑战；改用 Node 内置 AES-CBC 实现同一挑战，代码中无 `require('vm')` / `runInContext`。
- 网络：默认 API 为 HTTPS；除回环外禁止明文 HTTP；禁止 URL 内嵌凭据；重定向最多 5 次、仅 http/https、跨源不携带 Cookie；响应实际字节数上限约 65 MiB（超限中止）。
- ZIP：先规范化 Windows 反斜杠路径，再拒绝加密条目、不支持的压缩方式、Unix 符号链接、绝对路径/盘符/UNC、`.`/`..`/空段、NUL/控制字符、NTFS 冒号数据流、尾部点/空格、Windows 保留设备名、重复或仅大小写不同的条目；拒绝条目数 >512 或声明解压总量 >128 MiB。解压使用 `zlib` 实际输出上限，并核对实际长度与声明一致、CRC32 正确，防伪造大小/压缩炸弹/损坏包。
- 安装先写入随机 `.staging-*` 目录；完整校验入口后才替换目标目录。覆盖更新保留 `.backup-*`，失败时恢复旧版本并清理临时目录。条目若中心提供摘要/签名可在服务端扩展校验；当前客户端不伪称已做签名验证，安装前需管理员确认。

## 6. 报告与运维

- 发现安全问题请优先通过仓库私有渠道或维护者公开联系方式报告，不要在公开 Issue 中贴出真实 AppSecret、API Key、WebUI 密码或服务器配置。
- 备份策略：备份加密后的 `config.json`、`data/` 与**分开保存**的主密钥；旧版明文备份升级后应删除并轮换相关凭据。
- 仅从可信官方发布页获取核心与官方插件 zip，并检查发布物哈希/签名（如发布页提供）。
