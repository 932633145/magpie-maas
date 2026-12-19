import test from "node:test"
import assert from "node:assert/strict"
import MaasPlugin, { _internal } from "./index.mjs"

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

test("config 声明 dtmaas 供应商与 OpenAI 兼容接口", async () => {
  const hooks = await MaasPlugin({})
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider.dtmaas.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider.dtmaas.api, "https://maas-api.antdigital.com/v1")
  assert.equal(hooks.auth.provider, "dtmaas")
  assert.equal(hooks.provider.id, "dtmaas")
})

test("provider.models 走 Anthropic 兼容 /v1/models 并翻页、映射 limit/name", async () => {
  const seen = []
  const orig = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.Authorization })
    const u = new URL(String(url))
    if (u.pathname.includes("/model-service/public/page-list")) {
      return jsonResponse({ success: true, data: { total: 1, items: [{ name: "m-one" }] } })
    }
    if (!u.searchParams.get("after_id")) {
      return jsonResponse({
        data: [
          { type: "model", id: "m-one", display_name: "Model One", created_at: "2026-08-01T00:00:00Z", max_input_tokens: 128000, max_tokens: 8192 },
        ],
        first_id: "m-one",
        last_id: "m-one",
        has_more: true,
      })
    }
    return jsonResponse({
      data: [
        { type: "model", id: "m-two", display_name: "Model Two", created_at: "2026-09-01T00:00:00Z", max_input_tokens: 256000, max_tokens: 16384 },
      ],
      first_id: "m-two",
      last_id: "m-two",
      has_more: false,
    })
  }
  try {
    const hooks = await MaasPlugin({})
    const out = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "sk-test" } })
    assert.deepEqual(Object.keys(out).sort(), ["m-one", "m-two"])
    assert.equal(out["m-one"].name, "Model One")
    assert.equal(out["m-one"].limit.context, 128000)
    assert.equal(out["m-one"].limit.output, 8192)
    assert.equal(out["m-one"].release_date, "2026-08-01")
    assert.equal(out["m-two"].limit.context, 256000)
    const apiCalls = seen.filter((s) => s.url.includes("/v1/models"))
    assert.equal(apiCalls.length, 2)
    assert.equal(new URL(apiCalls[0].url).searchParams.get("limit"), "100")
    assert.equal(apiCalls[0].auth, "Bearer sk-test")
    assert.match(apiCalls[1].url, /after_id=m-one/)
    assert.equal(out["m-one"].free, true)
    assert.equal(out["m-one"].tag, "限时免费")
    assert.equal(out["m-two"].free, undefined)
    assert.equal(out["m-two"].tag, undefined)
  } finally {
    globalThis.fetch = orig
  }
})

test("fetchFreeModelNames 读模型市场 ?free=true，并在 provider.models 中给免费模型标 free/tag", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    seen.push(String(url))
    if (String(url).includes("/model-service/public/page-list")) {
      return jsonResponse({ success: true, data: { total: 2, items: [{ name: "free-model" }, { name: "LingDT-Decision-Fast-1.0" }] } })
    }
    return jsonResponse({ data: [
      { id: "free-model", display_name: "Free Model", max_input_tokens: 1000, max_tokens: 100 },
      { id: "paid-model", display_name: "Paid Model", max_input_tokens: 2000, max_tokens: 200 },
    ], has_more: false })
  }
  try {
    const names = await _internal.fetchFreeModelNames()
    assert.deepEqual([...names].sort(), ["free-model", "lingdt-decision-fast-1.0"])
    const freeUrl = new URL(seen.find((u) => u.includes("/model-service/public/page-list")))
    assert.equal(freeUrl.searchParams.get("free"), "true")
    assert.equal(freeUrl.searchParams.get("pageSize"), "100")

    const hooks = await MaasPlugin({})
    const out = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out["free-model"].free, true)
    assert.equal(out["free-model"].tag, "限时免费")
    assert.equal(out["paid-model"].free, undefined)
    assert.equal(out["paid-model"].tag, undefined)
  } finally {
    globalThis.fetch = orig
  }
})

