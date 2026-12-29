# vercel-usage 安全护栏标准（Security Guardrail, frozen）
>
> 修订记录：v1.0（初版）；v1.1 —— S1 枚举补入 `unexpected failure`（文档
> 缺口，代码本就是固定字符串）；S3 明确 `redirect: "error"`（审查发现
> fetch 默认 follow，Bearer 可被重定向带离源站）；v1.2 —— S1/S10 增补诊断
> 日志 `credential source: keychain|env|none`（debug 级、每次调用一条、
> 只报来源不报值），用于定位凭证解析问题；v1.3 —— S1/S10 增补
> `credential source: keychain-error`（debug 级，区分宿主 keychain 抛错与
> 空值，仅报来源不报值）；v1.4 —— S2 增加唯一文件读取例外
> `<dataDir>/settings-secrets.json`（宿主 keyring-less 桌面下
> `secrets/get` 回空，Codeg 把 UI 粘贴值存进自身 0600 owner-only secret
> 文件——SDK 文档化的存储形态），S1/S10 增补来源标签 `keychain-file`；
> v1.5 —— S2 收紧：keychain **已作答但值不可用**时不再读 secret 文件（只
> 降级 env）；S6 明确 logger 抛错或返回被拒 Promise 均须被 await，无
> unhandled rejection；S8 允许清单同步 v1.4 的 `node:fs`/`node:path` 与
> SDK 自身引入的 node 内建模块（如 `node:async_hooks`）；v1.6 —— S6/S10
> 明确 `onSource` 诊断回调为 best-effort：其返回的被拒 Promise 被就地吞
> 掉，永不产生 unhandled rejection；v1.7 —— 展示变更：余额条目
> （balance/total_used/remaining 的 USD 列表）移除，改为月度额度进度条
> （月总额 = 5 × window.limit，剩余超总额不显示）——S5 收窄规则不变，
> 仅输出形态变化。

> 本文件是本项目安全审查的**唯一边界**：review 只核对 S1–S10 的符合性，
> 每项判定 PASS / FAIL 并给出 file:line 证据。禁止在未先修订本文件（新增
> 条目并注明版本）的情况下报告条目之外的新问题类别；修复后复审只复验
> FAIL 项。契约随版本冻结，改动需先改本文件。

## S1 秘密不出现在任何输出
token 永不进入日志、错误、异常文案、URL、缓存键；日志只允许固定分类
字符串（`HTTP <status>` / `timeout` / `network error` / `invalid response`
/ `unexpected shape` / `unexpected identity shape` / `unexpected token_pass
shape` / `credential rejected (HTTP 401)` / `no Vercel credential` /
`unexpected failure` / `credential source: keychain` / `credential source:
keychain-file` / `credential source: env` / `credential source: none` /
`credential source: keychain-error`
——诊断组为 debug 级，每次 handler 调用至多一条，仅报来源，永不携带值）。
fingerprint 同样不得出现在日志。失败响应正文与 fetch 异常 message 必须
被吞掉（catch 不留引用）。

## S2 秘密来源与去向封闭
凭证只来自三个地方，按序：
1. `codeg.secrets.get({ key: "token" })`（OS keychain）
2. 宿主 `codeg.extension.dataDir` 内的 `settings-secrets.json`（Codeg 扩展
   自身的 secret 存储，0600 owner-only——SDK 文档化的 "owner-only file"
   形态；仅当 1 回空/抛错时读取；路径必须来自宿主，禁止硬编码或越出
   dataDir；文件内容永不进日志）
3. `process.env`（`VERCEL_TOKEN`/`VERCEL_API_TOKEN`/`VERCEL_ACCESS_TOKEN`/
   `AI_GATEWAY_API_KEY`）

进程**不写任何本地文件**（第 2 项只读）；除该文件外不读其他本地文件；
不调用 `storage/*`、`settings/get`、`clipboard`、通知、遥测；无任何持久化
（缓存仅进程内存，随进程消亡）。

## S3 网络面封闭
仅两个常量端点：`https://api.vercel.com/v2/user` 与
`https://ai-gateway.vercel.sh/v1/credits`，均为 GET；base 之外 URL 部分只
能是这两个固定路径（无查询参数拼接用户输入）。请求头固定
`accept: application/json` 与 `authorization: Bearer <token>`；
`redirect: "error"`——拒绝跟随任何重定向（响应 3xx 即抛错，归入
`network error` 分类）。每个 read 共享一个 25s AbortSignal。

## S4 无代码执行面
无 `eval` / `new Function` / `child_process` / 动态 `import()` / WebSocket
/ 二进制下载。扩展进程仅注册 `usageReport` contrib 并发起 S3 的 fetch。

## S5 外部输入全量收窄
HTTP 响应体一律按 `unknown` 处理，仅经 `isPlainObject`/`typeof`/
白名单正则收窄后取值；金额字符串仅接受 `^\d+(\.\d+)?$`；plan id 仅
`[a-z][a-z0-9-]{0,63}`（黑名单含 `__proto__`/`constructor`/`prototype`，
且映射用 `Object.hasOwn`，无 prototype 污染面）；ISO 时间仅 `Date.parse`
接受且校验有限值；不存在对响应字段的直接属性信任链。

## S6 失败封闭
`usageReport` handler 永不 reject：注入 read 抛错、上游任意异常、logger
抛错均收敛为 `{ accounts: [] }` 或固定分类日志；不存在 unhandled
rejection 路径（清理回调经 `.then(ok, err)` 双挂）。

## S7 manifest 权限最小化
`capabilities` 为空数组；`contributes` 仅 `settings`（单 secret 字段）与
`usageSources`；无 hooks/events/tools/mcp/commands/statusBar/panels；
`codeg` >=0.56.0；运行时 `node >=20`，main 指向 bundle。

## S8 构建产物封闭
`dist/` 仅含 manifest、README、`dist/index.js`（CommonJS bundle）、
`package.json`（name/version/files）；bundle 无第三方运行时依赖（仅
`@spacering-net/codeg-extension` 注入的宿主 API 与 node 内建模块
`node:crypto`、`node:fs`、`node:path`（S2 文件读取所需）及 SDK 自身引入的
node 内建模块，如 `node:async_hooks`）；
无 postinstall、无额外可执行文件。

## S9 凭证生命周期
凭证在每次 handler 调用时即时解析（keychain → env），不缓存 token 本体；
credential 变更触发 generation 失效，旧代次结果不缓存不返回；fingerprint
（sha256 前 16 hex）仅作内存缓存键与代次比较，不出进程。

## S10 日志通道唯一
全进程仅两条日志路径：`codeg.log.warn("usageReport: <fixed>")` 与
`codeg.log.debug("credential source: <keychain|keychain-file|env|none|
keychain-error>")`（诊断，每次调用至多一条，best-effort：回调返回的被拒 Promise 被吞）；
测试以 `host.logs` 断言日志
不含 token/URL/正文（验收矩阵 §5）。
