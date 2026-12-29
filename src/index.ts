//! Vercel usage source for Codeg.
//!
//! Answers Codeg's `usageReport` request with the account, plan, AI Gateway
//! credit balance, lifetime spend and the Token Pass 5-hour window of the
//! signed-in Vercel user — read from the two documented endpoints with the
//! one credential: a Vercel access token (or an AI Gateway API key, which
//! can only answer the credits side), taken from the extension's secret
//! setting (system keychain) first and the environment second. The
//! identity read is
//! `GET https://api.vercel.com/v2/user`; the credits read is
//! `GET https://ai-gateway.vercel.sh/v1/credits`; both are
//! Bearer-authenticated with the same token.
//!
//! The behaviour this module guarantees is written down and enumerated in
//! `ACCEPTANCE.md` (credentials, classifications, business validity, cache
//! and concurrency, the fault-injection matrix). The tests hold every line
//! of it; nothing here is guaranteed that is not in that file.

import { defineExtension } from "@spacering-net/codeg-extension"
import type { ExtensionUsageAccount, UsageReportResult } from "@spacering-net/codeg-extension"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const DEFAULT_API_BASE = "https://api.vercel.com"
const DEFAULT_GATEWAY_BASE = "https://ai-gateway.vercel.sh"
/** One deadline for the whole read (user and credits in parallel). */
const READ_BUDGET_MS = 25_000
/** Cache a complete, successful read this long. */
const SUCCESS_TTL_MS = 60_000
/** Cache a partial or failed read this long, so the page can retry soon. */
const RETRY_TTL_MS = 15_000
/** At most one "no credential" warning per this long. */
const WARN_ONCE_MS = 60_000

/** Plan ids Vercel uses → display names. */
const PLAN_NAMES: Record<string, string> = {
  hobby: "Hobby",
  pro: "Pro",
  business: "Business",
  enterprise: "Enterprise",
}

function planName(planId: string): string | null {
  // Own properties only: a vendor string like "__proto__" must not reach
  // into Object.prototype and turn the plan into an object or a function.
  if (Object.hasOwn(PLAN_NAMES, planId)) return PLAN_NAMES[planId]
  // A new plan id shows readable as long as it is the plain kebab-lowercase
  // id shape Vercel uses; anything else (and the prototype-slot names, even
  // though nothing here indexes an object with them) shows as no plan.
  if (planId === "constructor" || planId === "prototype" || planId === "__proto__") return null
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(planId)) return null
  return planId.replace(/-/g, " ")
}

export interface Credential {
  token: string
  /** sha256 prefix of the token; cache key and log-safe identity. */
  fingerprint: string
}

/** Tokens are header values: after trimming, only printable ASCII survives. */
function toCredential(token: unknown): Credential | null {
  if (typeof token !== "string" || token.trim() === "") return null
  const trimmed = token.trim()
  // Forbid anything fetch would refuse or mangle: control characters,
  // whitespace, non-ASCII. Such a token can never authenticate anyway.
  if (!/^[\x21-\x7e]+$/.test(trimmed)) return null
  return {
    token: trimmed,
    fingerprint: createHash("sha256").update(trimmed).digest("hex").slice(0, 16),
  }
}

/**
 * The token from the environment; `null` when there is none. Env values
 * govern in this order, the first defined one wins — even an empty one:
 * the operator's explicit "no credential here" is final.
 *
 * `VERCEL_TOKEN`, then `VERCEL_API_TOKEN`, then `VERCEL_ACCESS_TOKEN`,
 * then `AI_GATEWAY_API_KEY`
 */
export function readToken(env: NodeJS.ProcessEnv = process.env): Credential | null {
  for (const name of ["VERCEL_TOKEN", "VERCEL_API_TOKEN", "VERCEL_ACCESS_TOKEN", "AI_GATEWAY_API_KEY"]) {
    const value = env[name]
    if (value !== undefined) return toCredential(value)
  }
  return null
}

/** The slice of the host API the credential resolution needs. */
export interface SecretStore {
  secrets: {
    get(params: { key: string }): Promise<{ value?: string | null }>
  }
}