test("免费接口失败时保留上次的免费标记，不影响模型列表刷新", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/model-service/public/page-list")) return jsonResponse({ error: "down" }, 500)
    return jsonResponse({ data: [{ id: "free-model", display_name: "Free Model" }], has_more: false })
  }
  try {
    const hooks = await MaasPlugin({})
    const prev = { models: { "free-model": { id: "free-model", name: "Free Model", free: true, tag: "限时免费" } } }
    const out = await hooks.provider.models(prev, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out["free-model"].free, true)
    assert.equal(out["free-model"].tag, "限时免费")
  } finally {
    globalThis.fetch = orig
  }
})

test("provider.models 在 Anthropic 接口失败时回退 OpenAI compatible-mode 列表", async () => {
  const orig = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).includes("/v1/models") && !String(url).includes("compatible-mode")) {
      return jsonResponse({ error: { message: "nope" } }, 404)
    }
    return jsonResponse({ object: "list", data: [{ id: "fallback-1", object: "model", created: 1754006400, owned_by: "system" }], has_more: false })
  }
  try {
    const hooks = await MaasPlugin({})
    const out = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "sk-test" } })
    assert.ok(urls.some((u) => u.includes("compatible-mode/v1/models")))
    assert.equal(out["fallback-1"].name, "fallback-1")
    assert.ok(out["fallback-1"].release_date)
  } finally {
    globalThis.fetch = orig
  }
})

test("provider.models 全部失败时标记 magpie.fellBack 并保留旧列表", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ error: { message: "boom" } }, 500)
  try {
    const hooks = await MaasPlugin({})
    const prev = { models: { old: { id: "old", name: "Old" } } }
    const out = await hooks.provider.models(prev, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out[Symbol.for("magpie.fellBack")], true)
    assert.match(out[Symbol.for("magpie.fellBackWhy")], /模型列表获取失败/)
    assert.equal(out.old.name, "Old")
  } finally {
    globalThis.fetch = orig
  }
})

test("auth.usage 读控制台 credit plan overview 并给出 Credits 余额", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), cookie: init?.headers?.Cookie })
    return jsonResponse({
      success: true,
      data: {
        totalCredit: 100000,
        totalRemainingCredit: 72000,
        totalConsumedCredit: 28000,
        monthlyConsumedCredit: 1200,
        activePackages: [
          { packageDisplayName: "MaaS 进阶版 Credit 套餐", totalCredit: 100000, remainingCredit: 72000, usedCredit: 28000, expireTime: "2026-12-30" },
        ],
      },
    })
  }
  try {
    const hooks = await MaasPlugin({})
    const getAuth = async () => ({ type: "api", key: "sk-test", metadata: { consoleCookie: "sid=abc", tenantId: "tenant-1" } })
    const u = await hooks.auth.usage(getAuth)
    assert.equal(u.windows[0].name, "Credits")
    assert.equal(u.windows[0].balance, 72000)
    assert.equal(u.windows[0].balanceText, "72,000")
    assert.equal(u.windows[0].limit, 100000)
    assert.equal(u.plan, "Token Plan for Agent")
    assert.equal(seen[0].url, "https://maas.antdigital.com/api/v1/tenants/tenant-1/credit/plan/overview")
    assert.equal(seen[0].cookie, "sid=abc")
  } finally {
    globalThis.fetch = orig
  }
})

test("auth.usage 没有控制台 Cookie 时给出提示且不报错", async () => {
  const hooks = await MaasPlugin({})
  const u = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", metadata: {} }))
  assert.deepEqual(u.windows, [])
  assert.match(u.error, /浏览器登录/)
})

test("auth.methods: API Key 方式不再要手填 Cookie；另有浏览器登录 oauth 方式", async () => {
  const hooks = await MaasPlugin({})
  const api = hooks.auth.methods.find((m) => m.type === "api")
  assert.ok(api)
  assert.equal(api.prompts, undefined)
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  assert.ok(oauth)
  assert.match(oauth.label, /浏览器登录/)
  assert.deepEqual(oauth.prompts.map((p) => p.key), ["apiKey"])
  assert.equal(typeof oauth.authorize, "function")
})

