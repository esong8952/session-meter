import { spawn } from "node:child_process"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import assert from "node:assert/strict"

const serverPath = new URL("../server.mjs", import.meta.url).pathname
const now = Date.now()
const iso = ms => new Date(ms).toISOString()
const t0 = now - 40000
const sessionId = "fixture-0001-abcd"

const fixtureLines = [
  { type: "workspace-directories", sessionId, directories: ["/demo/project"] },
  { type: "runtime-config", sessionId, model: "demo-model", contextWindow: 200000, timestamp: t0 },
  { type: "user", uuid: "u-1", timestamp: iso(t0 + 5000), origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "帮我看看这个仓库" }] } },
  { type: "assistant", uuid: "a-1", timestamp: iso(t0 + 25000), message: { role: "assistant", model: "demo-model", content: [{ type: "thinking", thinking: "思".repeat(200) }] } },
  { type: "assistant", uuid: "a-2", timestamp: iso(t0 + 30000), message: { role: "assistant", model: "demo-model", content: [{ type: "tool_use", name: "Bash", input: { command: "ls -la" } }], usage: { request_id: "req-1", credits: 0.5, input_tokens: 0, output_tokens: 0, context_usage_ratio: 0.1 } } },
  { type: "user", uuid: "u-2", timestamp: iso(t0 + 32000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
  { type: "assistant", uuid: "a-3", timestamp: iso(t0 + 38000), message: { role: "assistant", model: "demo-model", content: [{ type: "text", text: "已经完成检查。" }], usage: { request_id: "req-2", credits: 0.25, input_tokens: 0, output_tokens: 0, context_usage_ratio: 0.15 } } },
  { type: "assistant", uuid: "a-4-dup", timestamp: iso(t0 + 38000), message: { role: "assistant", model: "demo-model", content: [], usage: { request_id: "req-2", credits: 0.25, input_tokens: 0, output_tokens: 0, context_usage_ratio: 0.15 } } },
]

function startClient(env) {
  const child = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "inherit"], env })
  let buffer = ""
  const waiters = new Map()
  child.stdout.on("data", chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      const waiter = waiters.get(message.id)
      if (waiter) { waiters.delete(message.id); waiter.resolve(message) }
    }
  })
  let sequence = 0
  return {
    request(method, params) {
      const id = `t-${++sequence}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 10000)
        waiters.set(id, { resolve: value => { clearTimeout(timer); resolve(value) } })
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    },
    close() { child.kill() },
  }
}

const configDir = await mkdtemp(path.join(tmpdir(), "session-meter-"))
await mkdir(path.join(configDir, "projects", "demo"), { recursive: true })
await writeFile(
  path.join(configDir, "projects", "demo", `${sessionId}.jsonl`),
  fixtureLines.map(line => JSON.stringify(line)).join("\n") + "\n",
)

const client = startClient({ ...process.env, HOME: configDir, QODER_CONFIG_DIR: configDir, QODERCN_CONFIG_DIR: path.join(configDir, "cn") })
let passed = 0
function ok(name) { passed += 1; console.log(`PASS ${name}`) }

try {
  const init = await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  })
  assert.equal(init.result.serverInfo.name, "session-meter")
  ok("initialize")

  const list = await client.request("tools/list", {})
  const names = list.result.tools.map(tool => tool.name)
  assert.deepEqual(names.sort(), ["list_recent_sessions", "open_session_meter", "read_session_metrics", "show_session_meter"])
  const open = list.result.tools.find(tool => tool.name === "open_session_meter")
  assert.equal(open._meta["qoder/ui"].entrypoints[0].type, "thread")
  ok("tools/list exposes four tools with thread entrypoint")

  const card = await client.request("resources/read", { uri: "ui://session-meter/card.html" })
  const cardHtml = card.result.contents[0].text
  assert.match(cardHtml, /会话仪表盘/)
  assert.equal(card.result.contents[0]._meta["qoder/ui"].preferredDisplayMode, "inline")
  assert.ok(cardHtml.includes("ui/initialize"), "page script should be inlined")
  ok("resources/read returns inlined card page")

  const shown = await client.request("tools/call", {
    name: "show_session_meter",
    arguments: {},
    _meta: { "com.qoder/turnContext": { sessionId } },
  })
  const snapshot = shown.result.structuredContent
  assert.equal(snapshot.sessionId, sessionId)
  assert.equal(snapshot.cwd, "/demo/project")
  assert.equal(snapshot.model, "demo-model")
  assert.equal(snapshot.requests, 2)
  assert.equal(snapshot.turns, 1)
  assert.equal(snapshot.credits, 0.75)
  assert.ok(snapshot.elapsedMs >= 35000, "elapsed should cover fixture span")
  assert.ok(snapshot.recent.tokensPerSec > 0, "recent throughput should be positive")
  assert.equal(snapshot.series.length, 2)
  assert.equal(snapshot.context.usedRatio, 0.15)
  ok("show_session_meter dedupes usage and reports credits/throughput")

  const readAgain = await client.request("tools/call", { name: "read_session_metrics", arguments: { sessionId } })
  const second = readAgain.result.structuredContent
  assert.equal(second.credits, 0.75, "incremental re-read must not double count")
  assert.equal(second.requests, 2)
  ok("read_session_metrics is stable across polls")

  const recent = await client.request("tools/call", { name: "list_recent_sessions", arguments: {} })
  assert.equal(recent.result.structuredContent.sessions.length, 1)
  assert.equal(recent.result.structuredContent.sessions[0].sessionId, sessionId)
  ok("list_recent_sessions finds the fixture")

  const bad = await client.request("tools/call", { name: "read_session_metrics", arguments: { sessionId: "../../etc/passwd" } })
  assert.equal(bad.result.isError, true)
  ok("invalid sessionId is rejected")

  console.log(`\n${passed} checks passed`)
} finally {
  client.close()
  await rm(configDir, { recursive: true, force: true })
}