/** The key of the extension's secret setting. */
const TOKEN_SETTING = "token"

/**
 * Where the answer came from: the keychain value, the extension's own
 * owner-only secret file (`keychain-file`, the host's fallback store when
 * no OS keyring exists), the environment, or nothing (`keychain-error`
 * separates a host keychain that threw from one that answered empty).
 */
export type CredentialSource = "keychain" | "keychain-file" | "keychain-error" | "env" | "none"

/**
 * Codeg's own secret store beside the keychain: the owner-only
 * `settings-secrets.json` in the extension's data dir, where the settings
 * UI writes a pasted secret when no OS keyring exists. On keyring-less
 * hosts `secrets/get` answers empty while the file holds the value, so
 * this file — whose path only ever comes from the host — is read when the
 * keychain side has no answer. Its contents never reach a log.
 */
function readSecretFile(path: string | null | undefined): Credential | null {
  if (!path) return null
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { format?: unknown; values?: unknown }
    if (parsed?.format !== 1 || !isPlainObject(parsed.values)) return null
    return toCredential(parsed.values[TOKEN_SETTING])
  } catch {
    return null // absent, unreadable or not this format: no credential here
  }
}

export async function resolveCredential(
  store: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
  onSource?: (source: CredentialSource) => unknown,
  secretFile?: string | null,
): Promise<Credential | null> {
  // Diagnostics are best-effort: a callback that answers a rejected
  // promise must not leave an unhandled rejection behind the read.
  const report = (source: CredentialSource): void => {
    try {
      const returned = onSource?.(source)
      if (typeof (returned as { then?: unknown } | undefined)?.then === "function") {
        void (returned as Promise<unknown>).then(undefined, () => undefined)
      }
    } catch {
      // Diagnostics are best-effort: a throwing callback stays silent.
    }
  }
  let stored: string | null | undefined
  let keychainError = false
  try {
    stored = (await store.secrets.get({ key: TOKEN_SETTING })).value
  } catch {
    keychainError = true // the host keychain itself failed: report that
    stored = undefined // and let the file and the environment decide
  }
  if (typeof stored === "string") {
    const credential = toCredential(stored)
    if (credential) {
      report("keychain")
      return credential
    }
    // The keychain answered with an unusable value: that is the user's
    // explicit configuration, so only the lower rungs decide — the file
    // stays out until the keychain itself had no answer at all.
    const fromEnv = readToken(env)
    report(fromEnv ? "env" : "none")
    return fromEnv
  }
  const fromFile = readSecretFile(secretFile)
  if (fromFile) {
    report("keychain-file")
    return fromFile
  }
  if (keychainError) {
    report("keychain-error")
    return readToken(env)
  }
  const fromEnv = readToken(env)
  report(fromEnv ? "env" : "none")
  return fromEnv
}

/** Why one read failed; the log shows the classification, never a message. */
type FailureKind = "http" | "network" | "timeout" | "invalid"

type Outcome<T> = { ok: true; value: T } | { ok: false; status: number | null; kind: FailureKind }

/**
 * One GET that answers with a parsed body or a fixed classification: the
 * network error's own message and any response body stay out of the log.
 * The whole read shares one deadline: waiting for headers and reading the
 * body can each run out of it, and both are a timeout then.
 */
async function getJson(url: string, token: string, signal: AbortSignal): Promise<Outcome<unknown>> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      // A redirect must never carry the Bearer off the two pinned hosts:
      // any 3xx response makes fetch reject, classified as a network error.
      redirect: "error",
      signal,
    })
  } catch {
    // The deadline is the only thing we know went wrong with an aborted
    // read; any other throw is a network failure. No message is kept.
    return { ok: false, status: null, kind: signal.aborted ? "timeout" : "network" }
  }
  if (!response.ok) return { ok: false, status: response.status, kind: "http" }
  try {
    return { ok: true, value: await response.json() }
  } catch {
    // Reading the body can also run out of the shared deadline.
    return { ok: false, status: null, kind: signal.aborted ? "timeout" : "invalid" }
  }
}