test("auth.usage 遇到 403 时给出 cookie 失效提示", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ success: false, errorMsg: "Forbidden", errorCode: 10002 }, 403)
  try {
    const hooks = await MaasPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", metadata: { consoleCookie: "sid=old", tenantId: "t" } }))
    assert.deepEqual(u.windows, [])
    assert.match(u.error, /403/)
  } finally {
    globalThis.fetch = orig
  }
})

test("_internal.usageFromOverview 支持没有 totalRemaining 时用 total-used 兜底", () => {
  const u = _internal.usageFromOverview({ totalCredit: 1000, totalConsumedCredit: 250 }, "t1")
  assert.equal(u.windows[0].name, "Credits")
  assert.equal(u.windows[0].limit, 1000)
  assert.equal(u.windows[0].amount, 250)
  assert.equal(u.windows[0].used, 25)
})

test("usageFromOverview 保留小数（8999.9913 → 8,999.99），并用 total-remaining 算套餐已用", () => {
  const u = _internal.usageFromOverview({
    totalCredit: 9000,
    totalRemainingCredit: 8999.9913,
    totalConsumedCredit: 0.0087,
    monthlyConsumedCredit: 0.0087,
    activePackages: [
      { packageDisplayName: "邀请奖励(被推荐人)", totalCredit: 2000, remainingCredit: 1999.9913, expireDays: 30 },
    ],
  }, "t1")
  assert.equal(u.windows[0].name, "Credits")
  assert.equal(u.windows[0].balance, 8999.9913)
  assert.equal(u.windows[0].balanceText, "8,999.99")
  assert.equal(u.windows[0].limit, 9000)
  assert.equal(u.windows[1].display, "0.01 credits")
  const pkg = u.windows[2]
  assert.equal(pkg.limit, 2000)
  assert.ok(pkg.amount > 0 && pkg.amount < 0.01)
  assert.equal(pkg.display, "1,999.99 / 2,000 credits")
  assert.ok(pkg.used > 0)
  assert.ok(pkg.resetsAt)
})

test("usageFromOverview 大额整数保持原格式，true zero 仍显示 0", () => {
  const u = _internal.usageFromOverview({ totalCredit: 13000, totalRemainingCredit: 13000, monthlyConsumedCredit: 0 }, "t1")
  assert.equal(u.windows[0].balanceText, "13,000")
  assert.equal(u.windows[1].display, "0 credits")
})

test("clientBrowserLoginAuthorize: oauth 返回 method=auto 的云端中转页面，不再让用户粘贴验证码", async () => {
  const hooks = await MaasPlugin({})
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  assert.equal(typeof oauth.authorize, "function")
  assert.match(oauth.label, /当前电脑的浏览器/)
  const flow = await oauth.authorize({ apiKey: "sk-test" })
  try {
    assert.equal(flow.method, "auto")
    assert.match(flow.url, /\/__maas_login\/start\?state=[0-9a-f]{32}$/)
    assert.match(flow.instructions, /无痕/)
    assert.match(flow.instructions, /自动读取/)
    assert.equal(typeof flow.callback, "function")
    const state = new URL(flow.url).searchParams.get("state")
    const page = await fetch(`http://127.0.0.1:${_internal.CLIENT_LOGIN_RESULT_PORT}/__maas_login/start?state=${state}`).then((r) => r.text())
    assert.match(page, /127\.0\.0\.1:37841\/start/)
    assert.match(page, /自动读取 Cookie/)
  } finally {
    _internal.stopClientLoginServer()
  }
})

