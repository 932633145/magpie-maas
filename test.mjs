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
    assert.equal(seen.length, 2)
    assert.equal(seen[0].auth, "Bearer sk-test")
    assert.match(seen[1].url, /after_id=m-one/)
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

test("clientBrowserLoginAuthorize: oauth 返回客户端浏览器可打开的 url，method=code，不启动服务器 Chrome", async () => {
  const hooks = await MaasPlugin({})
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  assert.equal(typeof oauth.authorize, "function")
  assert.match(oauth.label, /当前电脑的浏览器/)
  const flow = await oauth.authorize({ apiKey: "sk-test" })
  assert.equal(flow.method, "code")
  assert.equal(flow.url, "https://maas.antdigital.com/console/token-plan")
  assert.match(flow.instructions, /当前电脑的浏览器/)
  assert.match(flow.instructions, /dtmaas_user_info/)
  assert.equal(typeof flow.callback, "function")
})

test("clientBrowserLoginAuthorize.callback: 粘贴 tenantId+cookie JSON → 验证控制台后保存 metadata", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), cookie: init?.headers?.Cookie })
    return jsonResponse({ success: true, data: { totalRemainingCredit: 123 } })
  }
  try {
    const hooks = await MaasPlugin({})
    const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
    const flow = await oauth.authorize({ apiKey: "sk-test" })
    const out = await flow.callback(JSON.stringify({ tenantId: "t-1", cookie: "sid=abc; x=1", email: "a@b.com" }))
    assert.equal(out.type, "success")
    assert.equal(out.key, "sk-test")
    assert.equal(out.metadata.tenantId, "t-1")
    assert.equal(out.metadata.consoleCookie, "sid=abc; x=1")
    assert.equal(out.metadata.email, "a@b.com")
    assert.match(seen[0].url, /\/tenants\/t-1\/credit\/plan\/overview$/)
    assert.equal(seen[0].cookie, "sid=abc; x=1")
  } finally {
    globalThis.fetch = orig
  }
})

test("clientBrowserLoginAuthorize.callback: 无 Cookie/非法粘贴返回 failed", async () => {
  const hooks = await MaasPlugin({})
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  const flow = await oauth.authorize({ apiKey: "sk-test" })
  const out = await flow.callback("not-a-json")
  assert.equal(out.type, "failed")
  assert.match(out.error, /tenantId/)
})

test("_internal.parseBrowserLoginCode 支持 JSON / 竖线 / 两行格式", () => {
  assert.deepEqual(_internal.parseBrowserLoginCode('{"tenantId":"t1","cookie":"a=b; c=d"}'), { tenantId: "t1", cookie: "a=b; c=d", email: "" })
  assert.equal(_internal.parseBrowserLoginCode("t2|a=b; c=d").tenantId, "t2")
  assert.equal(_internal.parseBrowserLoginCode("t3\nCookie: a=b; c=d").cookie, "Cookie: a=b; c=d")
  assert.equal(_internal.parseBrowserLoginCode(""), null)
})
