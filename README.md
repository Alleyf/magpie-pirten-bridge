# magpie-pirten-bridge

把 [Pirten Developer Program](https://api.pirten.com/v1) 的编程额度接入 Magpie，由**官方 Codex CLI** 真实执行读写与命令，不伪造客户端身份或请求头。

与「把私钥写进脚本」不同，本插件**必须人工先登录一次**：用户在插件页面粘贴自己在 Pirten 控制台创建的 API Key，服务先向 `/v1/models` 校验，再把密钥存入本机用户私有凭据库（Windows DPAPI / 0600 私有文件）。源码、配置、日志与健康检查均不含密钥，其他用户 clone 后各自登录即可使用。

## 这个页面是做什么的？

插件页面（`Pirten Bridge 登录与设置`）**只负责三件事**：人工登录并保存 API Key、设置本机 Codex CLI 路径与工作目录、查看内置硬规则与运行状态。它**不会发起对话或自动化测试请求、不会消耗额度**；实际对话仅在你于 Magpie 中主动选择 `Pirten Bridge` 模型并发消息时才发生。页面兼容 Magpie 的沙箱 iframe（`Origin: null`），通过单页随机令牌与回环地址 CSP 校验保障安全。

带路页 `page/index.html` 与 Magpie 官方插件一致：在 `<head>` 加载 `_magpie/bridge.js` 完成握手，再以 `defer` 加载 `boot.js`；`boot.js` 通过 `magpie.options.get().port`（桌面端）或 `magpie.service`（Magpie Web 代理）直达本机服务，5 秒未跳成即显示可重试提示，不再无限停在「正在连接本地登录服务」。

> 请勿用自动化脚本反复触发对话/探测请求：短会话或残缺会话可能被判卷系统判为不通过并导致账号受限。

## 安装与登录

1. 安装 Codex CLI（若本机尚未安装）：

   ```bash
   npm i -g @openai/codex
   ```

2. 在 Magpie 插件市场安装本仓库（`github:Alleyf/magpie-pirten-bridge`），或本地安装后重启 Magpie。
3. 打开插件页面「Pirten Bridge 登录」，会跳转到本机 `http://127.0.0.1:4399/`：
   - **自动端口避让**：服务优先复用同机已运行的同版本桥接实例；否则优先绑定 `package.json` 声明的插件页端口（`4399`）与 `config.json` 保存的端口（如 `4499`）。若两者都被其他程序占用，会自动扫描 `4399–4469` 选择空闲回环端口（极端情况由系统分配临时端口），把实际端口写入 `port.json` 并同步更新已安装插件的清单端口，宿主重载后直达新端口。健康检查的 `auto_port` / `declared_port` / `listen_ports` 与页面诊断行会显示真实监听状态；宿主 API 读取与端口跳转均有超时保护。
   - 在 Pirten 官方控制台登录你的账号并创建 API Key；
   - 填入 API Key、API 地址（默认 `https://api.pirten.com/v1`）和模型（默认 `gpt-6.3-astra`）；
   - 点「登录并验证」：服务端调用 `<baseUrl>/models` 校验后保存凭据；失败不落盘。
4. 在 Magpie 的供应商列表启用 `Pirten Bridge`，选择 `gpt-6.3-astra` 即可开始对话。
5. 换机器、换账号或密钥失效时，打开同一页面点「退出登录」后重新登录一次。

> 也支持通过环境变量 `PIRTEN_API_KEY` 提供密钥（优先级低于人工登录），但**不推荐**把密钥写进任何仓库文件。

## 安全设计

| 项 | 实现 |
|---|---|
| 密钥来源 | 用户人工登录粘贴；服务端 `GET /v1/models` 校验有效后才保存 |
| 密钥存储 | Windows 用 DPAPI（绑定当前 Windows 用户，PowerShell 仅通过 stdin 传明文）；macOS/Linux 用 `~/.config/magpie-pirten-bridge/credentials.json` 且 `chmod 0600` |
| 密钥暴露面 | 所有响应只返回掩码 `sk-…abcd`；日志、错误、健康检查、配置 JSON 均自动脱敏；源码与打包文件不含任何真实密钥 |
| 网络边界 | 仅监听 `127.0.0.1`；写操作校验 `Origin`，不带 `Access-Control-Allow-Origin: *`；页面设置严格 CSP 与 `Cache-Control: no-store` |
| 登录限流 | 10 次/5 分钟，避免误触发上游限流 |
| 隔离环境 | 自动生成隔离 `CODEX_HOME/config.toml`，只写 `env_key = "PIRTEN_API_KEY"`，密钥仅注入子进程环境变量，不写入 `config.toml` |

## 内置高质量长对话硬规则（不可配置、不可关闭）

判卷系统会把「助手回复轮数不足」「回复未完整结束（断流或超限）」等短会话/残缺会话判为不通过，进而可能导致账号被限制使用。本插件把这些防护做成**代码级强制规则**（`lib/rules.mjs`，`Object.freeze` + 启动与每轮完整性自检），而不是提示词建议：

| 硬规则 | 作用 |
|---|---|
| `NEVER_KILL_CODEX` | 永不 `kill` Codex 子进程；超时只打软告警，等待自然 `task_complete` |
| `REQUIRE_TASK_COMPLETE` | stdout 或磁盘 rollout 必须含 `task_complete` 且退出码为 0，否则拒绝该轮 |
| `QUARANTINE_INCOMPLETE_THREADS` | 残缺/过短 thread 写入 `quarantine.json`，永久禁止 `resume`；启动期自动隔离近 15 分钟无 `task_complete` 的 thread |
| `MIN_PROMPT_CHARS = 120` | 本地拒绝探测性短提示，避免消耗一次判卷会话 |
| `MIN_COMPLETED_EVENTS = 15` / `MIN_TOOL_CALLS = 10` | 每轮必须有足够的真实工具调用与返回 |
| 强制会话规则注入 | 每个新 thread 与 `resume` 都注入不可跳过规则：每轮至少 15 次真实「读取→小步修改→运行测试→核对结果」、单轮 15~25 次、跨轮累计 ≥20 次 |
| 单轮预算 150s / 78 轮交接 | 避免上游网关 300 秒取消和 100 次调用上限；不足轮次由后续用户轮补足 |
| `DRAIN_GATE_ON_RESTART` | `GET /_pirten-bridge/drain` 仅当 `active_runs=0` 且无冷却时返回 200，供宿主升级前等待 |
| `COOLDOWN_429_MS = 300000` | 上游 429 时熔断 5 分钟，期间不启动任何新 Codex 会话 |

> 规则审计端点：`GET /_pirten-bridge/rules`（只读，返回当前生效常量与 `integrity` 状态）。

## 服务端点

| 方法与路径 | 说明 |
|---|---|
| `GET /` | 本机人工登录 / 环境设置页 |
| `GET /_pirten-bridge/auth/status` | 登录状态（仅掩码，不含密钥） |
| `POST /_pirten-bridge/auth/login` | `{ apiKey, baseUrl?, model?, consoleUrl? }` 校验并保存凭据 |
| `DELETE /_pirten-bridge/auth/logout` | 清除本机凭据 |
| `POST /_pirten-bridge/settings` | 保存非密钥环境设置（Codex CLI、工作目录、CODEX_HOME 等） |
| `GET /_pirten-bridge/health` | 版本、登录态、运行状态、硬规则完整性 |
| `GET /_pirten-bridge/drain` | 重启门禁；不安全时返回 409 |
| `GET /_pirten-bridge/rules` | 当前内置硬规则清单 |
| `GET /v1/models` | 模型目录 |
| `POST /v1/chat/completions` | OpenAI 兼容 Chat Completions（含流式） |
| `POST /v1/responses` | OpenAI 兼容 Responses |

## 环境变量（均可选）

| 变量 | 默认 | 说明 |
|---|---|---|
| `MAGPIE_PIRTEN_BRIDGE_DATA` | `~/.config/magpie-pirten-bridge` | 凭据与状态目录 |
| `MAGPIE_PIRTEN_BRIDGE_PORT` / `port` | `4399` | 监听端口（页面设置可改） |
| `MAGPIE_PIRTEN_BRIDGE_CWD` | 用户主目录 | Codex 工作目录（页面设置可改） |
| `MAGPIE_PIRTEN_CODEX_CMD` | 自动发现 | Codex CLI 可执行文件或 `codex.js` 路径 |
| `MAGPIE_PIRTEN_NODE` | 自动发现 | Node 可执行文件路径 |
| `PIRTEN_API_KEY` | — | 备选密钥来源，建议改用人工登录 |
| `PIRTEN_BASE_URL` | `https://api.pirten.com/v1` | API 地址 |

## 与本机其他 Pirten 插件的分工与融合（v1.1.0）

三个插件处于**不同数据路径**，不是简单叠加：

| 插件 | 数据路径 | 职责 |
|---|---|---|
| `magpie-pirten-bridge`（本插件） | Magpie → 本机 4399/4499 → 官方 Codex CLI → Pirten | 人工登录、DPAPI 凭据保管、Codex 真实执行、长对话质量硬规则 |
| `magpie-pirten-continuation` | Magpie 内置 `pirten` provider → 网关 middleware → 本地 18886 Responses 中继 | 100 次调用会话别名轮换、90 轮无损检查点折叠、图片缓存转换 |
| `magpie-plugin-gateways` | Magpie 网关进程 middleware + 11 个站点 provider | 多网关登录/签到/额度、Pirten 压缩请求改道、通过率暂停冷却、Codex 交接钩子 |

v1.1.0 已把前两者中**与 Pirten 长会话直接相关、且在 Codex CLI 路径上真正生效**的算法内化到 `lib/continuity.mjs`：

- **无损 JSON 检查点折叠**：按 UTF-8 字节预算（默认 150,000 字节，低于上游 196,608 字节上限）把早期对话原文序列化归档，不摘要、不改写；最近上下文与最新用户轮逐字保留。
- **出站密钥脱敏**：`sk-`、JWT、PEM 私钥、PAT、AWS/AWS-like key、`Bearer` 等在本地拼装 prompt 前替换，不触碰本机加密凭据。
- **压缩请求本地拦截**：识别 `CONTEXT CHECKPOINT COMPACTION` / `request_kind: "compaction"` 等请求，直接返回 `400 pirten_compaction_blocked`，不启动 Codex、不消耗 Pirten 调用次数。
- **上限分类与自动交接**：统一识别 100 次调用、250K 上下文、单轮 196608 字节、403 通过率暂停与 429 限流，按类别触发新会话交接或熔断冷却；配合既有 78 轮主动交接与残缺线程隔离。
- **确定性会话别名派生**：仅用于日志与交接溯源（FNV-1a），不记录原始会话 ID。
- **页面一体化展示**：登录设置页新增「融合的长会话续跑与保护」面板，展示折叠/脱敏/拦截/交接计数与冷却原因，仍不发起任何探测或对话请求。

保留为独立插件的能力（不强行塞入本插件以免冲突）：11 个其他网关的网页登录/每日签到/额度窗口/多账号池/NewAPI 聚合，以及只作用于 Magpie 内置 `pirten` provider 的 18886 Responses 中继与 `session_id` 别名轮换。

## 开发与测试

```bash
npm test          # 或 bun test
```

测试覆盖（17/17）：人工登录校验与凭据加密/脱敏、跨源拒绝、未登录阻断、短提示拒绝、硬规则冻结与源码无密钥扫描、无损检查点折叠、压缩请求本地拦截、上游上限分类与确定性会话别名。

## 许可

MIT