test("clientBrowserLoginAuthorize.callback: 等本机助手回传 tenantId+cookie → 验证控制台后自动保存 metadata", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1:")) return orig(url, init)
    seen.push({ url: String(url), cookie: init?.headers?.Cookie })
    return jsonResponse({ success: true, data: { totalRemainingCredit: 123 } })
  }
  try {
    const hooks = await MaasPlugin({})
    const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
    const flow = await oauth.authorize({ apiKey: "sk-test" })
    const state = new URL(flow.url).searchParams.get("state")
    const pending = flow.callback(undefined, { signal: new AbortController().signal })
    const delivered = await fetch(`http://127.0.0.1:${_internal.CLIENT_LOGIN_RESULT_PORT}/__maas_login/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state, tenantId: "t-1", cookie: "sid=abc; x=1", email: "a@b.com" }),
    }).then((r) => r.json())
    assert.equal(delivered.ok, true)
    const out = await pending
    assert.equal(out.type, "success")
    assert.equal(out.key, "sk-test")
    assert.equal(out.metadata.tenantId, "t-1")
    assert.equal(out.metadata.consoleCookie, "sid=abc; x=1")
    assert.equal(out.metadata.email, "a@b.com")
    assert.match(seen[0].url, /\/tenants\/t-1\/credit\/plan\/overview$/)
    assert.equal(seen[0].cookie, "sid=abc; x=1")
    const again = await fetch(`http://127.0.0.1:${_internal.CLIENT_LOGIN_RESULT_PORT}/__maas_login/result`, {
      method: "POST",
      body: JSON.stringify({ state, tenantId: "t-1", cookie: "x" }),
    })
    assert.equal(again.status, 404)
  } finally {
    globalThis.fetch = orig
    _internal.stopClientLoginServer()
  }
})

test("clientBrowserLoginAuthorize.callback: 本机助手报错 / 未读到 Cookie 返回 failed", async () => {
  const hooks = await MaasPlugin({})
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  const flow = await oauth.authorize({ apiKey: "sk-test" })
  const state = new URL(flow.url).searchParams.get("state")
  const pending = flow.callback(undefined, { signal: new AbortController().signal })
  _internal.deliverClientLoginResult({ state, error: "没有等到登录" })
  const out = await pending
  assert.equal(out.type, "failed")
  assert.match(out.error, /浏览器登录失败/)
  _internal.stopClientLoginServer()
})

test("loginStartHtml 不包含让用户手动输入验证码的输入框，而是调用本机助手", () => {
  const html = _internal.loginStartHtml("a".repeat(32))
  assert.match(html, /127\.0\.0\.1:37841\/start/)
  assert.match(html, /不需要输入验证码/)
  assert.doesNotMatch(html, /<input/)
})

// ---------------------------------------------------------------------------
// 方案 B：官方 OpenAPI 用量查询（AK/SK HmacSHA1 签名）
// ---------------------------------------------------------------------------

test("OpenAPI 签名与官方 Java SDK 的 URL 编码 / 字典序 / HmacSHA1 一致", () => {
  const { buildOpenApiUsageRequest, javaUrlEncoderEncode, antchainUrlEncode } = _internal
  assert.equal(javaUrlEncoderEncode("a b*c~d+08:00"), "a+b*c%7Ed%2B08%3A00")
  assert.equal(antchainUrlEncode("a b*c~d+08:00"), "a%20b%2Ac~d%2B08%3A00")

  const req = buildOpenApiUsageRequest({
    accessKeyId: "LTAI_dummy_access_key",
    accessKeySecret: "dummy_secret_key",
    tokenId: "token-1234567890",
    startTime: "2026-12-12T00:00:00+08:00",
    endTime: "2026-12-19T00:00:00+08:00",
    pageNum: 1,
    pageSize: 20,
    now: new Date("2026-12-19T04:00:00Z"),
    reqMsgId: "e033269a7db64e1f8ba516c70059e206",
  })
  assert.equal(
    req.content,
    "_prod_channel=default&_prod_code=DTMAAS&access_key=LTAI_dummy_access_key&base_sdk_version=TeaSDK-2.0&end_time=2026-12-19T00%3A00%3A00%2B08%3A00&method=antdigital.dtmaas.apikey.usage.query&page_num=1&page_size=20&product_instance_id=dtmaas-prod&req_msg_id=e033269a7db64e1f8ba516c70059e206&req_time=2026-12-19T04%3A00%3A00Z&sdk_version=1.0.0&sign_type=HmacSHA1&sort_by=callCount&sort_order=desc&start_time=2026-12-12T00%3A00%3A00%2B08%3A00&token_id=token-1234567890&version=1.0",
  )
  assert.equal(req.sign, "nwmMi7y0lCd866A+lYz/mcBc14A=")
  const u = new URL(req.url)
  assert.equal(u.origin + u.pathname, "https://openapi.antdigital.com/gateway.do")
  assert.equal(u.searchParams.get("method"), "antdigital.dtmaas.apikey.usage.query")
  assert.equal(u.searchParams.get("sign_type"), "HmacSHA1")
  assert.equal(u.searchParams.get("access_key"), "LTAI_dummy_access_key")
  assert.equal(u.searchParams.get("sign"), req.sign)
  assert.match(req.body, /product_instance_id=dtmaas-prod/)
  assert.match(req.body, /token_id=token-1234567890/)
  assert.match(req.body, /start_time=2026-12-12T00%3A00%3A00%2B08%3A00/)
})

