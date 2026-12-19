/**
 * magpie-maas — Magpie provider plugin for Ant Digital DTMaaS (maas.antdigital.com)
 *
 *  - Sign-in:  DTMaaS API Key (Authorization: Bearer <key>)
 *  - Models:   GET https://maas-api.antdigital.com/v1/models
 *              (Anthropic-compatible, cursor paginated: display_name / max_input_tokens / max_tokens)
 *              falls back to the OpenAI-compatible list /compatible-mode/v1/models.
 *  - Usage:    Two ways:
 *              1. Official OpenAPI `antdigital.dtmaas.apikey.usage.query` (AK/SK HmacSHA1
 *                 signed, endpoint openapi.antdigital.com) — per-model calls / tokens,
 *                 no cookie needed. The account metadata keeps the service account
 *                 AK/SK and the queried API Key ID (token-xxx).
 *              2. DTMaaS console credit plan overview, showing the remaining Credits
 *                 (`/api/v1/tenants/{tenantId}/credit/plan/overview`). The console API is
 *                 cookie authenticated. The 浏览器登录 oauth method opens a dedicated
 *                 Chrome/Edge window, lets the user sign in, then reads the cookies and
 *                 `dtmaas_user_info` (tenantId) from that browser via CDP automatically.
 *
 * Provider id: dtmaas  →  model ids look like `dtmaas/qwen3.8-max`.
 */

import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { createServer } from "node:net"

const PROVIDER = "dtmaas"
const API_BASE = "https://maas-api.antdigital.com/v1"
const OPENAI_MODELS_URL = "https://maas-api.antdigital.com/compatible-mode/v1/models"
const CONSOLE_BASE = "https://maas.antdigital.com"
const FREE_MODELS_URL = "https://maas.antdigital.com/api/v1/model-service/public/page-list"
const OPENAPI_BASE = "https://openapi.antdigital.com"
const OPENAPI_PATH = "/gateway.do"
const OPENAPI_ACTION = "antdigital.dtmaas.apikey.usage.query"
const OPENAPI_VERSION = "1.0"
const OPENAPI_PRODUCT_INSTANCE_ID = "dtmaas-prod"
const OPENAPI_USAGE_DAYS = 7
const OPENAPI_USAGE_PAGE_SIZE = 20
const UA = "magpie-maas/0.1.6"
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
  // 不要四舍五入成整数：控制台 8,999.9913 → 8,999.99，0.0087 → 0.01
  return x.toLocaleString("en-US", { maximumFractionDigits: 2 })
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

/** Anthropic-compatible model list: GET /v1/models (cursor paginated).
 *  API 规定 limit 最大 100（传 200 会 HTTP 400 "limit must be between 1 and 100"），
 *  否则会一直失败并只能退到信息更少的 compatible-mode 列表。 */
