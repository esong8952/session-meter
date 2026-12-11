import { readFile, readdir, stat, open } from "node:fs/promises"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const resourceCard = "ui://session-meter/card.html"
const resourceApp = "ui://session-meter/app.html"
const pageChrome = await readFile(new URL("./app.html", import.meta.url), "utf8")
const pageScript = (await readFile(new URL("./app.js", import.meta.url), "utf8")).replaceAll("</script", "<\\/script")
const html = pageChrome.replace("/* APP_SCRIPT */", () => pageScript)
const emptySchema = { type: "object", properties: {}, additionalProperties: false }

const SESSION_RE = /^[A-Za-z0-9-]{6,64}$/
const RECENT_LIMIT = 10
const SERIES_KEEP = 120
const RECENT_WINDOW_MS = 60 * 1000

function projectsRoots() {
  const candidates = [
    process.env.QODER_CONFIG_DIR,
    process.env.QODERCN_CONFIG_DIR,
    path.join(homedir(), ".qoder"),
    path.join(homedir(), ".qoder-cn"),
  ].filter(Boolean)
  return candidates.map(dir => path.join(dir, "projects")).filter(existsSync)
}

const roots = projectsRoots()
const pathBySession = new Map()
const cwdCache = new Map()

async function findTranscript(sessionId) {
  if (!SESSION_RE.test(sessionId)) return null
  const cached = pathBySession.get(sessionId)
  if (cached && existsSync(cached)) return cached
  for (const root of roots) {
    let dirs
    try { dirs = await readdir(root, { withFileTypes: true }) } catch { continue }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue
      const candidate = path.join(root, dir.name, `${sessionId}.jsonl`)
      if (existsSync(candidate)) { pathBySession.set(sessionId, candidate); return candidate }
    }
  }
  return null
}

async function headCwd(filePath) {
  const handle = await open(filePath, "r")
  try {
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buffer, 0, 4096, 0)
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n")
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (typeof entry.cwd === "string") return entry.cwd
        if (Array.isArray(entry.directories) && typeof entry.directories[0] === "string") return entry.directories[0]
      } catch { continue }
    }
  } finally {
    await handle.close()
  }
  return null
}

