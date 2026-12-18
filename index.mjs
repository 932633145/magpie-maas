/**
 * magpie-maas — Magpie provider plugin for Ant Digital DTMaaS (maas.antdigital.com)
 *
 *  - Sign-in:  DTMaaS API Key (Authorization: Bearer <key>)
 *  - Models:   GET https://maas-api.antdigital.com/v1/models
 *              (Anthropic-compatible, cursor paginated: display_name / max_input_tokens / max_tokens)
 *              falls back to the OpenAI-compatible list /compatible-mode/v1/models.
 *  - Usage:    DTMaaS console credit plan overview, showing the remaining Credits
 *              (`/api/v1/tenants/{tenantId}/credit/plan/overview`).
 *              The console API is cookie authenticated. The 浏览器登录 oauth method opens a
 *              dedicated Chrome/Edge window, lets the user sign in, then reads the cookies and
 *              `dtmaas_user_info` (tenantId) from that browser via CDP automatically.
 *
 * Provider id: dtmaas  →  model ids look like `dtmaas/qwen3.8-max`.
 */

import { spawn } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { createServer } from "node:net"

const PROVIDER = "dtmaas"
const API_BASE = "https://maas-api.antdigital.com/v1"
const OPENAI_MODELS_URL = "https://maas-api.antdigital.com/compatible-mode/v1/models"
const CONSOLE_BASE = "https://maas.antdigital.com"
const UA = "magpie-maas/0.1.0"
const TIMEOUT_MS = 20000

const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMyZjZiZmYiLz48cGF0aCBkPSJNMTQgNDVWMTloN2wxMSAxNSAxMS0xNWg3djI2aC03VjMwTDMyIDQyIDIxIDMwdjE1eiIgZmlsbD0iI2ZmZiIvPjwvc3ZnPg=="

function toNumber(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v)
  return undefined
}

function fmtNum(n) {
  const x = toNumber(n)
  if (x === undefined) return String(n ?? "")
  return Math.round(x).toLocaleString("en-US")
}

function bearerHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": UA,
  }
}

async function readJsonResponse(res) {
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { text, json }
}

/** Anthropic-compatible model list: GET /v1/models (cursor paginated). */
async function fetchAnthropicModels(apiKey) {
  const out = []
  let afterId = ""
  for (let page = 0; page < 200; page++) {
    const u = new URL(API_BASE + "/models")
    u.searchParams.set("limit", "200")
    if (afterId) u.searchParams.set("after_id", afterId)
    const res = await fetch(u, { headers: bearerHeaders(apiKey), signal: AbortSignal.timeout(TIMEOUT_MS) })
    const { text, json } = await readJsonResponse(res)
    if (!res.ok) {
      const msg = json?.error?.message || json?.message || text.slice(0, 200)
      throw new Error(`DTMaaS /v1/models HTTP ${res.status}: ${msg}`)
    }
    if (!json || !Array.isArray(json.data)) throw new Error("DTMaaS /v1/models 返回格式异常")
    out.push(...json.data)
    if (!json.has_more || !json.last_id || json.last_id === afterId) break
    afterId = json.last_id
  }
  return out
}

/** OpenAI-compatible model list: GET /compatible-mode/v1/models (single page). */
async function fetchOpenAIModels(apiKey) {
  const res = await fetch(OPENAI_MODELS_URL, { headers: bearerHeaders(apiKey), signal: AbortSignal.timeout(TIMEOUT_MS) })
  const { text, json } = await readJsonResponse(res)
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || text.slice(0, 200)
    throw new Error(`DTMaaS compatible-mode/v1/models HTTP ${res.status}: ${msg}`)
  }
  if (!json || !Array.isArray(json.data)) throw new Error("DTMaaS compatible-mode/v1/models 返回格式异常")
  return json.data
}

async function listModels(apiKey) {
  let firstError
  try {
    const listed = await fetchAnthropicModels(apiKey)
    if (listed.length) return listed
  } catch (err) {
    firstError = err
  }
  try {
    return await fetchOpenAIModels(apiKey)
  } catch (err) {
    throw firstError || err
  }
}