async function fetchAnthropicModels(apiKey) {
  const out = []
  let afterId = ""
  for (let page = 0; page < 200; page++) {
    const u = new URL(API_BASE + "/models")
    u.searchParams.set("limit", "100")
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

/**
 * 从 DTMaaS 模型市场（公开接口）读取当前「免费」筛选的模型 id。
 * 该接口与 /v1/models 不同：/v1/models 不返回价格/免费字段；
 * 模型市场 API 的 ?free=true 返回「限时免费」的模型（目前 5 个，其中 4 个在 API 列表里）。
 */
async function fetchFreeModelNames() {
  const names = new Set()
  let total = null
  for (let page = 1; page <= 20; page++) {
    const u = new URL(FREE_MODELS_URL)
    u.searchParams.set("free", "true")
    u.searchParams.set("page", String(page))
    u.searchParams.set("pageSize", "100")
    const res = await fetch(u, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    const { text, json } = await readJsonResponse(res)
    if (!res.ok) throw new Error(`DTMaaS 模型市场 HTTP ${res.status}: ${text.slice(0, 200)}`)
    const items = json?.data?.items
    if (!Array.isArray(items)) throw new Error("DTMaaS 模型市场返回格式异常")
    for (const it of items) {
      if (it && it.name) names.add(String(it.name).toLowerCase())
    }
    total = toNumber(json.data.total) ?? total
    if (items.length < 100 || (total !== undefined && page * 100 >= total)) break
  }
  return names
}

/** Turn one upstream model record into an OpenCode/Magpie Model object. */
function normalizeModel(m, prev, isFree = false) {
  if (!m || m.id == null) return null
  const id = String(m.id)
  const base = prev && typeof prev === "object" ? prev : {}
  const out = { ...base, id, name: m.display_name || m.name || base.name || id }

  // Magpie 的模型元数据：free=true 才会在「免费」筛选里算免费；tag 是模型选择器里的小标签。
  if (isFree) {
    out.free = true
    out.tag = "限时免费"
  } else {
    delete out.free
    if (out.tag === "限时免费") delete out.tag
  }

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
    // 真实接口不返回 usedCredit（只有 totalCredit/remainingCredit）；用差额算已用，
    // 否则像 0.01/2000 这样的消费会显示成 0。
    const pUsed = toNumber(p.usedCredit) ?? (pTotal !== undefined && pRemain !== undefined ? Math.max(0, pTotal - pRemain) : undefined)
    const name = p.packageDisplayName || p.packageName || p.packageCode || "Credits 套餐"
    const w = { name, aside: true, unit: "credits" }
    if (pTotal !== undefined) w.limit = pTotal
    if (pUsed !== undefined) w.amount = pUsed
    if (pTotal !== undefined && pUsed !== undefined) {
      w.used = pTotal > 0 ? (100 * pUsed) / pTotal : 0
      w.display = `${fmtNum(pRemain ?? pTotal - pUsed)} / ${fmtNum(pTotal)} credits`
    }
    if (p.expireTime) w.resetsAt = String(p.expireTime)
    else {
      const expireDays = toNumber(p.expireDays)
      if (expireDays !== undefined) w.resetsAt = new Date(Date.now() + expireDays * 86400000).toISOString()
    }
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
// 官方 OpenAPI 用量查询（服务账号 AK/SK + HmacSHA1 签名）
//
// 文档：antdigital.dtmaas.apikey.usage.query
//   POST https://openapi.antdigital.com/gateway.do
//   鉴权：服务账号 AK/SK 请求签名（不是 MaaS API Key，也不是控制台 Cookie）
//   参数：product_instance_id=dtmaas-prod、token_id=token-xxx（API Key ID）、
//         start_time / end_time（带时区，5 分钟对齐，跨度 ≤ 90 天，最近 3 个月）
//   返回：按模型汇总的 callCount / totalTokens / inputTokens / outputTokens / cacheTokens
//         （不返回 Credits 或消费金额）
// 签名算法与官方 Java SDK（antchain-util / tea）一致：
//   1. query + body 字段按 key 字典序排序，用 AntchainUtils.urlEncode 编码后拼 a=b&c=d
//   2. HmacSHA1(content, accessKeySecret) → Base64，作为 query 的 sign
//   3. body 用 application/x-www-form-urlencoded 发送
// ---------------------------------------------------------------------------

function percentEncodeChar(ch) {
  return "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")
}

/** java.net.URLEncoder.encode(value, "UTF-8") */
function javaUrlEncoderEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()]/g, percentEncodeChar)
    .replace(/~/g, "%7E")
    .replace(/%20/g, "+")
}

/** com.antgroup.antchain.openapi.antchain.util.AntchainUtils.urlEncode */
function antchainUrlEncode(value) {
  return javaUrlEncoderEncode(value)
    .replace(/\+/g, "%20")
    .replace(/\*/g, "%2A")
    .replace(/%7E/g, "~")
}

function openApiTimestamp(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z")
}