test("openApiUsageRange 对齐到完整的 5 分钟边界并使用 +08:00", () => {
  const r = _internal.openApiUsageRange(new Date("2026-12-19T04:03:21Z"))
  assert.equal(r.endTime, "2026-12-19T12:00:00+08:00")
  assert.equal(r.startTime, "2026-12-12T12:00:00+08:00")
  const r2 = _internal.openApiUsageRange(new Date("2026-12-19T04:07:59Z"))
  assert.equal(r2.endTime, "2026-12-19T12:05:00+08:00")
})

test("fetchOpenApiUsage 发 POST form 请求并解析 snake_case 响应", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init })
    return jsonResponse({
      response: {
        result_code: "OK",
        result_msg: "Success",
        req_msg_id: "rid-1",
        total: 1,
        sort_by: "callCount",
        sort_order: "desc",
        usages: [
          { model_id: "qwen3.8", call_count: 128, total_tokens: 12000, input_tokens: 8000, output_tokens: 3000, cache_tokens: 1000 },
        ],
      },
      sign: "ignored",
    })
  }
  try {
    const r = await _internal.fetchOpenApiUsage({
      accessKeyId: "ak",
      accessKeySecret: "sk",
      tokenId: "token-1",
      startTime: "2026-12-12T00:00:00+08:00",
      endTime: "2026-12-19T00:00:00+08:00",
    })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].init.method, "POST")
    assert.equal(seen[0].init.headers["Content-Type"], "application/x-www-form-urlencoded")
    assert.match(seen[0].url, /^https:\/\/openapi\.antdigital\.com\/gateway\.do\?/)
    assert.equal(r.total, 1)
    assert.deepEqual(r.usages[0], {
      modelId: "qwen3.8",
      callCount: 128,
      totalTokens: 12000,
      inputTokens: 8000,
      outputTokens: 3000,
      cacheTokens: 1000,
    })
  } finally {
    globalThis.fetch = orig
  }
})

test("fetchOpenApiUsage 把网关 result_code 错误转成可读异常（含 req_msg_id）", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () =>
    jsonResponse({ response: { result_msg: "Invalid access key", req_msg_id: "rid-x", result_code: "INVALID_ACCESS_KEY" } })
  try {
    await assert.rejects(
      () => _internal.fetchOpenApiUsage({
        accessKeyId: "ak",
        accessKeySecret: "sk",
        tokenId: "token-1",
        startTime: "2026-12-12T00:00:00+08:00",
        endTime: "2026-12-19T00:00:00+08:00",
      }),
      (err) => /INVALID_ACCESS_KEY/.test(err.message) && /Invalid access key/.test(err.message) && /rid-x/.test(err.message),
    )
  } finally {
    globalThis.fetch = orig
  }
})