/** Turn one upstream model record into an OpenCode/Magpie Model object. */
function normalizeModel(m, prev) {
  if (!m || m.id == null) return null
  const id = String(m.id)
  const base = prev && typeof prev === "object" ? prev : {}
  const out = { ...base, id, name: m.display_name || m.name || base.name || id }

  const ctx = toNumber(m.max_input_tokens ?? m.context_length ?? m.context_window)
  const outMax = toNumber(m.max_tokens ?? m.max_output_tokens ?? m.max_output)
  if (ctx !== undefined || outMax !== undefined) {
    out.limit = { ...(base.limit || {}) }
    if (ctx !== undefined) out.limit.context = ctx
    if (outMax !== undefined) out.limit.output = outMax
  }

  if (typeof m.created_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(m.created_at)) {
    out.release_date = m.created_at.slice(0, 10)
  } else if (toNumber(m.created) !== undefined && Number(m.created) > 0) {
    out.release_date = new Date(Number(m.created) * 1000).toISOString().slice(0, 10)
  }

  return out
}

/** POST-format response: either {success:true,data} or the data object directly. */
function unwrapConsole(json) {
  if (json == null || typeof json !== "object") return null
  if (json.success === false) throw new Error(json.errorMsg || json.errorDetail || "DTMaaS console error")
  if ("data" in json && json.data !== undefined) return json.data
  return json
}

async function fetchCreditOverview(tenantId, cookie) {
  const url = `${CONSOLE_BASE}/api/v1/tenants/${encodeURIComponent(tenantId)}/credit/plan/overview`
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      Cookie: cookie,
      "User-Agent": UA,
      Referer: `${CONSOLE_BASE}/console/token-plan`,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const { text, json } = await readJsonResponse(res)
  if (!res.ok) {
    const msg = json?.errorMsg || json?.errorDetail || text.slice(0, 200)
    throw new Error(`HTTP ${res.status}${msg ? ": " + msg : ""}`)
  }
  const data = unwrapConsole(json)
  if (!data || typeof data !== "object") throw new Error("credit plan overview 返回格式异常")
  return data
}

/** credit plan overview → magpie auth.usage result. */
function usageFromOverview(d, tenantId) {
  const total = toNumber(d.totalCredit)
  const remaining = toNumber(d.totalRemainingCredit) ?? toNumber(d.totalRemainCredit)
  const used = toNumber(d.totalConsumedCredit) ?? (total !== undefined && remaining !== undefined ? total - remaining : undefined)
  const monthly = toNumber(d.monthlyConsumedCredit)

  const windows = []

  if (remaining !== undefined) {
    const w = {
      name: "Credits",
      balance: remaining,          // 预付钱包: routing reads this number
      balanceText: fmtNum(remaining), // display text: "剩余 6,291 积分"
      unit: "credits",
    }
    if (total !== undefined) w.limit = total
    windows.push(w)
  } else if (total !== undefined && used !== undefined) {
    windows.push({
      name: "Credits",
      used: total > 0 ? (100 * used) / total : 0,
      amount: used,
      limit: total,
      unit: "credits",
      display: `${fmtNum(used)} / ${fmtNum(total)} credits`,
    })
  }

  if (monthly !== undefined) {
    windows.push({
      name: "本月已消费 Credits",
      aside: true,
      display: `${fmtNum(monthly)} credits`,
    })
  }

  const packages = Array.isArray(d.activePackages) ? d.activePackages : []
  for (const p of packages) {
    if (!p || typeof p !== "object") continue
    const pTotal = toNumber(p.totalCredit)
    const pRemain = toNumber(p.remainingCredit)
    const pUsed = toNumber(p.usedCredit)
    const name = p.packageDisplayName || p.packageName || p.packageCode || "Credits 套餐"
    const w = { name, aside: true, unit: "credits" }
    if (pTotal !== undefined) w.limit = pTotal
    if (pUsed !== undefined) w.amount = pUsed
    if (pTotal !== undefined && pUsed !== undefined) {
      w.used = pTotal > 0 ? (100 * pUsed) / pTotal : 0
       w.display = `${fmtNum(pRemain ?? pTotal - pUsed)} / ${fmtNum(pTotal)} credits`
    }
    if (p.expireTime) w.resetsAt = String(p.expireTime)
    windows.push(w)
  }

  const out = { windows }
  if (tenantId) out.user = String(tenantId)
  out.plan = "Token Plan for Agent"
  return out
}

function looksLikeConsoleSessionMissing(err) {
  const s = String(err?.message || "")
  return /HTTP 403|Forbidden|verifyUserSession|errorCode":10002/.test(s)
}

