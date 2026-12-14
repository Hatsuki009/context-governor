# context-governor

> 前额叶上下文治理层 · The prefrontal context-governance layer for long-running LLM sessions.

[中文](#中文) | [English](#english)

---

## 中文

### 这是什么

`context-governor` 是一个**独立、零第三方运行时依赖**的 OpenAI 兼容代理 + MCP 服务。它位于客户端与上游模型之间，只负责**会话内工作记忆**的治理：锁死静态前缀、折叠历史窗口、去噪工具输出、硬性封顶输入 Token。

它不存储长期记忆，也不与任何特定客户端或模型供应商耦合。长期记忆由 `memory-core`（海马体）负责；两者只通过公开 HTTP 契约 `/api/v1/organ/*` 协作，互不读写对方内部文件。

可以把两者理解为：

| 组件 | 类比 | 职责 | 时间尺度 |
|---|---|---|---|
| `memory-core` | 海马体 | 长期记忆存储、检索、原话溯源、巩固与遗忘 | 跨会话、持久 |
| `context-governor` | 前额叶 | 当前会话的工作记忆编排、窗口裁剪、注意力去噪、预算控制 | 会话级、易失 |

### 它解决什么问题

- 客户端持续累积 100~500 轮历史，上下文越来越贵；
- 静态系统提示频繁变化，导致上游 KV Cache 命中率低；
- 工具输出（日志、测试、文件内容）充满 ANSI 颜色、重复行与重复结果；
- 历史裁剪容易把 `assistant(tool_calls)` 与对应的 `tool` 结果拆散，导致上游 400；
- 多个客户端/会话共用代理时容易串台；
- 注入长期记忆后总 Token 可能反弹，缺少硬性上限。

### 核心机制

1. **KV Cache 静态前缀锁死**：开头连续的 `system` 消息字节级不动，最大化上游 Prompt Caching 命中率。
2. **原子工具链 + 安全滑动短窗**：按“原子消息组”裁剪，`assistant(tool_calls)` 与其后的 `tool` 结果永远同进同出；至少保留最近 1 轮。
3. **工具输出去噪与去重（`src/pruner.mjs`）**：剥离 ANSI 转义；连续重复行折叠为 `[重复 N 行已折叠]`；窗口内相同的历史 `tool` 内容折叠为 `[同内容已由后续工具调用覆盖]`；压缩超长日志时优先保留含 `Error` / `FAIL` / `Exception` / `AssertionError` / `✖` 的关键报错行，并保留首尾摘要。
4. **全局硬 Token 预算三级兜底**：`maxTotalTokens`（默认 `32000`）超限时依次降档：**压缩旧工具 → 瘦身当轮超长工具 → 缩减保留轮数（最少最近 1 轮）**；仍超限则进入 emergency（丢弃动态注入块、硬压缩工具、只保留最近 1 轮、必要时截断），在静态前缀可容纳的前提下保证不超限。
5. **动态上下文后置注入**：滚动摘要与 memory-core 召回块贴到最后一条真实 `user` 消息之前，绝不污染静态前缀；只有发生折叠时才注入滚动摘要。
6. **零配置会话隔离**：请求未携带显式会话标识时，用“客户端标识 + 首条 `system` + 首轮 `user`”计算 12 位 SHA-256 短指纹，生成 `auto-<12hex>` 形式的 `sessionId`，同一会话跨轮稳定、不同客户端互不串台。
7. **真实净值统计**：`savedTokens = originalTokens - governedTokens`，允许为负（注入记忆块而窗口未折叠时确实会变贵），绝不截断为 0。
8. **凭证零留存**：透传的 `Authorization` 只在内存借用一次，不落盘、不进日志、不解析。

### 与 memory-core 的协同

```text
OpenAI 兼容客户端（DSH / Cherry Studio / Open WebUI / SillyTavern / ...）
        │  Base URL → http://127.0.0.1:3740/v1
        ▼
┌──────────────── context-governor :3740 ────────────────┐
│  静态前缀锁死 · 滑动短窗 · pruner · 三级硬预算 · 看板  │
└───────────────┬───────────────────────────┬────────────┘
                │ OpenAI /v1/chat/completions│ 公开 HTTP /api/v1/organ/*
                ▼                           ▼
          上游大模型                  memory-core（海马体）
                                           │
                                           ├─ assemble_request
                                           ├─ recall
                                           └─ audit/traces/<trace_id>
```

#### 请求编排：`assemble_request`

转发前可选调用 `POST {organUrl}/api/v1/organ/assemble_request`，请求体：

```json
{ "session_id": "s-123", "turn": 7, "fidelity_budget": "balanced" }
```

消费返回结构：

- `stable_prefix.content` 作为请求前缀（`role: system`）置于最前，内容一字不改；
- `cache_breakpoint_at` 为 1 基整数：前 N 条消息属于稳定区，缓存断点落在第 N 条消息末尾；以 Anthropic `cache_control: { type: "ephemeral" }` 附加在目标消息对象上（`--breakpoint-style none` 可关闭）；
- `mutable_suffix.content` 追加在最后（`role: system`），绝不进入稳定区；
- `trace_id` 用于关联 memory-core 审计 trace。

调用失败（非 2xx、超时、网络错误、缺 `trace_id`、缺 `stable_prefix.content`）时降级为本地窗口逻辑，并显式告警：stderr 日志、响应头 `x-cg-assemble: degraded` 与 `x-cg-assemble-reason`，绝不静默回退到独立滚动摘要。

#### 长期记忆召回：`recall`

可选调用 `POST {organUrl}/api/v1/organ/recall` 获取精简长期记忆块，并贴到本轮 `user` 消息之前。召回失败会记录 `latencyMs` / `status` / `reason`，在 `/stats`、`/api/dashboard` 与 stderr 中可查。

#### 真实净值：`audit/traces`

若 `assemble_request` 返回 `trace_id`，代理会查询 `GET {organUrl}/api/v1/organ/audit/traces/<trace_id>`，优先采用审计 trace 中的真实净节省值（允许为负）；缺失时回退本地估算，并在响应头与看板中用 `savedSource` 标注来源。

#### 边界

- `context-governor` 不 `import` memory-core 内部模块，不读写其 `nodes.jsonl` 或私有记忆目录；
- memory-core 不感知窗口裁剪细节，只通过 `assemble_request` / `recall` / audit trace 提供公开能力；
- 两者通过 `trace_id` 关联，不得互相直接修改对方数据。

### 快速开始

要求 Node.js `>= 18.17.0`（CI 使用 Node 22）。运行时零第三方依赖。

```powershell
git clone <repo-url>
Set-Location context-governor
npm test
node bin/context-governor.mjs --port 3740 --upstream http://127.0.0.1:3738/v1 --organ-url http://127.0.0.1:3737 --assemble-url http://127.0.0.1:3739/api/v1/organ/assemble_request --keep-turns 10 --max-recent-tokens 6000 --max-total-tokens 32000
```

在任意 OpenAI 兼容客户端中将 Base URL 指向 `http://127.0.0.1:3740/v1` 即可。`127.0.0.1` 与端口只是默认示例，均可通过参数或环境变量覆盖。

### 命令行参数与环境变量

| 参数 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `--host` | `CG_HOST` | `127.0.0.1` | 监听地址 |
| `--port` | `CG_PORT` | `3740` | 代理与看板端口 |
| `--upstream` | `CG_UPSTREAM` | `http://127.0.0.1:3739/v1` | 上游 OpenAI 兼容地址 |
| `--organ-url` / `--no-organ` | `CG_ORGAN_URL` | `http://127.0.0.1:3737` | memory-core 公开 organ 基址；`--no-organ` 关闭 |
| `--assemble-url` / `--no-assemble` | `CG_ASSEMBLE_URL` | `http://127.0.0.1:3739/api/v1/organ/assemble_request` | 上下文组装端点；`--no-assemble` 关闭 |
| `--assemble-timeout` | `CG_ASSEMBLE_TIMEOUT_MS` | `800` | 组装超时（毫秒） |
| `--fidelity-budget` | `CG_FIDELITY_BUDGET` | `balanced` | `essence` / `balanced` / `verbatim` |
| `--breakpoint-style` | `CG_BREAKPOINT_STYLE` | `anthropic` | `anthropic` / `none` |
| `--keep-turns` | `CG_KEEP_TURNS` | `10` | 保留最近 N 个 user 轮次 |
| `--max-recent-tokens` | `CG_MAX_RECENT_TOKENS` | `6000` | 滑动窗口软预算 |
| `--max-total-tokens` | `CG_MAX_TOTAL_TOKENS` | `32000` | 全局硬预算上限 |
| `--state-dir` | `CG_STATE_DIR` | `state/sessions` | 会话覆盖状态目录（已 gitignore） |

### 客户端接入与会话隔离

显式会话标识优先级（从高到低）：

1. 路径作用域：`/c/<client>/s/<session>/v1/...`、`/c/<client>/v1/...`、`/s/<session>/v1/...`
2. 请求头：`x-cg-session`、`x-fishmem-session`、`x-memorycore-session`、`x-session-id`、`x-conversation-id`、`x-thread-id`、`x-dsh-session`
3. 请求体：`body.user`
4. 以上都没有时：自动指纹 `auto-<12hex>`

自动指纹把客户端标识一并纳入摘要，因此**同一客户端的不同会话稳定分桶，不同客户端的相同消息也不会串台**。

### 聊天框 0 Token 指令

- `/cg status`：查看本会话保留轮数、全局硬预算、assemble_request 状态与累计节省；
- `/cg keep 8`：临时把当前会话改为保留最近 8 轮；
- `/cg reset`：重置当前会话的滚动摘要与窗口覆盖（不影响 memory-core 长期记忆）。

指令解析只检查最后一条非空行，支持通用括号/发送者/`@` 前缀外壳，并自动避开 Markdown 代码块。

### 响应头与观测

- Token：`x-cg-original-tokens`、`x-cg-governed-tokens`、`x-cg-saved-tokens`、`x-cg-saved-pct`、`x-cg-saved-source`
- 预算：`x-cg-max-total-tokens`、`x-cg-budget-level`、`x-cg-budget-fallbacks`、`x-cg-budget-satisfied`、`x-cg-budget-dropped`
- 组装：`x-cg-assemble`、`x-cg-assemble-reason`、`x-cg-trace-id`、`x-cg-breakpoint-index`、`x-cg-decisions`
- 窗口与去噪：`x-cg-dropped-messages`、`x-cg-pruned-tools`、`x-cg-deduped-tools`、`x-cg-sanitized-tools`、`x-cg-has-summary`
- 会话：`x-cg-client`、`x-cg-session`、`x-cg-memory-hits`、`x-cg-ttft-ms`

HTTP 端点：

- `GET /health`：健康检查与当前配置；
- `GET /stats`：累计统计、按客户端/会话分组、最近请求、审计 trace、降级明细；
- `GET /api/dashboard`：看板数据（与 `/stats` 同源）；
- `GET /`：浏览器实时看板。

### 出口 B：反重力（Antigravity）工作记忆 MCP

在 MCP 客户端的 `mcp_config.json` 中加入（把 `<repo>` 替换为本地检出目录）：

```json
{
  "mcpServers": {
    "context-governor": {
      "command": "node",
      "args": ["<repo>/bin/context-governor-mcp.mjs"],
      "env": {
        "CG_ORGAN_URL": "http://127.0.0.1:3737",
        "CG_PROXY_URL": "http://127.0.0.1:3740"
      }
    }
  }
}
```

提供三个极简工具：

- `wm_checkpoint`：保存紧凑工作记忆卡（目标、进展、决策、活跃文件、下一步）；
- `wm_resume`：压缩/换会话后零失忆恢复；
- `wm_status`：查看工作记忆与代理实时状态。

### 项目结构

```text
context-governor/
├── bin/
│   ├── context-governor.mjs       # 出口 A：透明代理 CLI
│   └── context-governor-mcp.mjs   # 出口 B：MCP stdio CLI
├── src/
│   ├── proxy.mjs                  # 代理、会话隔离、统计与看板 API
│   ├── window.mjs                 # 原子窗口编排 + 硬预算兜底
│   ├── pruner.mjs                 # 工具输出去噪、去重、超长日志压缩
│   ├── assemble-client.mjs        # memory-core assemble_request / audit trace 客户端
│   ├── organ-client.mjs           # memory-core recall 客户端
│   ├── mcp-server.mjs             # MCP 工具实现
│   ├── state.mjs                  # 会话覆盖状态持久化
│   └── dashboard.html             # 可视化看板
├── test/                          # node:test 单元与端到端测试
├── .github/workflows/ci.yml       # Ubuntu + Windows CI
└── package.json
```

### 设计不变量

1. 静态前缀字节级不动；
2. `assistant(tool_calls)` 与 `tool` 绝不拆散；
3. 未折叠时不注入滚动摘要；
4. 净节省如实记录正负值，不截断为 0；
5. 超限时按三级 + emergency 降档，硬预算优先于任何非前缀内容。

### 安全与隐私

- 不解析、不记录、不落盘任何 API Key 或 `Authorization`；
- `state/`、`*.log`、`*.bak-*`、`.env*` 等运行态与本机覆盖文件已在 `.gitignore` 中排除；
- 无遥测、无外部上报；
- 建议在公网部署时置于 TLS 反向代理之后，并自行配置鉴权。

### 测试

```powershell
npm test
```

当前测试覆盖：窗口折叠、工具链原子性、pruner 去噪/去重、硬预算三级与 emergency、assemble_request 消费与降级、审计 trace 净值、会话指纹隔离、MCP stdio、跨仓 organ 契约黄金用例。

---

## English

### What it is

`context-governor` is a standalone, **zero-runtime-dependency** OpenAI-compatible proxy and MCP service. It sits between your client and the upstream model and governs **session-level working memory**: locking the static prefix, folding long histories, denoising tool output, and enforcing a hard input-token ceiling.

It does not store long-term memory and is not coupled to any client or model vendor. Long-term memory belongs to `memory-core`; the two components cooperate **only** through the public HTTP contract `/api/v1/organ/*` and never read or write each other's internal files.

| Component | Analogy | Responsibility | Time scale |
|---|---|---|---|
| `memory-core` | Hippocampus | Long-term storage, recall, provenance, consolidation, forgetting | Cross-session, persistent |
| `context-governor` | Prefrontal cortex | Session working memory, windowing, attention denoising, budget control | Session-level, volatile |

### Key capabilities

1. **KV-cache-friendly static prefix** — leading `system` messages are left byte-for-byte untouched.
2. **Atomic tool chains + safe sliding window** — `assistant(tool_calls)` and its `tool` results are always kept or dropped together; at least the latest turn is retained.
3. **Tool-output pruner (`src/pruner.mjs`)** — strips ANSI escapes; folds consecutive duplicate lines into `[重复 N 行已折叠]`; folds identical historical `tool` content into `[同内容已由后续工具调用覆盖]`; when compressing long logs, keeps lines containing `Error` / `FAIL` / `Exception` / `AssertionError` / `✖` plus head/tail summaries.
4. **Three-stage hard token budget** — when `maxTotalTokens` (default `32000`) is exceeded, the proxy downgrades in order: **compress old tools → slim overlong current-turn tools → reduce retained turns (minimum 1)**; if still over, an emergency stage drops optional dynamic blocks, hard-compresses tools, keeps only the latest turn, and truncates as a last resort.
5. **Post-fix dynamic context** — rolling summaries and recalled memory blocks are inserted just before the last real `user` message, never into the static prefix; rolling summaries are injected only when history was actually folded.
6. **Zero-config session isolation** — when no explicit session id is supplied, a 12-hex SHA-256 fingerprint of client id + first `system` + first user turn produces `auto-<12hex>`, stable across turns and isolated across clients.
7. **Honest net-savings accounting** — `savedTokens = originalTokens - governedTokens`, allowed to be negative; never clamped to zero.
8. **No credential retention** — `Authorization` is borrowed in memory only; it is never parsed, logged, or persisted.

### Collaboration with memory-core

```text
OpenAI-compatible client (DSH / Cherry Studio / Open WebUI / SillyTavern / ...)
        │  Base URL → http://127.0.0.1:3740/v1
        ▼
┌──────────────── context-governor :3740 ────────────────┐
│  static prefix lock · sliding window · pruner · budget │
└───────────────┬───────────────────────────┬────────────┘
                │ OpenAI /v1/chat/completions│ public HTTP /api/v1/organ/*
                ▼                           ▼
          upstream model              memory-core (hippocampus)
                                           ├─ assemble_request
                                           ├─ recall
                                           └─ audit/traces/<trace_id>
```

#### `assemble_request`

Optionally call `POST {organUrl}/api/v1/organ/assemble_request` before forwarding:

```json
{ "session_id": "s-123", "turn": 7, "fidelity_budget": "balanced" }
```

Response consumption:

- `stable_prefix.content` becomes the leading `system` message, byte-for-byte unchanged;
- `cache_breakpoint_at` is 1-based; an Anthropic `cache_control: { type: "ephemeral" }` marker is attached to that message unless `--breakpoint-style none`;
- `mutable_suffix.content` is appended at the end as a `system` message and never enters the stable region;
- `trace_id` links the request to the memory-core audit trace.

On failure (non-2xx, timeout, network error, missing `trace_id`, missing `stable_prefix.content`) the proxy degrades to local windowing and raises explicit signals: stderr log, `x-cg-assemble: degraded`, and `x-cg-assemble-reason`. It never silently falls back to an independent rolling summary.

#### `recall` and audit traces

`POST {organUrl}/api/v1/organ/recall` fetches a compact long-term memory block. Failures record `latencyMs` / `status` / `reason`, visible in `/stats`, `/api/dashboard`, and stderr. If `trace_id` is present, `GET {organUrl}/api/v1/organ/audit/traces/<trace_id>` supplies the authoritative net saved tokens (negative allowed); otherwise local estimation is used and labeled through `savedSource`.

#### Boundary

`context-governor` does not import memory-core internals and does not touch `nodes.jsonl` or private memory directories. memory-core exposes capabilities only through the public organ HTTP contract. The two are linked by `trace_id` and never mutate each other's data.

### Quick start

Requires Node.js `>= 18.17.0` (CI uses Node 22). No runtime dependencies.

```powershell
git clone <repo-url>
Set-Location context-governor
npm test
node bin/context-governor.mjs --port 3740 --upstream http://127.0.0.1:3738/v1 --organ-url http://127.0.0.1:3737 --assemble-url http://127.0.0.1:3739/api/v1/organ/assemble_request --keep-turns 10 --max-recent-tokens 6000 --max-total-tokens 32000
```

Point any OpenAI-compatible client at `http://127.0.0.1:3740/v1`. Addresses and ports above are defaults and can all be overridden by flags or environment variables.

### CLI flags and environment variables

| Flag | Env | Default | Description |
|---|---|---|---|
| `--host` | `CG_HOST` | `127.0.0.1` | Bind address |
| `--port` | `CG_PORT` | `3740` | Proxy and dashboard port |
| `--upstream` | `CG_UPSTREAM` | `http://127.0.0.1:3739/v1` | Upstream OpenAI-compatible base URL |
| `--organ-url` / `--no-organ` | `CG_ORGAN_URL` | `http://127.0.0.1:3737` | memory-core organ base URL; `--no-organ` disables |
| `--assemble-url` / `--no-assemble` | `CG_ASSEMBLE_URL` | `http://127.0.0.1:3739/api/v1/organ/assemble_request` | Context assembly endpoint; `--no-assemble` disables |
| `--assemble-timeout` | `CG_ASSEMBLE_TIMEOUT_MS` | `800` | Assembly timeout in ms |
| `--fidelity-budget` | `CG_FIDELITY_BUDGET` | `balanced` | `essence` / `balanced` / `verbatim` |
| `--breakpoint-style` | `CG_BREAKPOINT_STYLE` | `anthropic` | `anthropic` / `none` |
| `--keep-turns` | `CG_KEEP_TURNS` | `10` | Number of recent user turns to keep |
| `--max-recent-tokens` | `CG_MAX_RECENT_TOKENS` | `6000` | Soft budget for the sliding window |
| `--max-total-tokens` | `CG_MAX_TOTAL_TOKENS` | `32000` | Hard global budget |
| `--state-dir` | `CG_STATE_DIR` | `state/sessions` | Session override state directory (gitignored) |

### Session identity

Explicit session identifiers are resolved in this order:

1. scoped paths: `/c/<client>/s/<session>/v1/...`, `/c/<client>/v1/...`, `/s/<session>/v1/...`
2. headers: `x-cg-session`, `x-fishmem-session`, `x-memorycore-session`, `x-session-id`, `x-conversation-id`, `x-thread-id`, `x-dsh-session`
3. body field: `body.user`
4. otherwise: automatic fingerprint `auto-<12hex>`

The client id is part of the fingerprint digest, so different sessions of one client stay stable while identical messages from different clients remain isolated.

### In-chat zero-token commands

- `/cg status` — show retained turns, hard budget, assembly status, and cumulative savings;
- `/cg keep 8` — override this session to keep the latest 8 turns;
- `/cg reset` — reset this session's rolling summary and overrides (does not touch memory-core).

Command parsing checks only the final non-empty line, tolerates generic bracket/speaker/`@` prefixes, and never triggers inside Markdown code fences.

### Response headers

- Tokens: `x-cg-original-tokens`, `x-cg-governed-tokens`, `x-cg-saved-tokens`, `x-cg-saved-pct`, `x-cg-saved-source`
- Budget: `x-cg-max-total-tokens`, `x-cg-budget-level`, `x-cg-budget-fallbacks`, `x-cg-budget-satisfied`, `x-cg-budget-dropped`
- Assembly: `x-cg-assemble`, `x-cg-assemble-reason`, `x-cg-trace-id`, `x-cg-breakpoint-index`, `x-cg-decisions`
- Window/pruner: `x-cg-dropped-messages`, `x-cg-pruned-tools`, `x-cg-deduped-tools`, `x-cg-sanitized-tools`, `x-cg-has-summary`
- Session: `x-cg-client`, `x-cg-session`, `x-cg-memory-hits`, `x-cg-ttft-ms`

Endpoints: `GET /health`, `GET /stats`, `GET /api/dashboard`, and the browser dashboard at `GET /`.

### MCP outlet (Antigravity)

Add the following to your MCP client's `mcp_config.json` (replace `<repo>` with your checkout path):

```json
{
  "mcpServers": {
    "context-governor": {
      "command": "node",
      "args": ["<repo>/bin/context-governor-mcp.mjs"],
      "env": {
        "CG_ORGAN_URL": "http://127.0.0.1:3737",
        "CG_PROXY_URL": "http://127.0.0.1:3740"
      }
    }
  }
}
```

Tools: `wm_checkpoint` (save a compact working-memory card), `wm_resume` (restore after compaction), and `wm_status` (inspect working memory and proxy stats).

### Invariants

1. Static prefixes stay byte-for-byte unchanged.
2. `assistant(tool_calls)` and `tool` messages are never split.
3. Rolling summaries are not injected when nothing was folded.
4. Net savings are reported honestly, including negative values.
5. Hard budget downgrades in three stages plus emergency, always protecting the static prefix.

### Security

- API keys and `Authorization` headers are never parsed, logged, or persisted.
- Runtime state, logs, backups, and local environment overrides are excluded via `.gitignore`.
- No telemetry and no outbound reporting.
- For public deployments, terminate TLS at a reverse proxy and add authentication.

### Tests

```powershell
npm test
```

Coverage includes window folding, tool-chain atomicity, pruner denoising/deduplication, three-stage and emergency budgets, assemble_request consumption and degradation, audit-trace net savings, session fingerprint isolation, MCP stdio, and cross-repo organ-contract golden cases.