test("fetchOpenApiUsageAll 翻页直到覆盖 total", async () => {
  const orig = globalThis.fetch
  const pages = []
  globalThis.fetch = async (url, init) => {
    const body = new URLSearchParams(init.body)
    const pageNum = Number(body.get("page_num"))
    pages.push(pageNum)
    if (pageNum === 1) {
      return jsonResponse({
        response: {
          result_code: "OK",
          total: 3,
          usages: [
            { model_id: "m1", call_count: 2, total_tokens: 100 },
            { model_id: "m2", call_count: 1, total_tokens: 50 },
          ],
        },
      })
    }
    return jsonResponse({
      response: { result_code: "OK", total: 3, usages: [{ model_id: "m3", call_count: 5, total_tokens: 500 }] },
    })
  }
  try {
    const r = await _internal.fetchOpenApiUsageAll({
      accessKeyId: "ak",
      accessKeySecret: "sk",
      tokenId: "token-1",
      startTime: "2026-12-12T00:00:00+08:00",
      endTime: "2026-12-19T00:00:00+08:00",
    })
    assert.deepEqual(pages, [1, 2])
    assert.equal(r.total, 3)
    assert.deepEqual(r.usages.map((u) => u.modelId), ["m1", "m2", "m3"])
  } finally {
    globalThis.fetch = orig
  }
})

test("usageFromOpenApi 汇总 tokens / 调用次数 / 明细 / Top 模型", () => {
  const u = _internal.usageFromOpenApi({
    usages: [
      { modelId: "m1", callCount: 10, totalTokens: 1000, inputTokens: 600, outputTokens: 300, cacheTokens: 100 },
      { modelId: "m2", callCount: 5, totalTokens: 4000, inputTokens: 3000, outputTokens: 500, cacheTokens: 500 },
      { modelId: "m3", callCount: 1, totalTokens: 10 },
    ],
  }, { tokenId: "token-9", days: 7 })
  assert.equal(u.user, "token-9")
  assert.equal(u.windows[0].name, "近 7 天 Token 用量")
  assert.equal(u.windows[0].display, "5,010 tokens · 16 次调用")
  assert.equal(u.windows[0].text, true)
  assert.equal(u.windows[1].name, "Token 明细")
  assert.equal(u.windows[1].display, "输入 3,600 / 输出 800 / 缓存 600")
  assert.equal(u.windows[2].name, "m2")
  assert.equal(u.windows[2].display, "4,000 tokens · 5 次")
  assert.equal(u.windows[3].name, "m1")
})

test("auth.methods 增加官方 OpenAPI（AK/SK）登录方式，带 AK/SK/tokenId 提示", async () => {
  const hooks = await MaasPlugin({})
  const methods = hooks.auth.methods
  const official = methods.find((m) => m.type === "api" && Array.isArray(m.prompts))
  assert.ok(official)
  assert.match(official.label, /OpenAPI/)
  assert.deepEqual(official.prompts.map((p) => p.key), ["apiKey", "accessKeyId", "accessKeySecret", "tokenId"])
  assert.equal(official.prompts.find((p) => p.key === "accessKeySecret").type, "password")
  assert.equal(typeof official.authorize, "function")
})

test("openApiUsageAuthorize 校验输入并返回 metadata，失败时给出原因", async () => {
  const missing = await _internal.openApiUsageAuthorize({ apiKey: "sk-test" })
  assert.equal(missing.type, "failed")
  assert.match(missing.error, /AK\/SK|AccessKey/)

  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: new URLSearchParams(init.body) })
    return jsonResponse({ response: { result_code: "OK", total: 0, usages: [] } })
  }
  try {
    const out = await _internal.openApiUsageAuthorize({
      apiKey: "sk-test",
      accessKeyId: "ak-1",
      accessKeySecret: "sk-secret",
      tokenId: "token-abc",
    })
    assert.equal(out.type, "success")
    assert.equal(out.key, "sk-test")
    assert.deepEqual(out.metadata, {
      openApiAccessKeyId: "ak-1",
      openApiAccessKeySecret: "sk-secret",
      openApiTokenId: "token-abc",
    })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].body.get("token_id"), "token-abc")
  } finally {
    globalThis.fetch = orig
  }

  globalThis.fetch = async () =>
    jsonResponse({ response: { result_code: "PERMISSION_DENIED", result_msg: "no permission", req_msg_id: "rid-2" } })
  try {
    const out = await _internal.openApiUsageAuthorize({
      apiKey: "sk-test",
      accessKeyId: "ak-1",
      accessKeySecret: "sk-secret",
      tokenId: "token-abc",
    })
    assert.equal(out.type, "failed")
    assert.match(out.error, /AK\/SK 验证失败/)
    assert.match(out.error, /PERMISSION_DENIED/)
  } finally {
    globalThis.fetch = orig
  }
})