// ---------------------------------------------------------------------------
// 浏览器登录（Chrome/Edge + CDP）
//
// 「浏览器登录」打开一个专用 Chrome/Edge 窗口（独立 user-data-dir，可复用登录态），
// 用户在里面正常登录 maas.antdigital.com；插件通过 Chrome DevTools Protocol 读：
//   - Network.getCookies → 控制台会话 Cookie（含 HttpOnly）
//   - localStorage['dtmaas_user_info'] → tenantId / userId / email
// 然后自动把 {consoleCookie, tenantId} 写进账号 metadata，auth.usage 就能读剩余积分。
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function browserCandidates() {
  const list = []
  if (process.env.MAGPIE_MAAS_BROWSER) list.push(process.env.MAGPIE_MAAS_BROWSER)
  if (process.platform === "win32") {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean)
    for (const root of roots) {
      list.push(joinPath(root, "Google", "Chrome", "Application", "chrome.exe"))
      list.push(joinPath(root, "Microsoft", "Edge", "Application", "msedge.exe"))
    }
    list.push("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
    list.push("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe")
    list.push("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")
    list.push("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe")
    list.push(joinPath(homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"))
  } else if (process.platform === "darwin") {
    list.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    list.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")
  } else {
    list.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge")
  }
  return [...new Set(list)]
}

function findBrowser() {
  for (const p of browserCandidates()) {
    try {
      if (p && existsSync(p)) return p
    } catch {}
  }
  return null
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function openCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WebSocket(wsUrl)
    } catch (err) {
      reject(err)
      return
    }
    const pending = new Map()
    let seq = 0
    ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data))
      } catch {
        return
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
        else p.resolve(msg.result)
      }
    })
    ws.addEventListener("open", () =>
      resolve({
        ws,
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = ++seq
            pending.set(id, { resolve: res, reject: rej })
            ws.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          try { ws.close() } catch {}
        },
      })
    )
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连接失败")))
  })
}

function ensureProfileDir(preferred) {
  const candidates = []
  if (preferred) candidates.push(preferred)
  candidates.push(joinPath(tmpdir(), "magpie-maas-login-profile"))
  try { candidates.push(joinPath(process.cwd(), "magpie-maas-login-profile")) } catch {}
  try { candidates.push(joinPath(homedir(), ".magpie-maas-login-profile")) } catch {}
  let lastErr = null
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true })
      return dir
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(`无法创建浏览器登录配置目录（试过 ${candidates.join(" | ")}）：${lastErr?.message || "未知错误"}`)
}

async function startBrowserLogin({ profileDir } = {}) {
  const exe = findBrowser()
  if (!exe) throw new Error("找不到 Chrome 或 Edge 浏览器（可设环境变量 MAGPIE_MAAS_BROWSER 指向 chrome.exe）")
  const dir = ensureProfileDir(profileDir)
  const port = await getFreePort()
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1200,900",
    `${CONSOLE_BASE}/console/token-plan`,
  ]
  const proc = spawn(exe, args, { stdio: "ignore" })
  proc.on("error", () => {})
  const started = Date.now()
  let up = false
  while (Date.now() - started < 20000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (r.ok) { up = true; break }
    } catch {}
    await sleep(300)
  }
  if (!up) {
    try { proc.kill() } catch {}
    throw new Error("浏览器启动超时：没有等到调试端口")
  }
  return { proc, port, exe, dir }
}

function stopBrowserLogin(state) {
  try { state?.proc?.kill() } catch {}
}

