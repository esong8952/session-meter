const els = {
  sessionLabel: document.querySelector("#session-label"),
  select: document.querySelector("#session-select"),
  elapsed: document.querySelector("#elapsed"),
  startedAt: document.querySelector("#started-at"),
  credits: document.querySelector("#credits"),
  creditsSub: document.querySelector("#credits-sub"),
  rate: document.querySelector("#rate"),
  rateSub: document.querySelector("#rate-sub"),
  avgRate: document.querySelector("#avg-rate"),
  creditsRate: document.querySelector("#credits-rate"),
  turns: document.querySelector("#turns"),
  model: document.querySelector("#model"),
  contextText: document.querySelector("#context-text"),
  contextBar: document.querySelector("#context-bar"),
  spark: document.querySelector("#spark"),
  sparkEmpty: document.querySelector("#spark-empty"),
  status: document.querySelector("#status"),
  totals: document.querySelector("#totals"),
}

const state = {
  ready: false,
  closed: false,
  busy: false,
  serverTools: false,
  context: {},
  sessionId: null,
  snapshot: null,
  fetchedAt: 0,
  pollTimer: null,
  tickTimer: null,
  bootTimer: null,
  optionIds: new Set(),
}

const pending = new Map()
let sequence = 0

const send = message => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*")

function report(text, error = false) {
  els.status.textContent = text
  els.status.dataset.error = String(error)
}