function formatOffsetDateTime(ms, offsetMinutes = 480) {
  const d = new Date(ms + offsetMinutes * 60000)
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+08:00`
}

/** Last N days ending at the latest completed 5-minute boundary (Beijing time). */
function openApiUsageRange(now = new Date(), days = OPENAPI_USAGE_DAYS) {
  const FIVE_MIN_MS = 5 * 60 * 1000
  const endMs = Math.floor(now.getTime() / FIVE_MIN_MS) * FIVE_MIN_MS
  const startMs = endMs - days * 24 * 60 * 60 * 1000
  return {
    startTime: formatOffsetDateTime(startMs),
    endTime: formatOffsetDateTime(endMs),
    startMs,
    endMs,
  }
}

function buildOpenApiUsageRequest({
  accessKeyId,
  accessKeySecret,
  tokenId,
  startTime,
  endTime,
  pageNum = 1,
  pageSize = OPENAPI_USAGE_PAGE_SIZE,
  sortBy = "callCount",
  sortOrder = "desc",
  now = new Date(),
  reqMsgId,
  productInstanceId = OPENAPI_PRODUCT_INSTANCE_ID,
}) {
  if (!accessKeyId || !accessKeySecret) throw new Error("缺少服务账号 AccessKey ID / AccessKey Secret")
  if (!tokenId) throw new Error("缺少要查询的 API Key ID（token-xxx）")
  if (!startTime || !endTime) throw new Error("缺少查询时间范围")
  const query = {
    method: OPENAPI_ACTION,
    version: OPENAPI_VERSION,
    sign_type: "HmacSHA1",
    req_time: openApiTimestamp(now),
    req_msg_id: reqMsgId || randomBytes(16).toString("hex"),
    access_key: accessKeyId,
    base_sdk_version: "TeaSDK-2.0",
    sdk_version: "1.0.0",
    _prod_code: "DTMAAS",
    _prod_channel: "default",
  }
  const body = {
    product_instance_id: productInstanceId,
    token_id: tokenId,
    start_time: startTime,
    end_time: endTime,
    sort_by: sortBy,
    sort_order: sortOrder,
    page_num: pageNum,
    page_size: pageSize,
  }
  // Common.query skips empty values; keep the signed map and the form body in step.
  const fields = Object.entries(body).filter(([, v]) => v !== undefined && v !== null && v !== "")
  const signedParams = { ...query }
  for (const [k, v] of fields) signedParams[k] = String(v)
  const content = Object.keys(signedParams)
    .sort()
    .map((k) => `${antchainUrlEncode(k)}=${antchainUrlEncode(signedParams[k])}`)
    .join("&")
  const sign = createHmac("sha1", accessKeySecret).update(content, "utf8").digest("base64")
  const allQuery = { ...query, sign }
  const queryString = Object.keys(allQuery)
    .map((k) => `${javaUrlEncoderEncode(k)}=${javaUrlEncoderEncode(allQuery[k])}`)
    .join("&")
  const formBody = fields
    .map(([k, v]) => `${javaUrlEncoderEncode(k)}=${javaUrlEncoderEncode(String(v))}`)
    .join("&")
  return {
    url: `${OPENAPI_BASE}${OPENAPI_PATH}?${queryString}`,
    body: formBody,
    content,
    sign,
  }
}

function normalizeOpenApiUsageItem(it) {
  const modelId = String(it?.model_id ?? it?.modelId ?? "").trim()
  return {
    modelId,
    callCount: toNumber(it?.call_count ?? it?.callCount),
    totalTokens: toNumber(it?.total_tokens ?? it?.totalTokens),
    inputTokens: toNumber(it?.input_tokens ?? it?.inputTokens),
    outputTokens: toNumber(it?.output_tokens ?? it?.outputTokens),
    cacheTokens: toNumber(it?.cache_tokens ?? it?.cacheTokens),
  }
}

async function fetchOpenApiUsage(opts, fetchImpl = fetch) {
  const req = buildOpenApiUsageRequest(opts)
  const res = await fetchImpl(req.url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
    },
    body: req.body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const { text, json } = await readJsonResponse(res)
  const resp = json?.response
  if (!res.ok) {
    const msg = resp?.result_msg || json?.error?.message || text.slice(0, 200)
    throw new Error(`DTMaaS OpenAPI HTTP ${res.status}${msg ? ": " + msg : ""}`)
  }
  if (!resp || typeof resp !== "object") {
    const msg = json?.error?.message || text.slice(0, 200)
    throw new Error(`DTMaaS OpenAPI 返回格式异常${msg ? ": " + msg : ""}`)
  }
  const code = String(resp.result_code ?? resp.resultCode ?? "")
  if (code.toLowerCase() !== "ok") {
    const msg = resp.result_msg ?? resp.resultMsg ?? ""
    const reqId = resp.req_msg_id ?? resp.reqMsgId ?? ""
    throw new Error(`DTMaaS OpenAPI ${code || "ERROR"}${msg ? ": " + msg : ""}${reqId ? ` (req_msg_id=${reqId})` : ""}`)
  }
  const usages = Array.isArray(resp.usages) ? resp.usages.map(normalizeOpenApiUsageItem) : []
  return {
    total: toNumber(resp.total) ?? usages.length,
    sortBy: String(resp.sort_by ?? resp.sortBy ?? ""),
    sortOrder: String(resp.sort_order ?? resp.sortOrder ?? ""),
    usages,
  }
}

async function fetchOpenApiUsageAll(opts, fetchImpl = fetch) {
  const usages = []
  let total = 0
  const pageSize = opts.pageSize || OPENAPI_USAGE_PAGE_SIZE
  for (let pageNum = 1; pageNum <= 50; pageNum++) {
    const r = await fetchOpenApiUsage({ ...opts, pageNum, pageSize }, fetchImpl)
    total = r.total
    usages.push(...r.usages)
    if (!r.usages.length || usages.length >= r.total) break
  }
  return { total: total || usages.length, usages }
}

function fmtInt(n) {
  const x = toNumber(n)
  if (x === undefined) return "-"
  return Math.round(x).toLocaleString("en-US")
}

/** Official OpenAPI usage result → Magpie auth.usage windows. */
function usageFromOpenApi(result, meta = {}) {
  const usages = Array.isArray(result?.usages) ? result.usages.filter((u) => u && typeof u === "object") : []
  const sumOf = (key) => {
    let sum = 0
    let any = false
    for (const u of usages) {
      const v = toNumber(u[key])
      if (v !== undefined) {
        sum += v
        any = true
      }
    }
    return any ? sum : undefined
  }
  const totalTokens = sumOf("totalTokens")
  const totalCalls = sumOf("callCount")
  const inputTokens = sumOf("inputTokens")
  const outputTokens = sumOf("outputTokens")
  const cacheTokens = sumOf("cacheTokens")
  const days = meta.days ?? OPENAPI_USAGE_DAYS

  const summary = []
  if (totalTokens !== undefined) summary.push(`${fmtInt(totalTokens)} tokens`)
  if (totalCalls !== undefined) summary.push(`${fmtInt(totalCalls)} 次调用`)
  const windows = [
    {
      name: `近 ${days} 天 Token 用量`,
      display: summary.join(" · ") || "暂无数据",
      text: true,
    },
  ]

  const detail = []
  if (inputTokens !== undefined) detail.push(`输入 ${fmtInt(inputTokens)}`)
  if (outputTokens !== undefined) detail.push(`输出 ${fmtInt(outputTokens)}`)
  if (cacheTokens !== undefined) detail.push(`缓存 ${fmtInt(cacheTokens)}`)
  if (detail.length) {
    windows.push({ name: "Token 明细", display: detail.join(" / "), text: true, aside: true })
  }

  const TOP_MODELS = 3
  const sorted = usages
    .filter((u) => u.modelId)
    .slice()
    .sort((a, b) => (toNumber(b.totalTokens) ?? 0) - (toNumber(a.totalTokens) ?? 0) || (toNumber(b.callCount) ?? 0) - (toNumber(a.callCount) ?? 0))
  for (const m of sorted.slice(0, TOP_MODELS)) {
    const parts = []
    if (m.totalTokens !== undefined) parts.push(`${fmtInt(m.totalTokens)} tokens`)
    if (m.callCount !== undefined) parts.push(`${fmtInt(m.callCount)} 次`)
    windows.push({ name: m.modelId, display: parts.join(" · ") || "-", text: true, aside: true })
  }
  if (sorted.length > TOP_MODELS) {
    windows.push({ name: "其它模型", display: `另有 ${sorted.length - TOP_MODELS} 个模型`, text: true, aside: true })
  }

  const out = { windows }
  if (meta.tokenId) out.user = String(meta.tokenId)
  return out
}

async function openApiUsageAuthorize(inputs) {
  const apiKey = String(inputs?.apiKey || "").trim()
  const accessKeyId = String(inputs?.accessKeyId || "").trim()
  const accessKeySecret = String(inputs?.accessKeySecret || "").trim()
  const tokenId = String(inputs?.tokenId || "").trim()
  if (!apiKey) return { type: "failed", error: "请先填 DTMaaS API Key（用于模型调用，sk-...）" }
  if (!accessKeyId || !accessKeySecret) return { type: "failed", error: "请填服务账号 AccessKey ID 和 AccessKey Secret（AK/SK）" }
  if (!tokenId) return { type: "failed", error: "请填要查询用量的 API Key ID（token-xxx）" }
  try {
    const range = openApiUsageRange()
    await fetchOpenApiUsage({
      accessKeyId,
      accessKeySecret,
      tokenId,
      startTime: range.startTime,
      endTime: range.endTime,
      pageNum: 1,
      pageSize: 1,
    })
  } catch (err) {
    return { type: "failed", error: `AK/SK 验证失败：${err?.message || String(err)}` }
  }
  return {
    type: "success",
    key: apiKey,
    metadata: {
      openApiAccessKeyId: accessKeyId,
      openApiAccessKeySecret: accessKeySecret,
      openApiTokenId: tokenId,
    },
  }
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
          accountId: String(r.tenantId),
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

const CLIENT_LOGIN_RESULT_PORT = Number(process.env.MAGPIE_MAAS_RESULT_PORT || 17842)
const pendingClientLogins = new Map()
let clientLoginServer = null

function publicLoginBase() {
  return String(process.env.MAGPIE_PUBLIC_URL || "http://127.0.0.1:3425").replace(/\/+$/, "")
}

function loginStartHtml(state) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>正在打开专用无痕登录窗口…</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1220;color:#e5e7eb;font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}.box{max-width:620px;padding:28px;border-radius:16px;background:#111827;border:1px solid #334155}h2{margin:0 0 10px;font-size:18px}p{margin:0 0 14px;color:#cbd5e1}button{padding:8px 14px;border:0;border-radius:8px;background:#38bdf8;color:#04121f;font-weight:600;cursor:pointer}</style></head>
<body><div class="box"><h2>magpie-maas · 浏览器登录</h2><p id="st">正在启动专用无痕登录窗口…</p><button id="again">重试</button></div>
<script>
(function () {
  var state = ${JSON.stringify(state)};
  var st = document.getElementById("st");
  function start() {
    st.textContent = "正在启动专用无痕登录窗口…";
    fetch("http://127.0.0.1:37841/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: state, report: location.origin + "/__maas_login/result" })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || !j.ok) throw new Error(j.error || ("HTTP " + r.status));
        st.textContent = "已打开专用无痕登录窗口。请在那个窗口里登录 maas.antdigital.com；登录成功后会自动读取 Cookie 并完成，不需要输入验证码。";
      });
    }).catch(function (e) {
      st.textContent = "没有连上本机登录助手（127.0.0.1:37841）。请确认本机登录助手已启动，再点重试。( " + e.message + " )";
    });
  }
  document.getElementById("again").addEventListener("click", start);
  start();
})();
</script></body></html>`
}