async function getBrowserPage(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`)
    if (!r.ok) return null
    const list = await r.json()
    return list.find((t) => t.type === "page" && String(t.url || "").includes("antdigital")) || list.find((t) => t.type === "page") || null
  } catch {
    return null
  }
}

async function readBrowserCookie(cdp) {
  try { await cdp.send("Network.enable", {}) } catch {}
  const r = await cdp.send("Network.getCookies", {
    urls: [CONSOLE_BASE + "/", CONSOLE_BASE + "/console/token-plan"],
  })
  const cookies = Array.isArray(r?.cookies) ? r.cookies : []
  const m = new Map()
  for (const c of cookies) m.set(c.name, c.value)
  return [...m].map(([k, v]) => `${k}=${v}`).join("; ")
}

async function waitForBrowserLogin(state, { timeoutMs = 300000, intervalMs = 1500, signal } = {}) {
  const started = Date.now()
  let cdp = null
  try {
    while (Date.now() - started < timeoutMs) {
      if (signal?.aborted) return { ok: false, error: "已取消浏览器登录" }
      try {
        if (!cdp) {
          const page = await getBrowserPage(state.port)
          if (page?.webSocketDebuggerUrl) cdp = await openCdp(page.webSocketDebuggerUrl)
        }
        if (cdp) {
          const ev = await cdp.send("Runtime.evaluate", {
            expression: "(()=>{try{return localStorage.getItem('dtmaas_user_info')}catch(e){return null}})()",
            returnByValue: true,
          })
          const raw = ev?.result?.value
          if (typeof raw === "string" && raw) {
            let info = null
            try { info = JSON.parse(raw) } catch {}
            const tenantId = String(info?.tenantId || info?.userId || info?.uid || info?.id || "").trim()
            if (tenantId) {
              const cookie = await readBrowserCookie(cdp)
              if (cookie) return { ok: true, tenantId, cookie, userInfo: info }
            }
          }
        }
      } catch {
        cdp = null
      }
      await sleep(intervalMs)
    }
    return { ok: false, error: "浏览器登录超时：请重新点击「浏览器登录」再试" }
  } finally {
    try { cdp?.close() } catch {}
  }
}

async function browserLoginAuthorize(inputs) {
  const apiKey = String(inputs?.apiKey || "").trim()
  if (!apiKey) throw new Error("请先填 DTMaaS API Key（和 API Key 登录同一个 Key）")
  const state = await startBrowserLogin()
  return {
    url: `${CONSOLE_BASE}/console/token-plan`,
    instructions: "已弹出专用浏览器登录窗口（独立 Chrome/Edge 配置）。请在这个窗口里登录 maas.antdigital.com 控制台；登录成功后会自动读取 Cookie 和租户 ID，无需手填。若同时弹出了普通浏览器标签页，请忽略它，用专用窗口。",
    method: "auto",
    async callback(_code, opts = {}) {
      try {
        const r = await waitForBrowserLogin(state, { signal: opts?.signal })
        if (!r.ok) return { type: "failed", error: r.error }
        let verified = false
        try { await fetchCreditOverview(r.tenantId, r.cookie); verified = true } catch {}
        const email = r.userInfo?.email || r.userInfo?.userEmail || r.userInfo?.mail || ""
        return {
          type: "success",
          key: apiKey,
          metadata: {
            consoleCookie: r.cookie,
            tenantId: r.tenantId,
            ...(email ? { email: String(email) } : {}),
            ...(verified ? {} : { consoleVerified: false }),
          },
        }
      } catch (err) {
        return { type: "failed", error: `浏览器登录失败：${err.message}` }
      } finally {
        stopBrowserLogin(state)
      }
    },
  }
}

function parseBrowserLoginCode(raw) {
  const text = String(raw || "").trim()
  if (!text) return null
  try {
    const obj = JSON.parse(text)
    if (obj && typeof obj === "object") {
      const tenantId = String(obj.tenantId ?? obj.tenant_id ?? obj.userId ?? "").trim()
      const cookie = String(obj.cookie ?? obj.consoleCookie ?? "").trim()
      const email = String(obj.email ?? obj.userEmail ?? "").trim()
      if (tenantId && cookie) return { tenantId, cookie, email }
    }
  } catch {}
  // 容忍 1) "tenantId|cookie" 或 2) 两行：第一行 tenantId，第二行整行 cookie
  if (text.includes("|")) {
    const i = text.indexOf("|")
    const tenantId = text.slice(0, i).trim()
    const cookie = text.slice(i + 1).trim()
    if (tenantId && cookie) return { tenantId, cookie, email: "" }
  }
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  if (lines.length >= 2 && lines[0].length <= 64 && !lines[0].includes("=")) {
    return { tenantId: lines[0], cookie: lines.slice(1).join(" "), email: "" }
  }
  return null
}

/**
 * 云端（或任何 Magpie 不在用户电脑上）的浏览器登录。
 *
 * 不能用服务器上的 Chrome：服务器没有桌面浏览器，就算有也不是用户登录态。
 * 改为让 magpie 在「用户当前电脑的浏览器」里打开 DTMaaS 控制台（oauth 的 url 由
 * 客户端浏览器打开），用户登录后把控制台里的一小段 JSON（tenantId + Cookie）粘回来。
 */
async function clientBrowserLoginAuthorize(inputs) {
  const apiKey = String(inputs?.apiKey || "").trim()
  if (!apiKey) throw new Error("请先填 DTMaaS API Key（和 API Key 登录同一个 Key）")
  const snippet =
    "const i=JSON.parse(localStorage.getItem('dtmaas_user_info')||'{}');" +
    "copy(JSON.stringify({tenantId:i.tenantId||i.userId||'',email:i.email||'',cookie:document.cookie}))"

  return {
    url: `${CONSOLE_BASE}/console/token-plan`,
    instructions:
      "已在你当前电脑的浏览器打开 DTMaaS 控制台（不是在服务器上开浏览器）。登录后按 F12 打开开发者工具 → Console（控制台），粘贴下面这行回车，它会把结果复制到剪贴板；回到这里把整段 JSON 粘到输入框提交：\n" +
      snippet + "\n" +
      "如果提示 Cookie 不完整（HTTP 403）：F12 → Network → 刷新页面 → 点任一 maas.antdigital.com 的请求 → Headers → Request Headers → 复制 Cookie 那一整行，把它填进 JSON 的 cookie 字段再提交。",
    method: "code",
    async callback(code) {
      const parsed = parseBrowserLoginCode(code)
      if (!parsed) {
        return {
          type: "failed",
          error: "没看懂粘贴的内容：请粘贴上一步控制台打印出的整段 JSON（含 tenantId 和 cookie 两个字段）。",
        }
      }
      try {
        await fetchCreditOverview(parsed.tenantId, parsed.cookie)
      } catch (err) {
        return {
          type: "failed",
          error: "Cookie 或租户 ID 未通过控制台验证：\n" + (err?.message || String(err)) + "\n请重新登录，按提示用 Network 面板里的完整 Cookie 再试。",
        }
      }
      return {
        type: "success",
        key: apiKey,
        metadata: {
          consoleCookie: parsed.cookie,
          tenantId: parsed.tenantId,
          ...(parsed.email ? { email: parsed.email } : {}),
        },
      }
    },
  }
}

export default async function MaasPlugin(_input, _options) {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "蚂蚁数科 DTMaaS",
        npm: "@ai-sdk/openai-compatible",
        api: API_BASE,
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      methods: [
        {
          type: "api",
          label: "DTMaaS API Key",
          placeholder: "sk-...（maas.antdigital.com 控制台 › API Key）",
        },
        {
          type: "oauth",
          label: "浏览器登录（在当前电脑的浏览器打开）",
          prompts: [
            {
              type: "text",
              key: "apiKey",
              message: "DTMaaS API Key（和 API Key 登录用同一个 Key，登录成功后会合并到这个账号）",
              placeholder: "sk-...",
            },
          ],
          authorize: clientBrowserLoginAuthorize,
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return {}
        return { baseURL: API_BASE, apiKey: auth.key }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return { windows: [] }
        const md = auth.metadata || {}
        const cookie = String(md.consoleCookie || md.cookie || "").trim()
        const tenantId = String(md.tenantId || "").trim()
        if (!cookie || !tenantId) {
          return {
            windows: [],
            error: "还没有控制台会话：点「浏览器登录（自动获取 Cookie / 租户 ID）」授权一次，就能读剩余积分",
          }
        }
        try {
          const d = await fetchCreditOverview(tenantId, cookie)
          return usageFromOverview(d, tenantId)
        } catch (err) {
          const msg = looksLikeConsoleSessionMissing(err)
            ? "控制台 Cookie 已失效或没有权限（HTTP 403）"
            : `剩余积分读取失败：${err.message}`
          return { windows: [], error: msg }
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx = {}) {
        const auth = ctx?.auth
        if (auth?.type !== "api") return provider?.models || {}
        try {
          const list = await listModels(auth.key)
          if (!list.length) return provider?.models || {}
          const prev = provider?.models || {}
          const out = {}
          for (const m of list) {
            const obj = normalizeModel(m, prev[m.id])
            if (obj) out[obj.id] = obj
          }
          return Object.keys(out).length ? out : (provider?.models || {})
        } catch (err) {
          const fallback = Object.assign({}, provider?.models || {})
          fallback[Symbol.for("magpie.fellBack")] = true
          fallback[Symbol.for("magpie.fellBackWhy")] = `DTMaaS 模型列表获取失败：${err.message}`
          return fallback
        }
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  API_BASE,
  OPENAI_MODELS_URL,
  CONSOLE_BASE,
  fetchAnthropicModels,
  fetchOpenAIModels,
  listModels,
  normalizeModel,
  usageFromOverview,
  fetchCreditOverview,
  unwrapConsole,
  findBrowser,
  getFreePort,
  openCdp,
  startBrowserLogin,
  stopBrowserLogin,
  getBrowserPage,
  waitForBrowserLogin,
  readBrowserCookie,
  browserLoginAuthorize,
  parseBrowserLoginCode,
  clientBrowserLoginAuthorize,
}