function request(method, params) {
  if (state.closed || pending.size >= 8) return Promise.reject(new Error("应用暂不可用，请重新打开。"))
  const id = `meter-${++sequence}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error("请求超时，请重试。"))
    }, 15000)
    pending.set(id, { resolve, reject, timer })
    try { send({ id, method, params }) }
    catch { clearTimeout(timer); pending.delete(id); reject(new Error("无法连接宿主，请重新打开应用。")) }
  })
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const clock = String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0")
  if (days > 0) return `${days}天 ${hours}:${clock}`
  if (hours > 0) return `${hours}:${clock}`
  return clock
}

function clockTime(iso) {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
}

function relativeTime(ms) {
  const diff = Date.now() - ms
  if (diff < 10000) return "刚刚"
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  return `${Math.floor(diff / 86400000)} 天前`
}

function formatTokens(value) {
  if (value === null || value === undefined) return "—"
  if (value >= 10000) return `${(value / 1000).toFixed(1)}k`
  return String(Math.round(value * 10) / 10)
}

function formatWindow(value) {
  if (!value) return ""
  if (value >= 1000000) return `${Math.round(value / 100000) / 10}M`
  return `${Math.round(value / 1000)}k`
}

function baseName(p) {
  if (!p) return null
  const parts = p.split("/").filter(Boolean)
  return parts[parts.length - 1] ?? p
}

function sessionText(snapshot) {
  const name = baseName(snapshot.cwd) || "未知目录"
  return `${name} · ${snapshot.sessionId.slice(0, 8)}`
}

function addOption(id, label) {
  if (state.optionIds.has(id)) {
    const existing = [...els.select.options].find(option => option.value === id)
    if (existing && label) existing.textContent = label
    return
  }
  const option = document.createElement("option")
  option.value = id
  option.textContent = label || id.slice(0, 8)
  els.select.append(option)
  state.optionIds.add(id)
  els.select.hidden = state.optionIds.size <= 1
}

function tickElapsed() {
  if (state.closed || !state.snapshot) return
  const live = state.snapshot.elapsedMs + (Date.now() - state.fetchedAt)
  els.elapsed.textContent = formatDuration(live)
}

function render(snapshot) {
  state.snapshot = snapshot
  state.fetchedAt = Date.now()
  const label = sessionText(snapshot)
  els.sessionLabel.textContent = label
  els.sessionLabel.title = `${snapshot.cwd ?? "未知目录"}\n${snapshot.transcriptPath}`
  els.select.value = snapshot.sessionId
  tickElapsed()
  els.startedAt.textContent = `开始于 ${clockTime(snapshot.startedAt)} · 最后活动 ${relativeTime(Date.parse(snapshot.lastActivityAt))}`
  els.credits.textContent = snapshot.credits.toFixed(2)
  els.creditsSub.textContent = `${snapshot.requests} 次模型请求`
  els.rate.textContent = snapshot.recent.tokensPerSec === null ? "—" : String(Math.round(snapshot.recent.tokensPerSec))
  els.rateSub.textContent = snapshot.recent.tokensPerSec === null
    ? "近 1 分钟无已完成回复"
    : `近 1 分钟 · 上次 ${snapshot.lastRequest?.tokensPerSec ?? "—"} tok/s`
  els.avgRate.textContent = snapshot.average.tokensPerSec === null ? "—" : `${snapshot.average.tokensPerSec} tok/s`
  const creditsPerMin = snapshot.recent.creditsPerMin ?? snapshot.average.creditsPerMin
  els.creditsRate.textContent = creditsPerMin === null ? "—" : `${creditsPerMin.toFixed(2)} 积分/分`
  els.turns.textContent = `${snapshot.turns} / ${snapshot.requests}`
  els.model.textContent = snapshot.model ?? "—"
  const ratio = snapshot.context.usedRatio
  if (typeof ratio === "number") {
    els.contextText.textContent = `${(ratio * 100).toFixed(1)}%${snapshot.context.window ? ` · 窗口 ${formatWindow(snapshot.context.window)}` : ""}`
    els.contextBar.style.width = `${Math.min(100, Math.max(0.5, ratio * 100))}%`
  } else {
    els.contextText.textContent = ""
    els.contextBar.style.width = "0%"
  }
  els.totals.textContent = `累计输出 ≈ ${formatTokens(snapshot.output.estTokens)} tok（按字符估算，非计费 token）`
  drawSpark(snapshot.series)
  sizeToContent()
}

function themeColor(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

function drawSpark(series) {
  const canvas = els.spark
  const points = (series ?? []).filter(point => typeof point.tokensPerSec === "number" && point.tokensPerSec > 0)
  els.sparkEmpty.hidden = points.length > 0
  canvas.hidden = points.length === 0
  if (points.length === 0) return
  const dpr = window.devicePixelRatio || 1
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (!width || !height) return
  canvas.width = Math.round(width * dpr)
  canvas.height = Math.round(height * dpr)
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, width, height)
  const max = Math.max(10, ...points.map(point => point.tokensPerSec))
  const gridColor = themeColor("--grid", "#e8ecf2")
  ctx.strokeStyle = gridColor
  ctx.lineWidth = 1
  for (const line of [0.5, 1]) {
    ctx.beginPath()
    ctx.moveTo(0, height * line + 0.5)
    ctx.lineTo(width, height * line + 0.5)
    ctx.stroke()
  }
  const slot = width / Math.max(points.length, 1)
  const barWidth = Math.max(2, Math.min(10, slot * 0.62))
  const accent = themeColor("--accent", "#3056d3")
  ctx.fillStyle = accent
  points.forEach((point, index) => {
    const ratio = Math.min(1, point.tokensPerSec / max)
    const barHeight = Math.max(2, ratio * (height - 8))
    const x = index * slot + (slot - barWidth) / 2
    ctx.globalAlpha = 0.35 + 0.65 * (index + 1) / points.length
    ctx.beginPath()
    ctx.roundRect(x, height - barHeight, barWidth, barHeight, Math.min(3, barWidth / 2))
    ctx.fill()
  })
  ctx.globalAlpha = 1
}

function stopPolling() {
  if (state.pollTimer !== null) { clearInterval(state.pollTimer); state.pollTimer = null }
}

async function fetchSession(sessionId, { quiet = false } = {}) {
  if (state.closed) return
  if (state.busy) { setTimeout(() => { void fetchSession(sessionId, { quiet }) }, 250); return }
  state.busy = true
  try {
    const result = await request("tools/call", { name: "read_session_metrics", arguments: { sessionId } })
    if (state.closed) return
    const snapshot = result?.structuredContent
    if (result?.isError || !snapshot?.sessionId) throw new Error("读取失败，请稍后重试。")
    state.sessionId = sessionId
    addOption(sessionId, sessionText(snapshot))
    render(snapshot)
    if (!quiet) report(`已连接 · 每 2 秒自动刷新`)
  } catch (error) {
    if (!state.closed) report(error.message, true)
  } finally {
    state.busy = false
  }
}

function startPolling() {
  stopPolling()
  if (state.closed || !state.serverTools || !state.sessionId) return
  state.pollTimer = setInterval(() => {
    if (document.hidden || !state.sessionId) return
    void fetchSession(state.sessionId, { quiet: true })
  }, 2000)
}

async function bootstrap() {
  if (state.closed || state.sessionId || !state.serverTools) return
  try {
    const result = await request("tools/call", { name: "list_recent_sessions", arguments: {} })
    if (state.closed) return
    const sessions = result?.structuredContent?.sessions
    if (!Array.isArray(sessions) || sessions.length === 0) {
      report("本机还没有可读取的会话记录。发送一条消息后重试。")
      return
    }
    for (const session of sessions) {
      const name = baseName(session.cwd) || "未知目录"
      addOption(session.sessionId, `${name} · ${relativeTime(session.mtimeMs)} · ${session.sessionId.slice(0, 8)}`)
    }
    await fetchSession(sessions[0].sessionId)
    startPolling()
  } catch (error) {
    if (!state.closed) report(error.message, true)
  }
}

function hostContext(value) {
  state.context = { ...state.context, ...value }
  if (["light", "dark"].includes(state.context.theme)) {
    document.documentElement.dataset.theme = state.context.theme
  }
  document.documentElement.dataset.mode = state.context.displayMode === "inline" ? "inline" : "full"
  if (state.snapshot) drawSpark(state.snapshot.series)
  sizeToContent()
}

function sizeToContent() {
  if (state.closed || state.context.displayMode !== "inline") return
  send({ method: "ui/notifications/size-changed", params: { height: Math.ceil(document.querySelector("main").getBoundingClientRect().height) } })
}

function onSelectChange() {
  const sessionId = els.select.value
  if (!sessionId || sessionId === state.sessionId) return
  state.sessionId = sessionId
  els.sessionLabel.textContent = "加载中…"
  void fetchSession(sessionId)
    .then(() => startPolling())
}

function dispose() {
  if (state.closed) return
  state.closed = true
  stopPolling()
  if (state.tickTimer !== null) clearInterval(state.tickTimer)
  if (state.bootTimer !== null) clearTimeout(state.bootTimer)
  for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error("应用已关闭。")) }
  pending.clear()
  window.removeEventListener("message", receive)
  window.removeEventListener("pagehide", dispose)
  document.removeEventListener("visibilitychange", onVisibility)
  els.select.removeEventListener("change", onSelectChange)
  report("应用已关闭")
}

function onVisibility() {
  if (state.closed) return
  if (document.hidden) stopPolling()
  else if (state.sessionId) { void fetchSession(state.sessionId, { quiet: true }); startPolling() }
}

function receive(event) {
  if (event.source !== window.parent || state.closed) return
  const message = event.data
  if (!message || message.jsonrpc !== "2.0" || typeof message !== "object") return
  if (!message.method && pending.has(message.id)) {
    const task = pending.get(message.id)
    if (!("error" in message) && !("result" in message)) return
    pending.delete(message.id)
    clearTimeout(task.timer)
    if (message.error) task.reject(new Error("宿主未能完成请求，请重试。"))
    else task.resolve(message.result)
    return
  }
  if (message.method === "ui/notifications/tool-result") {
    const snapshot = message.params?.structuredContent
    if (snapshot?.sessionId) {
      state.sessionId = snapshot.sessionId
      addOption(snapshot.sessionId, sessionText(snapshot))
      render(snapshot)
      if (state.serverTools) { startPolling(); report("已连接 · 每 2 秒自动刷新") }
      else report("已加载快照（当前宿主不支持自动刷新）")
    }
  } else if (message.method === "ui/notifications/host-context-changed") {
    hostContext(message.params ?? {})
  } else if (message.method === "ui/notifications/tool-cancelled") {
    report("读取已取消，可稍后重试。")
  } else if (message.id !== undefined) {
    if (message.method === "ping") send({ id: message.id, result: {} })
    else if (message.method === "ui/resource-teardown") {
      send({ id: message.id, result: {} })
      dispose()
    } else send({ id: message.id, error: { code: -32601, message: "Method not supported" } })
  }
}

window.addEventListener("message", receive)
window.addEventListener("pagehide", dispose)
document.addEventListener("visibilitychange", onVisibility)
els.select.addEventListener("change", onSelectChange)
state.tickTimer = setInterval(tickElapsed, 500)

if (window.parent === window) {
  report("请在 Qoder 中打开此插件；直接打开 HTML 无法连接宿主。", true)
} else {
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "session-meter", version: "0.1.0" },
    appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
  }).then(result => {
    if (state.closed) return
    if (result?.protocolVersion !== "2026-01-26") throw new Error("宿主协议版本不匹配，请更新客户端。")
    state.ready = true
    state.serverTools = Boolean(result.hostCapabilities?.serverTools)
    hostContext(result.hostContext ?? {})
    send({ method: "ui/notifications/initialized", params: {} })
    if (state.serverTools) {
      if (state.sessionId) {
        startPolling()
        report("已连接 · 每 2 秒自动刷新")
      } else {
        report("已连接 · 等待会话数据…")
        state.bootTimer = setTimeout(() => { void bootstrap() }, 1500)
      }
    } else {
      report("当前宿主不支持应用内工具调用，仅显示模型调用时的快照。", true)
    }
  }).catch(error => {
    if (!state.closed) report(error.message, true)
  })
}
