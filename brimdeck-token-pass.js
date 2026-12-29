// Brimdeck · Vercel Token Pass 用量检测
// 数据源：GET https://ai-gateway.vercel.sh/v1/credits（Bearer 认证）
// Token 填在站点的密钥（key）里：AI Gateway API key（vck_…）或 Vercel access token 均可。
// 返回 { plan, items }：Token Pass 存在时套餐标为 "Token Pass"，否则 "AI Gateway"。

async function fetchUsage(ctx) {
  const zh = ctx.language !== "en-US";

  const T = zh
    ? {
        planPass: "Token Pass",
        planGateway: "AI Gateway",
        windowTitle: "Token Pass 5 小时",
        windowSuffix: "已用",
        passTitle: "Token Pass 额度",
        remaining: "剩余",
        balanceTitle: "AI Gateway 余额",
        spentTitle: "AI Gateway 累计消费",
        used: "已用",
        httpFail: (code) => `Vercel 请求失败（HTTP ${code}）`,
        netFail: "Vercel 请求失败（网络错误）",
        badShape: "Vercel 返回格式异常",
        noToken: "未配置 Vercel AI Gateway 密钥",
      }
    : {
        planPass: "Token Pass",
        planGateway: "AI Gateway",
        windowTitle: "Token Pass 5 hours",
        windowSuffix: "used",
        passTitle: "Token Pass credits",
        remaining: "remaining",
        balanceTitle: "AI Gateway balance",
        spentTitle: "AI Gateway lifetime spend",
        used: "used",
        httpFail: (code) => `Vercel request failed (HTTP ${code})`,
        netFail: "Vercel request failed (network error)",
        badShape: "Unexpected response shape from Vercel",
        noToken: "No Vercel AI Gateway key configured",
      };

  const money = (v) => {
    const n = typeof v === "number" ? v : parseFloat(v);
    return Number.isFinite(n) ? `$${n.toFixed(2)}` : null;
  };

  // 相对时间：ISO 字符串 → "18 天后" / "2 时 13 分后" / "in 18d" / "in 2h 13m"
  const resetIn = (iso) => {
    if (typeof iso !== "string") return null;
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return null;
    let mins = Math.round((at - Date.now()) / 60000);
    if (mins <= 0) return null;
    if (zh) {
      const d = Math.floor(mins / 1440);
      const h = Math.floor((mins % 1440) / 60);
      const m = mins % 60;
      return d > 0 ? `${d} 天后` : h > 0 ? `${h} 时 ${m} 分后` : `${m} 分后`;
    }
    const d = Math.floor(mins / 1440);
    const h = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    return d > 0 ? `in ${d}d` : h > 0 ? `in ${h}h ${m}m` : `in ${m}m`;
  };

  const token = (ctx.secrets && ctx.secrets.key) || "";
  if (!token.trim()) throw new Error(T.noToken);

  // 站点地址优先：裸域名或带 /v1/credits 路径都可以；未填写时用官方网关。
  const base = ((ctx.site || "https://ai-gateway.vercel.sh").trim() || "https://ai-gateway.vercel.sh").replace(/\/+$/, "");
  const url = /\/v1\/credits$/.test(base) ? base : base + "/v1/credits";

  let res;
  try {
    res = await ctx.http.get(url, {
      headers: { accept: "application/json", authorization: `Bearer ${token.trim()}` },
    });
  } catch {
    throw new Error(T.netFail);
  }
  // BrimDeck 的响应只有 { status, headers, text(), json() }，没有 .ok
  if (res.status !== 200) throw new Error(T.httpFail(res.status));

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(T.badShape);
  }
  const credits = body && typeof body === "object" ? body : null;
  if (!credits || (credits.balance === undefined && credits.total_used === undefined && credits.token_pass === undefined)) {
    throw new Error(T.badShape);
  }

  const items = [];

  // 1) Token Pass 5 小时窗口（$5 档；Plus 无窗口、无活跃窗口时为 null）
  //    窗口上限 = 月度额度的 20%（API 的 window.limit 就是这个上限值），
  //    percent = used / limit × 100（纯数字，进度条长度）。
  const win = credits.token_pass && typeof credits.token_pass === "object" ? credits.token_pass.window : null;
  if (win && win.used != null && win.limit != null) {
    const used = parseFloat(win.used);
    const limit = parseFloat(win.limit);
    if (Number.isFinite(used) && Number.isFinite(limit) && used > 0 && limit > 0) {
      // percent 用整数（BrimDeck 进度条 0–100）；value 显示百分比数字；
      // 已消耗金额放 note（标题行右侧）。
      const p = Math.round(Math.min(100, (used / limit) * 100));
      const item = {
        title: T.windowTitle,
        percent: p,
        value: `${p}%`,
        suffix: T.windowSuffix,
        note: money(used),
      };
      const at = resetIn(win.resets_at);
      if (at) item.resetAt = at;
      items.push(item);
    }
  }

  // 2) Token Pass 月度额度：月总额 = 5 × window.limit（窗口上限是月额度
  //    的 20%），已消费 = 月总额 − token_pass.remaining（不是 5 小时窗口
  //    的 window.used）；没有窗口数据（Plus）时按 $5 档取总额 5。
  //    （remaining 为 null = 暂读不到，跳过）
  const pass = credits.token_pass && typeof credits.token_pass === "object" ? credits.token_pass : null;
  if (pass && pass.remaining != null) {
    const remainingNum = parseFloat(pass.remaining);
    const limitNum = win ? parseFloat(win.limit) : NaN;
    const monthlyTotal = Number.isFinite(limitNum) && limitNum > 0 ? limitNum * 5 : 5;
    if (Number.isFinite(remainingNum) && remainingNum >= 0) {
      // Plus（无窗口）或按比例折算的额度超出按窗口推算的月总额时，
      // 退回金额展示，不硬算百分比。
      if (remainingNum > monthlyTotal) {
        const item = { title: T.passTitle, value: money(remainingNum), suffix: T.remaining };
        const at = resetIn(pass.resets_at);
        if (at) item.resetAt = at;
        items.push(item);
      } else {
        const consumed = monthlyTotal - remainingNum;
        const p = Math.round((consumed / monthlyTotal) * 100);
        const item = {
          title: T.passTitle,
          percent: p,
          value: `${p}%`,
          suffix: T.windowSuffix,
          note: money(consumed),
        };
        const at = resetIn(pass.resets_at);
        if (at) item.resetAt = at;
        items.push(item);
      }
    }
  }

  // 3) AI Gateway 预付余额（Token Pass 用尽后从这里付费）
  if (credits.balance != null) {
    const balance = money(credits.balance);
    if (balance) items.push({ title: T.balanceTitle, value: balance, suffix: T.remaining });
  }

  // 4) 累计消费
  if (credits.total_used != null) {
    const spent = money(credits.total_used);
    if (spent) items.push({ title: T.spentTitle, value: spent, suffix: T.used });
  }

  if (items.length === 0) throw new Error(T.badShape);
  return { plan: pass ? T.planPass : T.planGateway, items };
}
