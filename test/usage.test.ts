// Tests hold every line of ACCEPTANCE.md. Grouped the same way the
// contract is: credentials (§1), reads and classifications (§2–§3), cache
// and concurrency (§4), the fault-injection matrix (§5), and the
// test-hardening requirements (§6).

import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import extension, { createUsageReportHandler, fetchUsage, readToken, resolveCredential } from "../src/index.js"
import type { Credential, SecretStore, UsageHandlerDeps } from "../src/index.js"
import type { ExtensionUsageAccount, UsageReportResult } from "@spacering-net/codeg-extension"
import { createTestHost } from "@spacering-net/codeg-extension/testing"

const TOKEN_A = "vercel-token-aaaaaaaa"
const TOKEN_B = "vercel-token-bbbbbbbb"

const USER = {
  user: {
    id: "u1",
    username: "jdoe",
    name: "John Doe",
    email: "me@example.com",
    billing: { plan: "pro" },
  },
}

const CREDITS = {
  balance: "95.50",
  total_used: "4.50",
  token_pass: {
    remaining: "12.34",
    resets_at: "2026-12-01T00:00:00.000Z",
    window: {
      limit: "4.00",
      used: "1.25",
      started_at: "2026-11-15T12:00:00.000Z",
      resets_at: "2026-11-15T17:00:00.000Z",
    },
  },
}

const PASS_RESET_MS = Date.parse("2026-12-01T00:00:00.000Z")
const WINDOW_RESET_MS = Date.parse("2026-11-15T17:00:00.000Z")

type Hit = { status?: number; body?: unknown; raw?: string } | null
type Route = (url: URL, auth: string | undefined) => Hit | Promise<Hit>

function stubFetch(route: Route) {
  const calls: { url: string; auth: string | undefined; signal?: AbortSignal; redirect?: string }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: string }) => {
      const parsed = new URL(String(url))
      const auth = init?.headers?.authorization
      calls.push({ url: parsed.pathname + parsed.search, auth, signal: init?.signal, redirect: init?.redirect })
      const hit = await route(parsed, auth)
      if (!hit) return new Response("", { status: 404 })
      // redirect: "error" is what real fetch does: a 3xx rejects the call.
      const status = hit.status ?? 200
      if (init?.redirect === "error" && status >= 300 && status < 400) {
        throw new Error("fetch refused to follow the redirect")
      }
      if (hit.raw !== undefined) return new Response(hit.raw, { status })
      return new Response(JSON.stringify(hit.body ?? {}), { status })
    }),
  )
  return calls
}

function okRoutes(user: Record<string, unknown> = USER): Route {
  return (url) => {
    if (url.pathname === "/v2/user") return { body: user }
    if (url.pathname === "/v1/credits") return { body: CREDITS }
    return null
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** A credential as the module itself builds it: real sha256 fingerprint. */
const credential = (token: string): Credential => ({
  token,
  fingerprint: createHash("sha256").update(token).digest("hex").slice(0, 16),
})

/** Writes a Codeg-style owner-only secret file and answers its path. */
function writeSecretFile(token: string): string {
  const dir = mkdtempSync(join(tmpdir(), "vercel-usage-test-"))
  const file = join(dir, "settings-secrets.json")
  writeFileSync(file, JSON.stringify({ format: 1, values: { token } }), { mode: 0o600 })
  return file
}

function writeRaw(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "vercel-usage-test-"))
  const file = join(dir, "settings-secrets.json")
  writeFileSync(file, body, { mode: 0o600 })
  return file
}

const ENV_NAMES = ["VERCEL_TOKEN", "VERCEL_API_TOKEN", "VERCEL_ACCESS_TOKEN", "AI_GATEWAY_API_KEY"] as const

