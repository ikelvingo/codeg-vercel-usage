# Vercel Usage

[English](README.md) | [简体中文](README.zh-CN.md)

A [Codeg](https://github.com/spacering-net/codeg) extension (`ikelvingo.vercel-usage`) that adds a **Vercel** card to Codeg's usage limits page, showing your Vercel account and plan, the AI Gateway credit balance and lifetime spend, and the Token Pass 5-hour window — the same figures the [AI Gateway dashboard](https://vercel.com/docs/ai-gateway/observability-and-spend/usage) shows.

## Requirements

To read Vercel usage, the extension needs **all** of the following:

| # | Requirement | Detail |
|---|---|---|
| 1 | **Codeg >= 0.56.0** | The extension uses the `contributes.usageSources` extension point. |
| 2 | **Node.js >= 20** | Extension runtime. |
| 3 | **A Vercel access token or an AI Gateway API key** | Either credential works; the access token also identifies the account. |
| 4 | **Codeg allowed to run code on this machine** | The extension runs in-process and reads local files. |

### Credential sources (by priority)

1. **The extension's `token` setting** — paste your token once in the extension's settings; Codeg stores it in the **system keychain** (or its owner-only per-extension secret file when no keyring exists), never shows it again, and only replacing it with a new value changes it. This is the recommended source.
2. Environment variables, first defined one wins (even **empty**, which is treated as explicitly signed out): `VERCEL_TOKEN`, `VERCEL_API_TOKEN`, `VERCEL_ACCESS_TOKEN`, `AI_GATEWAY_API_KEY`. Useful outside Codeg's env-filtered extension processes.
3. Neither available → the card shows nothing (no fake account, no error spam).

Beyond the two endpoints above, the extension reads only Codeg's own per-extension secret file (read-only) — no other local credential files.

An **AI Gateway API key** (`vck_…`) can only answer the credits side; the card then shows under the plain `Vercel` label without a plan. A **Vercel access token** answers both.

### Endpoints used

Bearer-authenticated calls with the one token:

- `GET https://api.vercel.com/v2/user` — account identity and plan.
- `GET https://ai-gateway.vercel.sh/v1/credits` — AI Gateway credits balance, lifetime spend, Token Pass credit and its 5-hour window.

### Privacy

- The token lives encrypted in the system keychain (or Codeg's owner-only secret store); it is **never logged, echoed or written anywhere else** by the extension; errors are reported as fixed categories only.
- Successful reads are cached for 60s (partial/temporary failures 15s) to avoid hammering the API.
- The extension only talks to `api.vercel.com` and `ai-gateway.vercel.sh`.

## Install

```sh
codeg-cli extension install <path-or-url> -y
```

## BrimDeck

A ready-to-paste BrimDeck quota script for the same data source lives in [`brimdeck-token-pass.js`](brimdeck-token-pass.js): paste it into the quota source's code box, put your key in the row's API-key field, and it shows the Token Pass 5-hour window and monthly allowance as progress bars (plus AI Gateway balance/lifetime spend).

## Develop

```sh
npm install
npm run build                       # dist/ is the installable package
codeg-cli extension validate dist
npm test
codeg-cli extension dev dist --no-follow
```

The acceptance contract lives in [ACCEPTANCE.md](ACCEPTANCE.md) (frozen §1–§7 + fault matrix).

## License

This project is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