function deliverClientLoginResult(data) {
  const pending = pendingClientLogins.get(String(data?.state || ""))
  if (!pending) return false
  pending.resolve(data)
  return true
}

function startClientLoginServer() {
  if (clientLoginServer) return clientLoginServer
  const server = createHttpServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1")
    if (req.method === "GET" && u.pathname === "/__maas_login/start") {
      const state = u.searchParams.get("state") || ""
      if (!pendingClientLogins.has(state)) {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        res.end("<h3>登录请求已过期，请回到 Magpie 重新点「浏览器登录」。</h3>")
        return
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
      res.end(loginStartHtml(state))
      return
    }
    if (req.method === "POST" && u.pathname === "/__maas_login/result") {
      let body = ""
      req.on("data", (chunk) => {
        body += chunk
        if (body.length > 131072) req.destroy()
      })
      req.on("end", () => {
        let data
        try { data = JSON.parse(body) } catch { data = null }
        const ok = data ? deliverClientLoginResult(data) : false
        res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
        res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: "unknown or expired login state" }))
      })
      return
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
    res.end("not found")
  })
  server.on("error", (err) => {
    console.error(`magpie-maas login result server: ${err.message}`)
    if (clientLoginServer === server) clientLoginServer = null
  })
  server.listen(CLIENT_LOGIN_RESULT_PORT, "127.0.0.1", () => {
    console.error(`magpie-maas login result server listening on 127.0.0.1:${CLIENT_LOGIN_RESULT_PORT}`)
  })
  server.unref?.()
  clientLoginServer = server
  return server
}

