# vercel-usage 验收契约（Acceptance Contract）

> 本契约枚举全部输入域、故障注入与期望行为。review 仅核对契约条目与
> 通过判定，不再开放扩展新场景。契约随版本冻结，改动需先改本文件。

## 1. 凭证（resolveCredential / readToken）

| 输入 | 期望 |
|---|---|
| 扩展 secret 设置 `token`（OS keychain 存储，永不再回显，只能重新填入）非空且可作 header（可打印 ASCII） | 使用它，**优先于 env** |
| keychain 无值/值不可作 header | 先试宿主 dataDir 内 `settings-secrets.json`（format 1，`values.token`，路径只来自 `codeg.extension.dataDir`，内容永不进日志），再降级 env |
| secret 读取抛错（keychain 不可用） | 先试 secret 文件，再回退 env，debug 报 `keychain-error`，不死卡 |
| env `VERCEL_TOKEN` / `VERCEL_API_TOKEN` / `VERCEL_ACCESS_TOKEN` / `AI_GATEWAY_API_KEY`：按此顺序，**第一个已定义者**生效——非空可打印 ASCII 则 trim 后使用；trim 后仍含空白或控制字符 → null | 使用它 |
| env 已定义但为空（显式登出） | null，终局（不尝试其他 env） |
| 都没有 | null，卡片空白 |
| 不读其他任何本地文件（CLI auth 文件兜底已删除）；日志或错误输出 | 永不出现 token、fingerprint、URL、响应正文、异常原文 |

## 2. 读取与分类（fetchUsage）

共享一个 25s（测试可传 budgetMs）AbortSignal 贯穿两个并行请求：
`GET https://api.vercel.com/v2/user`（身份）与
`GET https://ai-gateway.vercel.sh/v1/credits`（余额）。分类仅限固定字符串：

| 情形 | 分类 |
|---|---|
| HTTP 非 2xx | `<端点>: HTTP <status>`（端点名：`user`、`gateway credits`） |
| 等响应头超时（signal.aborted） | `<端点>: timeout` |
| 读正文超时（json() 抛错且 signal.aborted） | `<端点>: timeout` |
| 读正文失败（非超时） | `<端点>: invalid response` |
| fetch 抛错（非超时） | `<端点>: network error` |

## 3. 业务有效性（HTTP 200）

| 响应 | 判定 |
|---|---|
| 两侧均失败（网络/超时/非 2xx/坏 JSON） | 不显示（account null） |
| 两侧均 401 | 不显示 + `credential rejected (HTTP 401)` |
| 身份侧 401 但 credits 可用（AI Gateway key 的正常形态） | 显示 credits 侧，label `Vercel`，plan null，保留 `user: HTTP 401` 告警 |
| 身份 200 但缺 `user` 或 `user.username/name` 均非非空 string | `user: unexpected identity shape`；credits 可用则仍显示（label `Vercel`），否则不显示 |
| `user.billing.plan` 为非空 string → PLAN_NAMES own-property 映射（hobby/pro/business/enterprise），否则 kebab-lowercase plain id（`[a-z][a-z0-9-]{0,63}`）→ `-` 转空格；其余（含 `__proto__`/`constructor`/大写/下划线）→ plan null（静默） | plan 命名 |
| credits：**没有任何一个**已知字段（`balance`、`total_used`、`token_pass`）为可解析形态 → `gateway credits: unexpected shape`；身份可用的部分照常显示 | — |
| `balance`/`total_used`：仅参与 credits 可用性判定（见上），**不再展示为余额条目** | — |
| `token_pass` 为 null 或缺失 → 无条目、无告警；提供但非 plain object → `gateway credits: unexpected token_pass shape`，其余字段照常解析 | — |
| `token_pass.remaining`：同 money 规则；`null`（读不到）→ 无条目、无告警 | — |
| 窗口顺序：`token-pass-window`（5 小时）在前，`token-pass-monthly` 在后 | 展示顺序 |
| 月度额度进度条 `token-pass-monthly`：月总额 = 5 × `window.limit`（窗口上限是月额度的 20%），无窗口（Plus）时按 $5 档取 5；usedPercent = (月总额 − remaining)/月总额，resetsAt = `token_pass.resets_at`，durationMins 43200；remaining > 月总额（Plus 单位/按比例折算）→ 无条目（不硬算百分比） | 月额度进度条 |
| `token_pass.window`：`used`/`limit` 均须有限正数 → 窗口 `token-pass-window`（usedPercent = used/limit，截断 0–100，durationMins 300，resetsAt 为 ISO 解析毫秒或 null）；Plus/无活跃窗口/零用量/畸形 → 无窗口、静默 | — |
| 金额展示保留两位小数；百分比一位小数 | — |

## 4. 缓存与并发（handler）

| 行为 | 期望 |
|---|---|
| 完整成功（account 有数据且 problems 空） | TTL 60s |
| 部分成功 / 已知失败 | TTL 15s |
| 同代并发 | 共享 in-flight，一次读取 |
| 凭证变化（含登出、A→B→A、A→登出→A） | generation+1；旧代次结果不缓存、不返回（返回空） |
| 凭证变化仅在 handler 观察时生效（无新请求不触发） | 允许（记录在案的模型限制） |
| 未登录 | 每次返回空，不缓存；警告 ≤ 1 条/60s |
| handler 永不 reject（含任意上游异常） | catch 后返回 `{accounts:[]}`；无 unhandled rejection |
| logger 抛错或返回被拒 Promise（含读路径的 `for…await logProblem`） | fail-closed：日志失败 ⇒ 该次读取整体失败 ⇒ 返回 `{accounts:[]}`（部分成功也不展示）；无 unhandled rejection；顶层 catch 对其再包一层 try/catch，不递归记录 |

## 5. 故障注入矩阵（验收时逐条复现）

1. user 坏 JSON 正文含 token → 日志仅 `user: invalid response`，credits 侧照常显示（label `Vercel`）
2. gateway 500 正文含 token → 日志仅 `gateway credits: HTTP 500`，身份侧照常显示
3. fetch 抛 `Error` 含 token+URL → 日志仅 `user: network error` / `gateway credits: network error`，不显示
4. `response.ok` getter 抛错 → 日志仅 `unexpected failure`，handler resolve
5. logger.warn 永久抛错 → handler resolve `{accounts:[]}`（部分成功也返回空），无 unhandled rejection
6. 正文挂起至 deadline → 双 `timeout`（而非 `invalid response`）；两个请求共享同一 signal 实例
7. credits `{ balance: "999.00", token_pass: 42 }` → 显示 999 余额，`unexpected token_pass shape`，15s TTL
8. A→B→A 三种乱序完成 + A→登出→A 两种 → 缓存恒为新代次结果

## 6. 测试固化要求（L3）

- 上述矩阵 1–8 均有仓库测试（handler 层断言 `host.logs`，而非仅 `problems`）。
- 空 env 测试带内存 auth 文件 mock 证明不回退。
- 预算测试断言两个请求共享同一 signal 实例；阈值断言仅在 14,999/15,000/59,999/60,000 边界做。
- 正文挂起用流式 Response 模拟。

## 7. 静态与发布

`tsc --noEmit` 0 错误；vitest 全绿；`validate` 通过；manifest capabilities 空；两处版本一致。