/** Runs with the named env vars absent (this machine exports some of them), restoring afterwards. */
function withoutEnv<T>(names: readonly string[], run: () => T): T {
  const saved = names.map((name) => [name, process.env[name]] as const)
  for (const name of names) delete process.env[name]
  try {
    return run()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

async function load() {
  const host = createTestHost({ grantedCapabilities: [] })
  await host.load(extension)
  return host
}

// §1 credentials -----------------------------------------------------------

describe("readToken (contract §1)", () => {
  beforeEach(() => {
    vi.stubEnv("VERCEL_TOKEN", TOKEN_A)
  })

  it("takes the env token first and fingerprints it without revealing it", () => {
    const found = readToken()
    expect(found?.token).toBe(TOKEN_A)
    expect(found?.fingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(found?.fingerprint).not.toContain(TOKEN_A)
  })

  it.each(["", "   ", "bad token\nwith newline", "tabbed\ttoken"])(
    "refuses an env token that cannot go in a header: %j",
    (bad) => {
      vi.stubEnv("VERCEL_TOKEN", bad)
      expect(readToken()).toBeNull()
    },
  )

  it("treats an empty VERCEL_TOKEN as explicitly signed out (§6)", () => {
    vi.stubEnv("VERCEL_TOKEN", "")
    expect(readToken()).toBeNull()
  })

  it("takes AI_GATEWAY_API_KEY when no Vercel env is defined", () => {
    vi.unstubAllEnvs()
    withoutEnv(ENV_NAMES, () => {
      process.env.AI_GATEWAY_API_KEY = "vck_gatewaykey"
      expect(readToken()?.token).toBe("vck_gatewaykey")
    })
  })

  it("an empty AI_GATEWAY_API_KEY governs too (§6)", () => {
    vi.unstubAllEnvs()
    withoutEnv(ENV_NAMES, () => {
      process.env.AI_GATEWAY_API_KEY = ""
      expect(readToken()).toBeNull()
    })
  })

  it("treats a trailing-newline env token as trimmed (§1 boundary, L2)", () => {
    vi.stubEnv("VERCEL_TOKEN", `${TOKEN_A}\n`)
    expect(readToken()?.token).toBe(TOKEN_A)
  })
})

// §1 secrets: the keychain setting governs the environment ------------------

function storeWith(secret: string | null | undefined, fail = false): SecretStore {
  return {
    secrets: {
      get: async ({ key }) => {
        if (fail) throw new Error("keychain unavailable")
        if (secret === undefined || secret === null) return {}
        return { value: secret }
      },
    },
  }
}

describe("resolveCredential (contract §1)", () => {
  beforeEach(() => {
    vi.stubEnv("VERCEL_TOKEN", TOKEN_A)
  })

  it("takes the keychain secret first", async () => {
    await expect(resolveCredential(storeWith(TOKEN_B))).resolves.toEqual(credential(TOKEN_B))
  })

  it("falls back to the environment when no secret is stored", async () => {
    await expect(resolveCredential(storeWith(undefined))).resolves.toEqual(credential(TOKEN_A))
    await expect(resolveCredential(storeWith(null))).resolves.toEqual(credential(TOKEN_A))
  })

  it("a stored secret that cannot go in a header falls back to the environment", async () => {
    await expect(resolveCredential(storeWith("   "))).resolves.toEqual(credential(TOKEN_A))
    await expect(resolveCredential(storeWith("bad\nvalue"))).resolves.toEqual(credential(TOKEN_A))
  })

  it("a keychain error falls back to the environment instead of dead-ending", async () => {
    await expect(resolveCredential(storeWith(TOKEN_B, true))).resolves.toEqual(credential(TOKEN_A))
  })

  it("a stored-but-unusable keychain answer governs: the file stays out (§2, review v1.5)", async () => {
    const seen: string[] = []
    const track = (source: string): void => {
      seen.push(source)
    }
    vi.stubEnv("VERCEL_TOKEN", "")
    const file = writeSecretFile(TOKEN_B) // a perfectly good file that must NOT be consulted
    try {
      await expect(resolveCredential(storeWith("   "), undefined, track, file)).resolves.toBeNull()
      expect(seen).toEqual(["none"])
    } finally {
      rmSync(file)
    }
  })

  it("a throwing onSource stays silent and never breaks the read (review v1.6)", async () => {
    const file = writeSecretFile(TOKEN_B)
    try {
      await expect(
        resolveCredential(storeWith(undefined), undefined, () => { throw new Error("diagnostics exploded") }, file),
      ).resolves.toEqual(credential(TOKEN_B))
    } finally {
      rmSync(file)
    }
  })

  it("a rejected onSource promise never becomes an unhandled rejection (review v1.6)", async () => {
    vi.useRealTimers()
    const rejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    const file = writeSecretFile(TOKEN_B)
    try {
      await resolveCredential(storeWith(undefined), undefined, () => Promise.reject(new Error("diagnostics lost")), file)
      await new Promise((resolve) => setImmediate(resolve))
      expect(rejections).toEqual([])
    } finally {
      rmSync(file)
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("a keychain error is reported as its own source", async () => {
    const seen: string[] = []
    const track = (source: string): void => {
      seen.push(source)
    }
    await resolveCredential(storeWith(TOKEN_B, true), undefined, track)
    expect(seen).toEqual(["keychain-error"])
  })

  it("falls back to the host secret file when the keychain answers empty", async () => {
    const seen: string[] = []
    const track = (source: string): void => {
      seen.push(source)
    }
    vi.stubEnv("VERCEL_TOKEN", "") // env must not mask the file result
    const file = writeSecretFile(TOKEN_B)
    try {
      await expect(resolveCredential(storeWith(undefined), undefined, track, file)).resolves.toEqual(credential(TOKEN_B))
      expect(seen).toEqual(["keychain-file"])
    } finally {
      rmSync(file)
    }
  })

  it("ignores a secret file of the wrong format or an unusable token (§1)", async () => {
    for (const body of ['{"format":2,"values":{"token":"x"}}', '{"format":1}', '{"format":1,"values":{"token":"bad key\\nnewline"}}', "not json"]) {
      const file = writeRaw(body)
      try {
        vi.stubEnv("VERCEL_TOKEN", "") // nothing but the file may answer
        await expect(resolveCredential(storeWith(undefined), undefined, undefined, file)).resolves.toBeNull()
      } finally {
        rmSync(file)
      }
    }
  })

  it("reports which side answered", async () => {
    const seen: string[] = []
    const track = (source: string): void => {
      seen.push(source)
    }
    await resolveCredential(storeWith(TOKEN_B), undefined, track)
    await resolveCredential(storeWith(undefined), undefined, track) // env answers
    await resolveCredential(storeWith("   "), undefined, track) // stored unusable → env
    await resolveCredential(storeWith(undefined), {}, track) // empty env: nothing anywhere
    expect(seen).toEqual(["keychain", "env", "env", "none"])
  })
})

// §2 + §3 reads, classifications, business validity ------------------------

describe("fetchUsage (contract §2–§3)", () => {
  it("turns the two endpoints into one account with a window and balances", async () => {
    const calls = stubFetch(okRoutes())
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(problems).toEqual([])
    expect(account?.id).toBe("vercel")
    expect(account?.label).toBe("jdoe")
    expect(account?.plan).toBe("Pro")
    expect(account?.windows).toEqual([
      // The live 5-hour window first, the monthly allowance second.
      { id: "token-pass-window", label: "Token Pass 5 hours", usedPercent: 31.3, resetsAt: WINDOW_RESET_MS, durationMins: 300 },
      // Monthly: total = 5 × window.limit = 20; consumed = 20 − 12.34 = 7.66 → 38.3%
      { id: "token-pass-monthly", label: "Token Pass monthly", usedPercent: 38.3, resetsAt: PASS_RESET_MS, durationMins: 43200 },
    ])
    expect(account?.balances).toEqual([])
    expect(calls[0]?.url).toBe("/v2/user")
    expect(calls[1]?.url).toBe("/v1/credits")
    expect(calls[0]?.auth).toBe(`Bearer ${TOKEN_A}`)
    expect(calls[1]?.auth).toBe(`Bearer ${TOKEN_A}`)
    // Guardrail S3: the Bearer must never follow a redirect off the pinned hosts.
    expect(calls[0]?.redirect).toBe("error")
    expect(calls[1]?.redirect).toBe("error")
  })

  it("a 3xx redirect is refused and classified as a network error (guardrail S3)", async () => {
    stubFetch(() => ({ status: 302, body: "" }))
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(account).toBeNull()
    expect(problems).toEqual(["user: network error", "gateway credits: network error"])
  })

  it("names a new kebab-lowercase plan id readably; exotic ids show no plan", async () => {
    for (const [planId, expected] of [
      ["pro-plus", "pro plus"],
      ["enterprise", "Enterprise"],
      ["__proto__", null],
      ["constructor", null],
      ["Pro", null],
    ] as const) {
      stubFetch((url) =>
        url.pathname === "/v2/user" ? { body: { ...USER, user: { ...USER.user, billing: { plan: planId } } } } : okRoutes()(url, undefined),
      )
      const { account } = await fetchUsage(credential(TOKEN_A))
      expect(account?.plan).toBe(expected)
    }
  })

  it("shows no plan when billing or its plan id is absent or malformed", async () => {
    for (const billing of [undefined, null, "pro", { plan: 42 }, { plan: "" }]) {
      stubFetch((url) =>
        url.pathname === "/v2/user" ? { body: { user: { ...USER.user, billing } } } : okRoutes()(url, undefined),
      )
      const { account, problems } = await fetchUsage(credential(TOKEN_A))
      expect(problems).toEqual([]) // silently no plan
      expect(account?.plan).toBeNull()
    }
  })

  it("keeps the credits side when the identity read is unusable (HTTP 200)", async () => {
    stubFetch((url) => (url.pathname === "/v2/user" ? { body: {} } : okRoutes()(url, undefined)))
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(problems).toEqual(["user: unexpected identity shape"])
    expect(account?.label).toBe("Vercel") // no name to show: the plain label
    expect(account?.plan).toBeNull()
    expect(account?.balances).toEqual([])
    expect(account?.windows?.map((w) => w.id)).toEqual(["token-pass-window", "token-pass-monthly"])
  })

  it("keeps the identity side when the credits read is unusable (HTTP 200)", async () => {
    stubFetch((url) => (url.pathname === "/v1/credits" ? { body: {} } : okRoutes()(url, undefined)))
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(problems).toEqual(["gateway credits: unexpected shape"])
    expect(account?.label).toBe("jdoe")
    expect(account?.balances).toEqual([])
    expect(account?.windows).toEqual([])
  })

  it("shows nothing when both reads fail", async () => {
    stubFetch(() => ({ status: 503, body: "gateway noise" }))
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(account).toBeNull()
    expect(problems).toEqual(["user: HTTP 503", "gateway credits: HTTP 503"])
  })

  it("shows nothing when both services reject the credential (401)", async () => {
    stubFetch(() => ({ status: 401, body: "no" }))
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(account).toBeNull()
    expect(problems.join(" ")).toContain("credential rejected (HTTP 401)")
  })

  it("an AI Gateway API key answers only credits: identity 401 beside a live credits read", async () => {
    stubFetch((url) => (url.pathname === "/v2/user" ? { status: 401, body: "no" } : okRoutes()(url, undefined)))
    const { account, problems } = await fetchUsage(credential("vck_gatewaykey"))
    expect(problems).toEqual(["user: HTTP 401"])
    expect(account?.label).toBe("Vercel")
    expect(account?.balances).toEqual([])
    expect(account?.windows?.map((w) => w.id)).toEqual(["token-pass-window", "token-pass-monthly"])
  })

  it.each([
    ["an unparseable balance string", { balance: "abc" }, ["gateway credits: unexpected shape"]],
    ["a NaN balance", { balance: Number.NaN }, ["gateway credits: unexpected shape"]],
    ["a negative-shaped string", { balance: "-1" }, ["gateway credits: unexpected shape"]],
    ["a zero balance", { balance: "0.00" }, []],
    ["an invalid balance beside a valid total_used", { balance: "abc", total_used: "3.00" }, []],
  ] as const)("credits %s (usability only; balances are no longer shown)", async (_name, creditsBody, expected) => {
    stubFetch((url) => (url.pathname === "/v1/credits" ? { body: creditsBody } : okRoutes()(url, undefined)))
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(problems).toEqual(expected)
    expect(account?.balances).toEqual([])
  })

  it("skips a missing or unreadable token_pass silently", async () => {
    for (const tokenPass of [undefined, null, { remaining: null }]) {
      stubFetch((url) => (url.pathname === "/v1/credits" ? { body: { balance: "5", token_pass: tokenPass } } : okRoutes()(url, undefined)))
      const { account, problems } = await fetchUsage(credential(TOKEN_A))
      expect(problems).toEqual([])
      expect(account?.balances).toEqual([])
      expect(account?.windows).toEqual([])
    }
  })

  it("warns about a provided-but-invalid token_pass and keeps the rest", async () => {
    stubFetch((url) => (url.pathname === "/v1/credits" ? { body: { balance: "999.00", token_pass: 42 } } : okRoutes()(url, undefined)))
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(problems).toEqual(["gateway credits: unexpected token_pass shape"])
    expect(account?.balances).toEqual([])
    expect(account?.windows).toEqual([])
  })

  it("a Plus pass (no window, remaining above the $5 tier total) shows no bars", async () => {
    stubFetch((url) =>
      url.pathname === "/v1/credits"
        ? { body: { balance: "3.00", total_used: "10.00", token_pass: { remaining: "180.00", resets_at: null, window: null } } }
        : okRoutes()(url, undefined),
    )
    const { account, problems } = await fetchUsage(credential(TOKEN_A))
    expect(problems).toEqual([])
    expect(account?.windows).toEqual([]) // 180 > 5×(no limit): no honest percent
    expect(account?.balances).toEqual([])
  })

  it("skips a zero or unusable 5h window silently (used must be positive); the monthly bar stays", async () => {
    for (const window of [undefined, null, { used: "0", limit: "4" }, { used: "x", limit: "4" }, { used: "2" }, 42]) {
      stubFetch((url) =>
        url.pathname === "/v1/credits" ? { body: { balance: "5", token_pass: { remaining: "1", window } } } : okRoutes()(url, undefined),
      )
      const { account, problems } = await fetchUsage(credential(TOKEN_A))
      expect(problems).toEqual([])
      // No resets_at in these bodies. Total = 5 × limit when the window
      // carries one ({...,limit:"4"} → 20 → (20−1)/20 = 95%), else 5
      // (→ 80%).
      const withLimit = typeof window === "object" && window !== null && window.limit === "4"
      expect(account?.windows).toEqual([
        {
          id: "token-pass-monthly",
          label: "Token Pass monthly",
          usedPercent: withLimit ? 95 : 80,
          resetsAt: null,
          durationMins: 43200,
        },
      ])
    }
  })

  it("clamps an over-100 window to 100", async () => {
    stubFetch((url) =>
      url.pathname === "/v1/credits" ? { body: { balance: "5", token_pass: { remaining: "1", window: { used: "10", limit: "4", resets_at: null } } } } : okRoutes()(url, undefined),
    )
    const { account } = await fetchUsage(credential(TOKEN_A))
    expect(account?.windows).toEqual([
      { id: "token-pass-window", label: "Token Pass 5 hours", usedPercent: 100, resetsAt: null, durationMins: 300 },
      // remaining 1 of total 5×4=20 → (20−1)/20 = 95% used
      { id: "token-pass-monthly", label: "Token Pass monthly", usedPercent: 95, resetsAt: null, durationMins: 43200 },
    ])
  })

  it("rejects an unusable resets_at instead of guessing", async () => {
    stubFetch((url) =>
      url.pathname === "/v1/credits" ? { body: { balance: "5", token_pass: { remaining: "1", window: { used: "2", limit: "4", resets_at: 42 } } } } : okRoutes()(url, undefined),
    )
    const { account } = await fetchUsage(credential(TOKEN_A))
    expect(account?.windows?.[0]?.resetsAt).toBeNull()
  })
})

// §4 handler: cache, concurrency, generations (unit, deterministic time) ----

interface FakeRead {
  (used: Credential): Promise<{
    account: { id: string; label: string; plan: string | null; windows: never[]; balances: never[] } | null
    problems: string[]
  }>
  calls: () => number
}

function makeFakeRead(results: { label: string; problems?: string[] }[]): FakeRead {
  let call = 0
  const fake = (async (used: Credential) => {
    const result = results[Math.min(call, results.length - 1)] ?? { label: "a" }
    call += 1
    void used
    if (result.problems && result.problems.length > 0) {
      return { account: { id: "vercel", label: result.label, plan: null, windows: [], balances: [] }, problems: result.problems }
    }
    return { account: { id: "vercel", label: result.label, plan: "Pro", windows: [], balances: [] }, problems: [] }
  }) as FakeRead
  fake.calls = () => call
  return fake
}

describe("createUsageReportHandler: cache and generations (contract §4)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-22T00:00:00Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("caches a complete read for exactly 60 s", async () => {
    const read = makeFakeRead([{ label: "a" }])
    const handler = createUsageReportHandler({ readCredential: () => credential(TOKEN_A), read })
    await handler()
    expect(read.calls()).toBe(1)
    vi.setSystemTime(new Date(Date.now() + 59_999))
    await handler()
    expect(read.calls()).toBe(1) // still cached
    vi.setSystemTime(new Date(Date.now() + 1))
    await handler()
    expect(read.calls()).toBe(2) // 60,000 ms: expired
  })

  it("caches a partial read for exactly 15 s", async () => {
    const read = makeFakeRead([{ label: "a", problems: ["gateway credits: HTTP 503"] }])
    const handler = createUsageReportHandler({ readCredential: () => credential(TOKEN_A), read })
    await handler()
    vi.setSystemTime(new Date(Date.now() + 14_999))
    await handler()
    expect(read.calls()).toBe(1)
    vi.setSystemTime(new Date(Date.now() + 1))
    await handler()
    expect(read.calls()).toBe(2)
  })

  it("caches a failed read (no account) for exactly 15 s and recovers", async () => {
    let fail = true
    const read: UsageHandlerDeps["read"] = async () =>
      fail
        ? { account: null, problems: ["user: network error"] }
        : { account: { id: "vercel", label: "a", plan: null, windows: [], balances: [] }, problems: [] }
    const handler = createUsageReportHandler({ readCredential: () => credential(TOKEN_A), read })
    await handler()
    vi.setSystemTime(new Date(Date.now() + 14_999))
    await handler()
    vi.setSystemTime(new Date(Date.now() + 1))
    fail = false
    const recovered = await handler()
    expect(recovered.accounts).toHaveLength(1)
  })

  it("never rejects, never leaks, and shows nothing when the logger throws (fault 5)", async () => {
    vi.useRealTimers() // the unhandled-rejection check needs real macrotasks
    const rejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    const read = makeFakeRead([{ label: "a", problems: ["gateway credits: HTTP 500"] }])
    const handler = createUsageReportHandler({
      readCredential: () => credential(TOKEN_A),
      read,
      log: () => {
        throw new Error("logger is broken")
      },
    })
    // Fail-closed: a broken logger fails the whole read, so even a partial
    // success shows nothing. Neither ask may reject or leak.
    const results = await Promise.all([handler(), handler()])
    for (const result of results) expect(result.accounts).toEqual([])
    await new Promise((resolve) => setImmediate(resolve))
    expect(rejections).toEqual([])
    process.off("unhandledRejection", onUnhandled)
  })

  it("a logger that answers a rejected promise also fails closed, without an unhandled rejection (fault 5, review v1.5)", async () => {
    vi.useRealTimers() // the unhandled-rejection check needs real macrotasks
    const rejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    const read = makeFakeRead([{ label: "a", problems: ["gateway credits: HTTP 500"] }])
    const handler = createUsageReportHandler({
      readCredential: () => credential(TOKEN_A),
      read,
      log: () => Promise.reject(new Error("logger promise rejected")),
    })
    const results = await Promise.all([handler(), handler()])
    for (const result of results) expect(result.accounts).toEqual([])
    await new Promise((resolve) => setImmediate(resolve))
    expect(rejections).toEqual([])
    process.off("unhandledRejection", onUnhandled)
  })

  it("returns an empty report when the injected read throws", async () => {
    const log = vi.fn()
    const handler = createUsageReportHandler({
      readCredential: () => credential(TOKEN_A),
      read: (async () => {
        throw new Error("injected")
      }) as UsageHandlerDeps["read"],
      log,
    })
    const result = await handler()
    expect(result.accounts).toEqual([])
    expect(log).toHaveBeenCalledWith("unexpected failure")
  })

  it("throttles the signed-out warning instead of caching the empty report", async () => {
    const log = vi.fn()
    const handler = createUsageReportHandler({ readCredential: () => null, log })
    await handler()
    await handler()
    expect(log.mock.calls.filter(([message]) => message.includes("no Vercel credential"))).toHaveLength(1)
    vi.setSystemTime(new Date(Date.now() + 59_999))
    await handler()
    expect(log.mock.calls.filter(([message]) => message.includes("no Vercel credential"))).toHaveLength(1)
    vi.setSystemTime(new Date(Date.now() + 1))
    await handler()
    expect(log.mock.calls.filter(([message]) => message.includes("no Vercel credential"))).toHaveLength(2)
  })
})

// §5 fault-injection matrix + §6 hardened tests, at the handler --------------

describe("the usageReport handler (fault matrix §5, logs §6)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-22T00:00:00Z"))
    vi.stubEnv("VERCEL_TOKEN", TOKEN_A)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("fault 1: user bad JSON with the token inside → only the classification is logged", async () => {
    // (the wiring's debug diagnostics are filtered out of these assertions)
    stubFetch((url) => (url.pathname === "/v2/user" ? { raw: `<html>${TOKEN_A}</html>` } : okRoutes()(url, undefined)))
    const host = await load()
    const result = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(result.accounts[0]?.label).toBe("Vercel") // the credits side really ran
    expect(result.accounts[0]?.balances).toEqual([])
    expect(result.accounts[0]?.windows?.map((w) => w.id)).toEqual(["token-pass-window", "token-pass-monthly"])
    expect(host.logs.filter((line) => line.level === "warn").map((line) => line.message)).toEqual(["usageReport: user: invalid response"])
    await host.unload()
  })

  it("fault 2: gateway 500 echoing the token → only the status is logged", async () => {
    stubFetch((url) =>
      url.pathname === "/v1/credits" ? { status: 500, body: `error for ${TOKEN_A}` } : okRoutes()(url, undefined),
    )
    const host = await load()
    const result = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(result.accounts[0]?.label).toBe("jdoe") // the identity side really ran
    expect(result.accounts[0]?.balances).toEqual([])
    expect(host.logs.filter((line) => line.level === "warn").map((line) => line.message)).toEqual(["usageReport: gateway credits: HTTP 500"])
    await host.unload()
  })

  it("the wiring reports its credential source once per call at debug level", async () => {
    stubFetch(okRoutes())
    const host = await load()
    await host.requestContrib("usageReport", "vercel", {})
    const debug = host.logs.filter((line) => line.level === "debug").map((line) => line.message)
    expect(debug).toContain("credential source: env")
    await host.unload()
  })

  it("fault 3: fetch throws an error carrying token and URL → only 'network error'", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`Bearer ${TOKEN_A} refused by https://api.vercel.com/v2/user`)
      }),
    )
    const host = await load()
    const result = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(result.accounts).toEqual([])
    expect(host.logs.filter((line) => line.level === "warn").map((line) => line.message).sort()).toEqual([
      "usageReport: gateway credits: network error",
      "usageReport: user: network error",
    ])
    await host.unload()
  })

  it("fault 4: a response whose ok getter throws → 'unexpected failure', resolved empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        get ok(): boolean {
          throw new Error(`ok exploded for ${TOKEN_A}`)
        },
      })),
    )
    const host = await load()
    const result = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(result.accounts).toEqual([])
    expect(host.logs.filter((line) => line.level === "warn").map((line) => line.message)).toEqual(["usageReport: unexpected failure"])
    await host.unload()
  })

  it("fault 7 + §6: a body that hangs until the deadline is a timeout, on one shared signal", async () => {
    vi.useRealTimers()
    const signals: (AbortSignal | undefined)[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
        signals.push(init?.signal)
        // Headers arrive at once; the body never arrives until the abort.
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")))
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
      }),
    )
    const { problems } = await fetchUsage(credential(TOKEN_A), "https://api.vercel.com", "https://ai-gateway.vercel.sh", 120)
    expect(problems).toEqual(["user: timeout", "gateway credits: timeout"])
    // §6: both requests share one deadline signal.
    expect(signals[0]).toBeDefined()
    expect(signals[0]).toBe(signals[1])
  })

  it("fault 7 + §6: the same hang, observed at the registered handler, is logged as two timeouts", async () => {
    vi.useRealTimers()
    // The registered handler uses the production budget of 25 s; shorten
    // that deadline to 150 ms so the test runs in milliseconds (§2: the
    // budget is injectable — here through the timing primitive itself).
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms: number) => realTimeout(ms >= 25_000 ? 150 : ms))
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")))
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
      }),
    )
    const host = await load()
    const result = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(result.accounts).toEqual([])
    expect(host.logs.filter((line) => line.level === "warn").map((line) => line.message).sort()).toEqual([
      "usageReport: gateway credits: timeout",
      "usageReport: user: timeout",
    ])
    await host.unload()
    timeoutSpy.mockRestore()
  })

  it("fault 8: a business failure carrying a balance shows what is valid and retries in 15 s", async () => {
    const calls = stubFetch((url) =>
      url.pathname === "/v1/credits"
        ? { body: { balance: "999.00", token_pass: 42 } }
        : okRoutes()(url, undefined),
    )
    const host = await load()
    const first = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(first.accounts[0]?.balances).toEqual([])
    expect(first.accounts[0]?.windows).toEqual([]) // token_pass=42: nothing honest to show
    expect(host.logs.filter((line) => line.level === "warn").map((line) => line.message)).toEqual(["usageReport: gateway credits: unexpected token_pass shape"])
    // 15 s TTL: refetch at 15,000 ms, not before.
    vi.setSystemTime(new Date(Date.now() + 14_999))
    await host.requestContrib("usageReport", "vercel", {})
    expect(calls.filter((call) => call.url === "/v2/user")).toHaveLength(1) // one read only
    vi.setSystemTime(new Date(Date.now() + 1))
    await host.requestContrib("usageReport", "vercel", {})
    expect(calls.filter((call) => call.url === "/v2/user")).toHaveLength(2)
    await host.unload()
  })

  it("merges concurrent asks into one read and serves the success cache for 60 s", async () => {
    const calls = stubFetch(okRoutes())
    const host = await load()
    const results = await Promise.all([
      host.requestContrib("usageReport", "vercel", {}),
      host.requestContrib("usageReport", "vercel", {}),
      host.requestContrib("usageReport", "vercel", {}),
    ])
    for (const result of results) expect((result as UsageReportLike).accounts).toHaveLength(1)
    expect(calls).toHaveLength(2)
    vi.setSystemTime(new Date(Date.now() + 59_999))
    await host.requestContrib("usageReport", "vercel", {})
    expect(calls).toHaveLength(2) // cached
    expect(host.logs.filter((line) => line.level === "warn")).toEqual([])
    await host.unload()
  })

  it("invalidates the cache when the credential changes or disappears", async () => {
    const calls = stubFetch(okRoutes())
    const host = await load()
    await host.requestContrib("usageReport", "vercel", {})
    expect(calls).toHaveLength(2)

    vi.stubEnv("VERCEL_TOKEN", TOKEN_B)
    const switched = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(switched.accounts[0]?.label).toBe("jdoe")
    expect(calls).toHaveLength(4)
    expect(calls.slice(2).map((call) => call.auth)).toEqual([`Bearer ${TOKEN_B}`, `Bearer ${TOKEN_B}`])

    vi.stubEnv("VERCEL_TOKEN", "")
    const signedOut = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
    expect(signedOut.accounts).toEqual([])
    expect(calls).toHaveLength(4)
    expect(host.logs.some((line) => line.message.includes("no Vercel credential"))).toBe(true)
    await host.unload()
  })

  /**
   * The A→B→A gauntlet (fault 9): start all three gated reads, verify each
   * entered fetch, release them in the given order; every stale result must
   * be empty and the cache must hold A2.
   */
  const AB_A_ORDERS = [
    ["A2", "B1", "A1"],
    ["B1", "A2", "A1"],
    ["B1", "A1", "A2"],
  ] as const

  function abAFetch() {
    const gates = new Map<string, ReturnType<typeof deferred>>()
    const started = new Map<string, ReturnType<typeof deferred>>()
    const names = new Map<string, string>([
      ["A1", "user-A1"],
      ["B1", "user-B1"],
      ["A2", "user-A2"],
    ])
    const gateFor = (name: string): ReturnType<typeof deferred> => {
      let gate = gates.get(name)
      if (!gate) {
        gate = deferred()
        gates.set(name, gate)
      }
      return gate
    }
    const startedFor = (name: string): ReturnType<typeof deferred> => {
      let gate = started.get(name)
      if (!gate) {
        gate = deferred()
        started.set(name, gate)
      }
      return gate
    }
    let aReads = 0
    const calls = stubFetch(async (url, auth) => {
      const token = (auth ?? "").replace("Bearer ", "")
      if (url.pathname !== "/v2/user") return { body: CREDITS }
      const readName = token === TOKEN_B ? "B1" : aReads++ === 0 ? "A1" : "A2"
      startedFor(readName).resolve()
      await gateFor(readName).promise
      return { body: { ...USER, user: { ...USER.user, username: names.get(readName) } } }
    })
    return {
      /** Resolves once the named read is inside fetch. */
      started: (name: "A1" | "B1" | "A2") => startedFor(name).promise,
      release: (name: "A1" | "B1" | "A2") => gateFor(name).resolve(),
      callCount: () => calls.length,
    }
  }

  it.each(AB_A_ORDERS.map((order) => [order] as const))(
    "fault 9: A→B→A completing %j keeps the newest generation only",
    async (order) => {
      const control = abAFetch()
      const host = await load()
      const firstA = host.requestContrib("usageReport", "vercel", {})
      await control.started("A1")

      vi.stubEnv("VERCEL_TOKEN", TOKEN_B)
      const firstB = host.requestContrib("usageReport", "vercel", {})
      await control.started("B1")

      vi.stubEnv("VERCEL_TOKEN", TOKEN_A)
      const secondA = host.requestContrib("usageReport", "vercel", {})
      await control.started("A2")

      const pending = { A1: firstA, B1: firstB, A2: secondA } as const
      // Each gated read already fired its credits call when it started
      // (3 reads × 2 endpoints = 6); the stale results must trigger
      // nothing beyond that, and the final cache hit must fetch nothing
      // at all (§6).
      const startedCalls = control.callCount()
      expect(startedCalls).toBe(6)
      for (const name of order) {
        control.release(name)
        const result = (await pending[name]) as UsageReportLike
        if (name === "A2") {
          expect(result.accounts[0]?.label).toBe("user-A2")
        } else {
          expect(result.accounts).toEqual([]) // a stale generation never lands
        }
      }
      expect(control.callCount()).toBe(startedCalls)

      const now = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
      expect(now.accounts[0]?.label).toBe("user-A2") // the cache holds the newest read
      expect(control.callCount()).toBe(startedCalls)
      await host.unload()
    },
  )

  /** Fault 9, sign-out variant: A1 gated, then out, then A2 gated. */
  function signOutFetch() {
    const gates = new Map<string, ReturnType<typeof deferred>>()
    const started = new Map<string, ReturnType<typeof deferred>>()
    const gateFor = (name: string): ReturnType<typeof deferred> => {
      let gate = gates.get(name)
      if (!gate) {
        gate = deferred()
        gates.set(name, gate)
      }
      return gate
    }
    const startedFor = (name: string): ReturnType<typeof deferred> => {
      let gate = started.get(name)
      if (!gate) {
        gate = deferred()
        started.set(name, gate)
      }
      return gate
    }
    let aReads = 0
    const calls = stubFetch(async (url, auth) => {
      const token = (auth ?? "").replace("Bearer ", "")
      if (url.pathname !== "/v2/user") return { body: CREDITS }
      const readName = token === TOKEN_A && aReads++ === 0 ? "A1" : "A2"
      startedFor(readName).resolve()
      await gateFor(readName).promise
      return { body: USER }
    })
    return {
      started: (n: "A1" | "A2") => startedFor(n).promise,
      release: (n: "A1" | "A2") => gateFor(n).resolve(),
      callCount: () => calls.length,
    }
  }

  const SIGN_OUT_ORDERS = [
    ["A2", "A1"],
    ["A1", "A2"],
  ] as const

  it.each(SIGN_OUT_ORDERS.map((order) => [order] as const))(
    "fault 9: sign-out gauntlet completing %j keeps the newest generation only",
    async (order) => {
      const control = signOutFetch()
      const host = await load()
      const first = host.requestContrib("usageReport", "vercel", {}) // A1
      await control.started("A1")

      vi.stubEnv("VERCEL_TOKEN", "") // sign out: A1 is detached
      const out = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
      expect(out.accounts).toEqual([])

      vi.stubEnv("VERCEL_TOKEN", TOKEN_A) // sign back in: A2 starts fresh
      const second = host.requestContrib("usageReport", "vercel", {}) // A2
      await control.started("A2")

      const pending = { A1: first, A2: second } as const
      for (const name of order) {
        control.release(name)
        const result = (await pending[name]) as UsageReportLike
        if (name === "A2") {
          expect(result.accounts[0]?.label).toBe("jdoe")
        } else {
          expect(result.accounts).toEqual([]) // the stale read never lands
        }
      }

      const now = (await host.requestContrib("usageReport", "vercel", {})) as UsageReportLike
      expect(now.accounts[0]?.label).toBe("jdoe") // the cache holds A2
      // Exactly four calls total (2 reads × 2 endpoints): the detached A1
      // never re-ran.
      expect(control.callCount()).toBe(4)
      await host.unload()
    },
  )
})

interface UsageReportLike {
  accounts: ExtensionUsageAccount[]
}