test("auth.usage 有 AK/SK 时走官方 OpenAPI，并显示 token 用量", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push(String(url))
    return jsonResponse({
      response: {
        result_code: "OK",
        total: 1,
        usages: [{ model_id: "qwen3.8-max", call_count: 3, total_tokens: 1200, input_tokens: 800, output_tokens: 400, cache_tokens: 0 }],
      },
    })
  }
  try {
    const hooks = await MaasPlugin({})
    const u = await hooks.auth.usage(async () => ({
      type: "api",
      key: "sk-test",
      metadata: { openApiAccessKeyId: "ak", openApiAccessKeySecret: "sk", openApiTokenId: "token-1" },
    }))
    assert.equal(seen.length, 1)
    assert.match(seen[0], /openapi\.antdigital\.com\/gateway\.do/)
    assert.equal(u.windows[0].name, "近 7 天 Token 用量")
    assert.match(u.windows[0].display, /1,200 tokens/)
    assert.equal(u.error, undefined)
  } finally {
    globalThis.fetch = orig
  }
})

test("auth.usage 同时有 Cookie 与 AK/SK 时合并两种结果；单种失败不影响另一种", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("maas.antdigital.com")) {
      return jsonResponse({ success: true, data: { totalRemainingCredit: 99 } })
    }
    return jsonResponse({ response: { result_code: "OK", total: 1, usages: [{ model_id: "m1", call_count: 2, total_tokens: 30 }] } })
  }
  try {
    const hooks = await MaasPlugin({})
    const md = { consoleCookie: "sid=x", tenantId: "t1", openApiAccessKeyId: "ak", openApiAccessKeySecret: "sk", openApiTokenId: "token-1" }
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", metadata: md }))
    assert.equal(u.windows[0].name, "Credits")
    assert.equal(u.windows[0].balance, 99)
    assert.ok(u.windows.some((w) => w.name === "近 7 天 Token 用量"))
    assert.equal(u.plan, "Token Plan for Agent")

    globalThis.fetch = async (url) => {
      if (String(url).includes("maas.antdigital.com")) {
        return jsonResponse({ success: true, data: { totalRemainingCredit: 88 } })
      }
      return jsonResponse({ response: { result_code: "FORBIDDEN", result_msg: "ak/sk no permission" } })
    }
    const u2 = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", metadata: md }))
    assert.equal(u2.windows[0].name, "Credits")
    assert.equal(u2.windows[0].balance, 88)
    assert.ok(u2.windows.some((w) => w.name === "用量查询提示" && /OpenAPI/.test(w.display)))
  } finally {
    globalThis.fetch = orig
  }
})

test("auth.same 把同一 API Key / openApiTokenId 视为同一账号", async () => {
  const hooks = await MaasPlugin({})
  assert.equal(hooks.auth.same({ type: "api", key: "sk-a", metadata: {} }, { type: "api", key: "sk-a", metadata: { openApiTokenId: "token-1" } }), true)
  assert.equal(hooks.auth.same({ type: "api", key: "sk-a", metadata: { openApiTokenId: "token-1" } }, { type: "api", key: "sk-b", metadata: { openApiTokenId: "token-1" } }), true)
  assert.equal(hooks.auth.same({ type: "api", key: "sk-a", metadata: {} }, { type: "api", key: "sk-b", metadata: {} }), undefined)
})