/**
 * 云端 Magpie 的浏览器登录：服务器不启动 Chrome。
 *
 * Magpie 在用户当前电脑的浏览器打开本插件提供的 url（云端的 /__maas_login/start 页面），
 * 该页面调用本机登录助手 127.0.0.1:37841/start。助手在用户电脑上打开一个专用无痕 Chrome/Edge
 * （独立 user-data-dir + CDP），登录后自动读 localStorage(dtmaas_user_info) 和 Network.getCookies，
 * 把结果 POST 回 /__maas_login/result。本函数等待结果并走原来的 credit overview 验证。
 */
async function clientBrowserLoginAuthorize(inputs) {
  const apiKey = String(inputs?.apiKey || "").trim()
  if (!apiKey) throw new Error("请先填 DTMaaS API Key（和 API Key 登录同一个 Key）")
  startClientLoginServer()
  const state = randomBytes(16).toString("hex")
  let resolveResult
  const promise = new Promise((resolve) => { resolveResult = resolve })
  pendingClientLogins.set(state, { resolve: resolveResult, promise })
  const url = `${publicLoginBase()}/__maas_login/start?state=${state}`
  return {
    url,
    instructions:
      "已在你当前电脑打开一个专用无痕登录窗口。请在窗口里登录 maas.antdigital.com 控制台；登录成功后插件会自动读取 Cookie 和租户 ID 并完成，不需要输入验证码或粘贴 Cookie。",
    method: "auto",
    async callback(_code, opts = {}) {
      const signal = opts?.signal
      let onAbort
      let timer
      try {
        if (signal?.aborted) return { type: "failed", error: "已取消浏览器登录" }
        const result = await Promise.race([
          promise,
          new Promise((resolve) => { onAbort = () => resolve({ __aborted: true }); signal?.addEventListener("abort", onAbort, { once: true }) }),
          new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), 300000); timer.unref?.() }),
        ])
        if (result.__aborted) return { type: "failed", error: "已取消浏览器登录" }
        if (result.__timeout) return { type: "failed", error: "浏览器登录超时：请重新点「浏览器登录」" }
        if (result.error) return { type: "failed", error: `浏览器登录失败：${result.error}` }
        const tenantId = String(result.tenantId || "").trim()
        const cookie = String(result.cookie || "").trim()
        if (!tenantId || !cookie) return { type: "failed", error: "本机登录助手没有读到 tenantId 或控制台 Cookie，请重试" }
        try {
          await fetchCreditOverview(tenantId, cookie)
        } catch (err) {
          return { type: "failed", error: `控制台验证失败：${err?.message || String(err)}。请重新点「浏览器登录」再试。` }
        }
        const email = String(result.email || "").trim()
        return {
          type: "success",
          key: apiKey,
          accountId: tenantId,
          metadata: { consoleCookie: cookie, tenantId, ...(email ? { email } : {}) },
        }
      } finally {
        pendingClientLogins.delete(state)
        if (signal && onAbort) signal.removeEventListener("abort", onAbort)
        if (timer) clearTimeout(timer)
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
        {
          type: "api",
          label: "官方 OpenAPI 用量查询（服务账号 AK/SK）",
          prompts: [
            {
              type: "text",
              key: "apiKey",
              message: "DTMaaS API Key（用于模型调用，sk-...）",
              placeholder: "sk-...",
            },
            {
              type: "text",
              key: "accessKeyId",
              message: "服务账号 AccessKey ID（AK，蚂蚁数科管理控制台 › 账号管理 › 服务账号）",
              placeholder: "LTAI...",
            },
            {
              type: "password",
              key: "accessKeySecret",
              message: "服务账号 AccessKey Secret（SK）",
              placeholder: "AccessKey Secret",
            },
            {
              type: "text",
              key: "tokenId",
              message: "要查询用量的 API Key ID（token-xxx，在控制台 API Key 页面查看；不是 API Key 明文）",
              placeholder: "token-...",
            },
          ],
          authorize: openApiUsageAuthorize,
        },
      ],

      // 同一个 DTMaaS API Key / tokenId 视为同一账号（按 Key 登录与 AK/SK 登录可合并）
      same(a, b) {
        try {
          if (!a || !b) return undefined
          if (a.type === "api" && b.type === "api" && a.key && b.key && a.key === b.key) return true
          const ta = a.metadata?.openApiTokenId
          const tb = b.metadata?.openApiTokenId
          if (ta && tb && ta === tb) return true
        } catch {}
        return undefined
      },

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return {}
        return { baseURL: API_BASE, apiKey: auth.key }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return { windows: [] }
        const md = auth.metadata || {}
        const accessKeyId = String(md.openApiAccessKeyId || md.accessKeyId || "").trim()
        const accessKeySecret = String(md.openApiAccessKeySecret || md.accessKeySecret || "").trim()
        const tokenId = String(md.openApiTokenId || md.tokenId || "").trim()
        const cookie = String(md.consoleCookie || md.cookie || "").trim()
        const tenantId = String(md.tenantId || "").trim()
        const hasOpenApi = Boolean(accessKeyId && accessKeySecret && tokenId)
        const hasConsole = Boolean(cookie && tenantId)
        if (!hasOpenApi && !hasConsole) {
          return {
            windows: [],
            error: "还没有用量查询凭证：点「官方 OpenAPI 用量查询（服务账号 AK/SK）」填 AK/SK 和 tokenId，或点「浏览器登录」获取控制台会话（Credits）",
          }
        }
        const errors = []
        let consoleResult = null
        let openApiResult = null
        if (hasConsole) {
          try {
            const d = await fetchCreditOverview(tenantId, cookie)
            consoleResult = usageFromOverview(d, tenantId)
          } catch (err) {
            errors.push(
              looksLikeConsoleSessionMissing(err)
                ? "控制台 Cookie 已失效或没有权限（HTTP 403）"
                : `剩余积分读取失败：${err.message}`,
            )
          }
        }
        if (hasOpenApi) {
          try {
            const range = openApiUsageRange()
            const result = await fetchOpenApiUsageAll({
              accessKeyId,
              accessKeySecret,
              tokenId,
              startTime: range.startTime,
              endTime: range.endTime,
            })
            openApiResult = usageFromOpenApi(result, { tokenId, days: OPENAPI_USAGE_DAYS })
          } catch (err) {
            errors.push(`官方 OpenAPI 用量读取失败：${err?.message || String(err)}`)
          }
        }
        if (!consoleResult && !openApiResult) {
          return { windows: [], error: errors.join("；") || "用量读取失败" }
        }
        const windows = [...(consoleResult?.windows || []), ...(openApiResult?.windows || [])]
        if (errors.length) {
          windows.push({ name: "用量查询提示", display: errors.join("；"), text: true, aside: true })
        }
        const out = { windows }
        const user = consoleResult?.user || openApiResult?.user
        if (user) out.user = String(user)
        if (consoleResult?.plan) out.plan = consoleResult.plan
        return out
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx = {}) {
        const auth = ctx?.auth
        if (auth?.type !== "api") return provider?.models || {}
        try {
          // 模型列表与「免费」标记并行拉取；免费接口失败时保留上一次的免费标记，不影响模型列表本身
          const [list, freeNames] = await Promise.all([
            listModels(auth.key),
            fetchFreeModelNames().catch(() => null),
          ])
          if (!list.length) return provider?.models || {}
          const prev = provider?.models || {}
          const out = {}
          for (const m of list) {
            const old = prev[m.id]
            const isFree = freeNames ? freeNames.has(String(m.id).toLowerCase()) : Boolean(old?.free)
            const obj = normalizeModel(m, old, isFree)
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
  FREE_MODELS_URL,
  OPENAPI_BASE,
  OPENAPI_ACTION,
  OPENAPI_PRODUCT_INSTANCE_ID,
  OPENAPI_USAGE_DAYS,
  fetchAnthropicModels,
  fetchOpenAIModels,
  fetchFreeModelNames,
  listModels,
  normalizeModel,
  usageFromOverview,
  fetchCreditOverview,
  unwrapConsole,
  javaUrlEncoderEncode,
  antchainUrlEncode,
  openApiTimestamp,
  openApiUsageRange,
  buildOpenApiUsageRequest,
  fetchOpenApiUsage,
  fetchOpenApiUsageAll,
  usageFromOpenApi,
  openApiUsageAuthorize,
  findBrowser,
  getFreePort,
  openCdp,
  startBrowserLogin,
  stopBrowserLogin,
  getBrowserPage,
  waitForBrowserLogin,
  readBrowserCookie,
  browserLoginAuthorize,
  clientBrowserLoginAuthorize,
  CLIENT_LOGIN_RESULT_PORT,
  deliverClientLoginResult,
  loginStartHtml,
  stopClientLoginServer() {
    if (clientLoginServer) {
      clientLoginServer.close()
      clientLoginServer = null
    }
  },
}