async function listRecent(limit = RECENT_LIMIT) {
  const sessions = []
  for (const root of roots) {
    let dirs
    try { dirs = await readdir(root, { withFileTypes: true }) } catch { continue }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue
      let files
      try { files = await readdir(path.join(root, dir.name)) } catch { continue }
      for (const name of files) {
        if (!name.endsWith(".jsonl")) continue
        const filePath = path.join(root, dir.name, name)
        try {
          const info = await stat(filePath)
          if (info.size === 0) continue
          sessions.push({ sessionId: name.slice(0, -6), filePath, mtimeMs: info.mtimeMs })
        } catch { continue }
      }
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const top = sessions.slice(0, limit)
  for (const session of top) {
    session.cwd = await headCwd(session.filePath).catch(() => null)
    delete session.filePath
  }
  return top
}

const CJK_RE = /[\u2e80-\u2eff\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g
const estimateTokens = chars => Math.round(chars.cjk * 0.75 + chars.other / 3.6)

function freshAcc() {
  return {
    startedMs: null,
    lastMs: null,
    anchorMs: null,
    model: null,
    contextWindow: null,
    contextRatio: null,
    turns: 0,
    requests: new Map(),
    series: [],
    pending: { cjk: 0, other: 0 },
    seen: new Set(),
  }
}

function addChars(acc, text) {
  if (typeof text !== "string" || !text) return
  const cjk = text.match(CJK_RE)?.length ?? 0
  acc.pending.cjk += cjk
  acc.pending.other += text.length - cjk
}

function toMs(timestamp) {
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp
  if (typeof timestamp === "string") {
    const value = Date.parse(timestamp)
    return Number.isNaN(value) ? null : value
  }
  return null
}

// Each API response is flushed as several assistant part lines; the final line carries
// usage.credits and a request_id. The anchor is the last non-assistant event (user prompt or
// tool result), so the response window approximates generation time from time-to-first-token on.
function feed(acc, line) {
  if (!line.trim()) return
  let entry
  try { entry = JSON.parse(line) } catch { return }
  const ts = toMs(entry.timestamp)
  if (ts !== null) {
    if (acc.startedMs === null || ts < acc.startedMs) acc.startedMs = ts
    if (acc.lastMs === null || ts > acc.lastMs) acc.lastMs = ts
  }
  const dedupeKey = typeof entry.uuid === "string" ? entry.uuid
    : entry.type === "active-leaf" && entry.leafUuid ? `leaf:${entry.leafUuid}:${entry.timestamp}` : null
  if (dedupeKey) {
    if (acc.seen.has(dedupeKey)) return
    acc.seen.add(dedupeKey)
  }
  const message = entry.message && typeof entry.message === "object" ? entry.message : null
  if (entry.type === "assistant" && message && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "text") addChars(acc, part.text)
      else if (part.type === "thinking") addChars(acc, part.thinking)
      else if (part.type === "tool_use") addChars(acc, JSON.stringify(part.input ?? {}))
    }
    if (typeof message.model === "string") acc.model = message.model
    const usage = message.usage
    if (usage && typeof usage === "object") {
      if (typeof usage.context_usage_ratio === "number") acc.contextRatio = usage.context_usage_ratio
      if (typeof usage.request_id === "string" && !acc.requests.has(usage.request_id)) {
        const endMs = ts ?? acc.lastMs
        const anchor = acc.anchorMs ?? acc.startedMs ?? endMs
        const request = {
          endMs,
          deltaMs: Math.max(0, endMs - anchor),
          credits: typeof usage.credits === "number" ? usage.credits : 0,
          tokens: estimateTokens(acc.pending),
        }
        acc.requests.set(usage.request_id, request)
        acc.series.push(request)
        if (acc.series.length > SERIES_KEEP) acc.series.shift()
        acc.anchorMs = endMs
      }
      acc.pending = { cjk: 0, other: 0 }
    }
    return
  }
  if (entry.type === "runtime-config") {
    if (typeof entry.model === "string") acc.model = entry.model
    if (typeof entry.contextWindow === "number") acc.contextWindow = entry.contextWindow
    if (ts !== null) acc.anchorMs = ts
    return
  }
  if (entry.type === "user") {
    const content = message && Array.isArray(message.content) ? message.content : []
    const hasToolResult = content.some(part => part && part.type === "tool_result")
    if (message && !hasToolResult && (entry.origin?.kind === "human" || content.some(part => part && (part.type === "text" || part.type === "image")))) {
      acc.turns += 1
      acc.pending = { cjk: 0, other: 0 }
    }
    if (ts !== null) acc.anchorMs = ts
    return
  }
  if (ts !== null && entry.type !== "assistant") acc.anchorMs = ts
}

const fileCache = new Map()

async function readMetrics(filePath) {
  const info = await stat(filePath)
  let cached = fileCache.get(filePath)
  if (!cached || info.size < cached.size) {
    cached = { size: 0, rest: Buffer.alloc(0), acc: freshAcc() }
    fileCache.set(filePath, cached)
  }
  if (info.size > cached.size) {
    const length = info.size - cached.size
    const buffer = Buffer.alloc(length)
    const handle = await open(filePath, "r")
    try { await handle.read(buffer, 0, length, cached.size) } finally { await handle.close() }
    const all = Buffer.concat([cached.rest, buffer])
    let start = 0
    for (let index = 0; index < all.length; index++) {
      if (all[index] === 10) {
        feed(cached.acc, all.subarray(start, index).toString("utf8"))
        start = index + 1
      }
    }
    cached.rest = all.subarray(start)
    cached.size = info.size
  }
  return cached.acc
}

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits

