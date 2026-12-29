# Vercel Usage

[English](README.md) | [简体中文](README.zh-CN.md)

一个 [Codeg](https://github.com/spacering-net/codeg) 扩展（`ikelvingo.vercel-usage`），在 Codeg 用量限额页添加一张 **Vercel** 卡片：显示 Vercel 账号与套餐、AI Gateway 余额与累计消费、Token Pass 5 小时窗口——与 [AI Gateway 控制台](https://vercel.com/docs/ai-gateway/observability-and-spend/usage)相同的数字。

## 要求

| # | 要求 | 说明 |
|---|---|---|
| 1 | **Codeg >= 0.56.0** | 使用 `contributes.usageSources` 扩展点。 |
| 2 | **Node.js >= 20** | 扩展运行时。 |
| 3 | **Vercel access token 或 AI Gateway API key** | 两者皆可；access token 额外能识别账号。 |
| 4 | **Codeg 被允许在本机运行代码** | 扩展进程内运行并读取本地文件。 |

### 凭证来源（按优先级）

1. **扩展的 `token` 设置**——在扩展设置里粘贴一次 token 即可；Codeg 存入**系统密钥链**（无 keyring 时存其 owner-only 每扩展 secret 文件），永不再回显，只能重新填入更换。推荐来源。
2. 环境变量，按顺序取**第一个已定义者**（即使为**空**，视为显式登出）：`VERCEL_TOKEN`、`VERCEL_API_TOKEN`、`VERCEL_ACCESS_TOKEN`、`AI_GATEWAY_API_KEY`。适用于不被 Codeg 过滤 env 的环境。
3. 都没有 → 卡片不显示（不造假账号、不刷错误）。

除上述两个端点外，扩展只读取 Codeg 自身的每扩展 secret 文件（只读）——不读其他本地凭证文件。

**AI Gateway API key**（`vck_…`）只能答 credits 侧；卡片以纯 `Vercel` 标签显示、无套餐。**Vercel access token** 两侧都答。

### 使用的端点

同一个 token 的 Bearer 请求：

- `GET https://api.vercel.com/v2/user` — 账号身份与套餐。
- `GET https://ai-gateway.vercel.sh/v1/credits` — AI Gateway 余额、累计消费、Token Pass 额度及其 5 小时窗口。

### 隐私

- token 加密存于系统密钥链（或 Codeg 的 owner-only 秘密存储）；扩展**永不落日志、永不回显、不另写盘**；错误只报固定分类。
- 成功读取缓存 60s（部分/临时失败 15s），避免打爆 API。
- 扩展只访问 `api.vercel.com` 与 `ai-gateway.vercel.sh`。

## 安装

```sh
codeg-cli extension install <path-or-url> -y
```

## BrimDeck

同一数据源的 BrimDeck 配额脚本见 [`brimdeck-token-pass.js`](brimdeck-token-pass.js)：粘进配额来源的代码框，密钥填在该行的 API 密钥栏，即可以进度条显示 Token Pass 5 小时窗口与月度额度（另含 AI Gateway 余额/累计消费）。

## 开发

```sh
npm install
npm run build                       # dist/ 即可安装的包
codeg-cli extension validate dist
npm test
codeg-cli extension dev dist --no-follow
```

验收契约见 [ACCEPTANCE.md](ACCEPTANCE.md)（冻结 §1–§7 + 故障矩阵）。

## 许可

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。