function classification(endpoint: string, outcome: Outcome<unknown>): string {
  if (outcome.ok) return `${endpoint}: ok`
  switch (outcome.kind) {
    case "http":
      return `${endpoint}: HTTP ${outcome.status}`
    case "timeout":
      return `${endpoint}: timeout`
    case "invalid":
      return `${endpoint}: invalid response`
    case "network":
      return `${endpoint}: network error`
  }
}

function accountName(user: Record<string, unknown> | undefined): string | null {
  for (const field of ["username", "name"] as const) {
    const value = user?.[field]
    if (typeof value === "string" && value.trim() !== "") return value
  }
  return null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * A money figure the API sends as a decimal string (`"95.50"`) or a
 * number; anything else is no figure. Rejects the exotic number forms
 * (`"1e3"`, `"0x10"`, `Infinity`, `NaN`) the API never sends.
 */
function decimal(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value)) return Number.parseFloat(value)
  return null
}

function isoMs(value: unknown): number | null {
  if (typeof value !== "string") return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** A credits body a usable account can be read from. */
function creditsUsable(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  const money = (field: unknown): boolean =>
    typeof field === "number" || (typeof field === "string" && decimal(field) !== null)
  // At least one known section must be there in a parseable form.
  return money(value.balance) || money(value.total_used) || value.token_pass !== undefined
}

/** A percent the page shows with one decimal, clamped to 0–100. */
function round1(percent: number): number {
  return Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10
}

/** A money figure the page shows with two decimals. */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * One read of both endpoints, turned into Codeg's usage figures. The two
 * sides are independent: an AI Gateway API key cannot answer the user
 * read (HTTP 401), and an access token with no gateway access cannot
 * answer the credits read, so a read that succeeded on one side alone
 * still shows its side. Returns the account on a read good enough to
 * show, or `null` when there is nothing to show (dead credential,
 * unreachable, unexpected shape) — showing nothing beats showing the
 * wrong account. `problems` carries fixed classifications for the log,
 * never a vendor message.
 */
export async function fetchUsage(
  credential: Credential,
  apiBase: string = DEFAULT_API_BASE,
  gatewayBase: string = DEFAULT_GATEWAY_BASE,
  budgetMs: number = READ_BUDGET_MS,
): Promise<{ account: ExtensionUsageAccount | null; problems: string[] }> {
  const deadline = AbortSignal.timeout(budgetMs)
  const windows: NonNullable<ExtensionUsageAccount["windows"]> = []
  const balances: NonNullable<ExtensionUsageAccount["balances"]> = []
  const problems: string[] = []

  const [identity, credits] = await Promise.all([
    getJson(`${apiBase}/v2/user`, credential.token, deadline),
    getJson(`${gatewayBase}/v1/credits`, credential.token, deadline),
  ])
  if (!identity.ok) problems.push(classification("user", identity))
  if (!credits.ok) problems.push(classification("gateway credits", credits))

  // A credential both services reject is known from two 401s: show nothing.
  const rejected = (outcome: Outcome<unknown>): boolean =>
    !outcome.ok && outcome.kind === "http" && outcome.status === 401
  if (rejected(identity) && rejected(credits)) {
    problems.push("credential rejected (HTTP 401)")
    return { account: null, problems }
  }
  if (!identity.ok && !credits.ok) return { account: null, problems }

  let label = "Vercel"
  let plan: string | null = null
  let identityUsable = false
  if (identity.ok) {
    const body = isPlainObject(identity.value) ? identity.value : undefined
    const user = isPlainObject(body?.user) ? body.user : undefined
    const name = accountName(user)
    if (name === null) {
      problems.push("user: unexpected identity shape")
    } else {
      label = name
      identityUsable = true
    }
    const billing = isPlainObject(user?.billing) ? user.billing : undefined
    if (typeof billing?.plan === "string" && billing.plan !== "") plan = planName(billing.plan)
  }
  // A 401 on api.vercel.com beside a live credits read is expected for an
  // AI Gateway API key; it stays the fixed warning above, and the credits
  // side shows under the plain "Vercel" label.

  const creditsOk = credits.ok && isPlainObject(credits.value) && creditsUsable(credits.value)
  if (credits.ok && !creditsOk) problems.push("gateway credits: unexpected shape")
  if (creditsOk) {
    const body = credits.value as Record<string, unknown> // narrowed by creditsUsable above
    const balance = decimal(body.balance)
    if (balance !== null && balance >= 0) {
      balances.push({
        id: "ai-gateway-credits",
        label: "AI Gateway credits",
        unit: "USD",
        remaining: round2(balance),
        used: null,
        limit: null,
      })
    }
    const spent = decimal(body.total_used)
    if (spent !== null && spent >= 0) {
      balances.push({
        id: "ai-gateway-spent",
        label: "AI Gateway lifetime spend",
        unit: "USD",
        remaining: null,
        used: round2(spent),
        limit: null,
      })
    }
    const pass = body.token_pass
    if (pass !== undefined && pass !== null) {
      if (!isPlainObject(pass)) {
        problems.push("gateway credits: unexpected token_pass shape")
      } else {
        const remaining = decimal(pass.remaining)
        // `remaining: null` means the pass balance is momentarily
        // unreadable: no entry, and no warning for a state Vercel sends.
        if (remaining !== null && remaining >= 0) {
          balances.push({
            id: "token-pass-credits",
            label: "Token Pass credits",
            unit: "USD",
            remaining: round2(remaining),
            used: null,
            limit: null,
          })
        }
        const window = isPlainObject(pass.window) ? pass.window : undefined
        const used = decimal(window?.used)
        const limit = decimal(window?.limit)
        // Only a live 5-hour window shows ($5 pass); Plus and no active
        // window have none.
        if (used !== null && used > 0 && limit !== null && limit > 0) {
          windows.push({
            id: "token-pass-window",
            label: "Token Pass 5 hours",
            usedPercent: round1((used / limit) * 100),
            resetsAt: isoMs(window?.resets_at),
            durationMins: 300,
          })
        }
      }
    }
  }

  const show = identityUsable || creditsOk
  if (!show) return { account: null, problems }
  return { account: { id: "vercel", label, plan, windows, balances }, problems }
}

interface CacheEntry {
  result: UsageReportResult
  /** The credential fingerprint the result was read with. */
  fingerprint: string
  /** The credential generation the result was read in. */
  generation: number
  readAt: number
  ttlMs: number
}

export interface UsageHandlerDeps {
  /** Where the credential comes from (defaults to `resolveCredential` over the host). */
  readCredential?: () => Credential | null | Promise<Credential | null>
  /** One read (defaults to `fetchUsage`). */
  read?: typeof fetchUsage
  /**
   * Where a classification goes. Logging is fail-closed by contract: a
   * logger that throws fails the whole read (ACCEPTANCE.md §4).
   */
  log?: (problem: string) => void
}

/**
 * The `usageReport` handler, as a factory so the tests can inject the
 * credential source and a logger that fails. Its guarantees (ACCEPTANCE.md
 * §4): one shared in-flight read per credential generation; a credential
 * change observed by the handler invalidates the cache and detaches every
 * older read; the handler never rejects, and a failing logger fails the
 * whole report (fail-closed: ACCEPTANCE.md §4).
 */
export function createUsageReportHandler(deps: UsageHandlerDeps = {}): () => Promise<UsageReportResult> {
  // Without an injected source the environment decides (the extension
  // itself wires the keychain-aware resolution over the host API).
  const readCredential: UsageHandlerDeps["readCredential"] = deps.readCredential ?? (() => readToken())
  const readUsage = deps.read ?? fetchUsage
  // Logging is fail-closed: a logger that throws fails the whole report —
  // the handler then answers an empty account list. A log must never be
  // silently lost, and a broken logger must never be hidden.
  // Awaited so a logger that throws — or answers a rejected promise —
  // fails this read instead of leaving an unhandled rejection behind.
  const logProblem = async (problem: string): Promise<void> => {
    await deps.log?.(problem)
  }

  // Credential identity: every observed change (sign-out, sign-in, switch)
  // starts a new generation, which at once drops the cache and detaches
  // every read from an older generation — their results are then never
  // cached and never returned.
  let generation = 0
  let observedFingerprint: string | null = null
  let cache: CacheEntry | null = null
  /** The shared in-flight read of the current generation. */
  let inflight: { fingerprint: string; generation: number; promise: Promise<CacheEntry> } | null = null
  let lastNoCredentialWarnAt = 0

  const read = (credential: Credential, atGeneration: number): Promise<CacheEntry> => {
    const existing = inflight
    if (existing && existing.fingerprint === credential.fingerprint && existing.generation === atGeneration) {
      return existing.promise
    }
    const promise = (async (): Promise<CacheEntry> => {
      let account: ExtensionUsageAccount | null
      let problems: string[]
      try {
        ;({ account, problems } = await readUsage(credential))
      } catch {
        // The handler must not throw, and the log must not carry a vendor
        // or runtime message: a fixed classification only.
        account = null
        problems = ["unexpected failure"]
      }
      const complete = account !== null && problems.length === 0
      for (const problem of problems) await logProblem(problem)
      return account === null
        ? { result: { accounts: [] }, fingerprint: credential.fingerprint, generation: atGeneration, readAt: Date.now(), ttlMs: RETRY_TTL_MS }
        : {
            result: { accounts: [account] },
            fingerprint: credential.fingerprint,
            generation: atGeneration,
            readAt: Date.now(),
            ttlMs: complete ? SUCCESS_TTL_MS : RETRY_TTL_MS,
          }
    })()
    inflight = { fingerprint: credential.fingerprint, generation: atGeneration, promise }
    // Detach the slot once this read settles, without letting the cleanup
    // itself produce an unhandled rejection.
    const cleanup = (): void => {
      if (inflight?.promise === promise) inflight = null
    }
    promise.then(cleanup, cleanup)
    return promise
  }

  return async (): Promise<UsageReportResult> => {
    try {
      const credential = await readCredential()
      const fingerprint = credential?.fingerprint ?? "no-credential"
      // A credential change invalidates everything older at once.
      if (fingerprint !== observedFingerprint) {
        generation += 1
        observedFingerprint = fingerprint
        cache = null
        inflight = null
      }

      if (credential === null) {
        // Never cached (a sign-in must show at once), but the warning is
        // throttled so the page cannot spam the log.
        if (Date.now() - lastNoCredentialWarnAt >= WARN_ONCE_MS) {
          lastNoCredentialWarnAt = Date.now()
          await logProblem("no Vercel credential")
        }
        return { accounts: [] }
      }

      const usable =
        cache !== null &&
        cache.fingerprint === fingerprint &&
        cache.generation === generation &&
        Date.now() - cache.readAt < cache.ttlMs
      if (usable && cache) return cache.result

      const entry = await read(credential, generation)
      // A read that finished in an older generation (or whose credential
      // changed while it ran) is dropped, never cached, never returned.
      if (entry.generation !== generation || entry.fingerprint !== fingerprint) {
        return { accounts: [] }
      }
      cache = entry
      return entry.result
    } catch {
      // The handler's last line of defence: an empty report, so no
      // unexpected error can reach the log or end the extension process.
      // (Even the logger may be the thing that failed.)
      try {
        await logProblem("unexpected failure")
      } catch {
        // A broken logger stays silent; the report is empty either way.
      }
      return { accounts: [] }
    }
  }
}

export default defineExtension({
  activate(codeg) {
    const handler = createUsageReportHandler({
      readCredential: () =>
        resolveCredential(
          codeg,
          process.env,
          (source) => codeg.log.debug(`credential source: ${source}`),
          // Only the host-provided data dir is ever consulted (guardrail S2).
          typeof codeg.extension.dataDir === "string" ? join(codeg.extension.dataDir, "settings-secrets.json") : undefined,
        ),
      log: (problem) => codeg.log.warn(`usageReport: ${problem}`),
    })
    codeg.contrib.handle("usageReport", "vercel", handler)
  },
})