function buildSnapshot(acc, sessionId, transcriptPath, cwd, nowMs) {
  const startedMs = acc.startedMs ?? nowMs
  const lastMs = acc.lastMs ?? startedMs
  let credits = 0
  let tokens = 0
  let activeMs = 0
  for (const request of acc.requests.values()) {
    credits += request.credits
    tokens += request.tokens
    activeMs += request.deltaMs
  }
  const cutoff = nowMs - RECENT_WINDOW_MS
  let recentTokens = 0
  let recentCredits = 0
  let recentRequests = 0
  for (const request of acc.series) {
    if (request.endMs < cutoff) continue
    recentTokens += request.tokens
    recentCredits += request.credits
    recentRequests += 1
  }
  const last = acc.series[acc.series.length - 1] ?? null
  return {
    sessionId,
    transcriptPath,
    cwd,
    model: acc.model,
    startedAt: new Date(startedMs).toISOString(),
    lastActivityAt: new Date(lastMs).toISOString(),
    serverNow: new Date(nowMs).toISOString(),
    elapsedMs: Math.max(0, nowMs - startedMs),
    activeMs,
    turns: acc.turns,
    requests: acc.requests.size,
    credits: round(credits, 6),
    output: { estTokens: tokens },
    average: {
      tokensPerSec: activeMs > 0 ? round(tokens / (activeMs / 1000), 1) : null,
      creditsPerMin: activeMs > 0 ? round(credits / (activeMs / 60000), 3) : null,
    },
    recent: {
      windowMs: RECENT_WINDOW_MS,
      requests: recentRequests,
      tokensPerSec: recentRequests > 0 ? round(recentTokens / (RECENT_WINDOW_MS / 1000), 1) : null,
      creditsPerMin: recentRequests > 0 ? round(recentCredits * (60000 / RECENT_WINDOW_MS), 3) : null,
    },
    lastRequest: last ? {
      tokensPerSec: last.deltaMs > 0 ? round(last.tokens / (last.deltaMs / 1000), 1) : null,
      credits: round(last.credits, 4),
    } : null,
    context: {
      window: acc.contextWindow,
      usedRatio: acc.contextRatio,
    },
    series: acc.series.slice(-40).map(request => ({
      t: request.endMs,
      tokensPerSec: request.deltaMs > 0 ? round(request.tokens / (request.deltaMs / 1000), 1) : null,
      credits: round(request.credits, 4),
    })),
  }
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const clock = hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`
  return days > 0 ? `${days} 天 ${clock}` : clock
}

function summarize(snapshot, source) {
  const parts = [
    `会话已运行 ${formatDuration(snapshot.elapsedMs)}`,
    `消耗 ${snapshot.credits.toFixed(2)} 积分（${snapshot.requests} 次模型请求，${snapshot.turns} 轮提问）`,
  ]
  if (snapshot.recent.tokensPerSec !== null) parts.push(`近 1 分钟输出约 ${snapshot.recent.tokensPerSec} tok/s（估算）`)
  if (snapshot.average.tokensPerSec !== null) parts.push(`平均约 ${snapshot.average.tokensPerSec} tok/s（估算）`)
  if (source === "recent") parts.push("（未从当前对话取到会话标识，已改用本机最近会话）")
  return `${parts.join("；")}。仪表盘已打开，数据每 2 秒刷新。`
}

async function snapshotFor(sessionId) {
  const filePath = await findTranscript(sessionId)
  if (!filePath) return null
  const acc = await readMetrics(filePath)
  let cwd = cwdCache.get(filePath)
  if (cwd === undefined) {
    cwd = await headCwd(filePath).catch(() => null)
    cwdCache.set(filePath, cwd)
  }
  return buildSnapshot(acc, sessionId, filePath, cwd, Date.now())
}

const tools = [
  {
    name: "show_session_meter",
    title: "Session Meter",
    description: "在对话中打开本会话仪表盘：已用时长、已消耗积分、实时输出吞吐量（按输出字符估算）。当用户想查看当前会话的耗时、积分消耗或生成速度时调用。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: resourceCard } },
  },
  {
    name: "open_session_meter",
    title: "Session Meter panel",
    description: "在对话右侧打开会话仪表盘，可浏览并切换本机最近会话。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: resourceApp, visibility: ["app"] }, "qoder/ui": { entrypoints: [{ type: "thread" }] } },
  },
  {
    name: "read_session_metrics",
    title: "Read session metrics",
    description: "读取指定会话的耗时、积分与吞吐量快照。仅供仪表盘页面使用。",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string", minLength: 6, maxLength: 64 } },
      required: ["sessionId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "list_recent_sessions",
    title: "Recent sessions",
    description: "列出本机最近的 Qoder 会话（名称与最近活动时间）。仅供仪表盘页面使用。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
]

let offersApps = false
const text = value => ({ content: [{ type: "text", text: value }] })
const failure = value => ({ isError: true, content: [{ type: "text", text: value }] })
const reply = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

async function handleToolCall(name, args, meta) {
  const sessionIdArg = typeof args.sessionId === "string" ? args.sessionId : null
  const sessionIdMeta = meta?.["com.qoder/turnContext"]?.sessionId
  if (name === "show_session_meter" || name === "open_session_meter") {
    if (Object.keys(args).length !== 0) return failure("该工具不接受参数。")
    if (name === "open_session_meter") {
      return { content: [{ type: "text", text: "会话仪表盘已打开。" }], structuredContent: { sessions: await listRecent() } }
    }
    let snapshot = typeof sessionIdMeta === "string" ? await snapshotFor(sessionIdMeta) : null
    let source = "current"
    if (!snapshot) {
      const [recent] = await listRecent(1)
      if (recent) { snapshot = await snapshotFor(recent.sessionId); source = "recent" }
    }
    if (!snapshot) return failure("未找到本机会话记录。仪表盘需要读取 Qoder 本地会话日志，请确认会话在本机运行。")
    return { content: [{ type: "text", text: summarize(snapshot, source) }], structuredContent: snapshot }
  }
  if (name === "read_session_metrics") {
    if (!sessionIdArg) return failure("缺少 sessionId。")
    const snapshot = await snapshotFor(sessionIdArg)
    if (!snapshot) return failure("未找到该会话的本地记录。")
    return { content: [{ type: "text", text: summarize(snapshot, "current") }], structuredContent: snapshot }
  }
  if (name === "list_recent_sessions") {
    if (Object.keys(args).length !== 0) return failure("该工具不接受参数。")
    const sessions = await listRecent()
    return { content: [{ type: "text", text: sessions.length ? `找到 ${sessions.length} 个最近会话。` : "本机还没有会话记录。" }], structuredContent: { sessions } }
  }
  return failure("未知工具。")
}

async function handle(request) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    reply({ id: null, error: { code: -32600, message: "Invalid request" } })
    return
  }
  if (request.id === undefined) return
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    reply({ id: null, error: { code: -32600, message: "Invalid request identifier" } })
    return
  }
  const { id, method, params = {} } = request
  const fail = (code, message) => reply({ id, error: { code, message } })
  if (!params || typeof params !== "object" || Array.isArray(params)) return fail(-32602, "Parameters must be an object")
  try {
    switch (method) {
      case "initialize": {
        const mimeTypes = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes
        offersApps = Array.isArray(mimeTypes) && mimeTypes.includes("text/html;profile=mcp-app")
        return reply({ id, result: {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "session-meter", version: "0.1.0" },
        } })
      }
      case "ping": return reply({ id, result: {} })
      case "tools/list":
        return reply({ id, result: { tools: offersApps ? tools : tools.filter(tool => !tool._meta["qoder/ui"]?.entrypoints) } })
      case "resources/list":
        return reply({ id, result: { resources: [resourceCard, resourceApp].map(uri => ({ uri, name: "Session Meter", mimeType: "text/html;profile=mcp-app" })) } })
      case "resources/read": {
        if (params.uri !== resourceCard && params.uri !== resourceApp) return fail(-32602, "Resource not found")
        return reply({ id, result: { contents: [{
          uri: params.uri,
          mimeType: "text/html;profile=mcp-app",
          text: html,
          _meta: { "qoder/ui": {
            availableDisplayModes: ["inline", "fullscreen"],
            preferredDisplayMode: params.uri === resourceCard ? "inline" : "fullscreen",
          } },
        }] } })
      }
      case "tools/call": {
        const args = params.arguments ?? {}
        if (!args || typeof args !== "object" || Array.isArray(args)) return fail(-32602, "Tool arguments must be an object")
        const known = tools.some(tool => tool.name === params.name && (offersApps || !tool._meta["qoder/ui"]?.entrypoints))
        if (!known) return reply({ id, result: failure("未知工具。") })
        return reply({ id, result: await handleToolCall(params.name, args, params._meta) })
      }
      default: return fail(-32601, "Method not supported")
    }
  } catch (error) {
    return reply({ id, error: { code: -32603, message: `Internal error: ${error?.message ?? "unknown"}` } })
  }
}

const maxLineBytes = 64 * 1024
let buffer = Buffer.alloc(0)
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk])
  let end
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end)
    buffer = buffer.subarray(end + 1)
    if (line.length > maxLineBytes) { process.stderr.write("Request exceeds the size budget\n"); process.exit(1) }
    if (!line.toString("utf8").trim()) continue
    try { handle(JSON.parse(line.toString("utf8"))).catch(error => process.stderr.write(`handle failed: ${error?.message ?? error}\n`)) }
    catch { reply({ id: null, error: { code: -32700, message: "Invalid JSON" } }) }
  }
  if (buffer.length > maxLineBytes) { process.stderr.write("Request exceeds the size budget\n"); process.exit(1) }
})
