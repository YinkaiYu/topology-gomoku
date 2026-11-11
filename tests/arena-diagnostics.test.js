"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { startServer } = require("../arena/server.cjs");
const { checkMcp } = require("../arena/diagnostics.cjs");
const { main } = require("../arena/cli.cjs");
const EXPECTED = ["arena_draw", "arena_join", "arena_move", "arena_note", "arena_ready", "arena_replay", "arena_resign", "arena_rules", "arena_state", "arena_wait"];

async function endpoint(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fakeMcp(t, { name = "topology-gomoku-arena", names = EXPECTED } = {}) {
  return endpoint(t, async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405); res.end(); return; }
    let source = "";
    for await (const chunk of req) source += chunk;
    const body = JSON.parse(source);
    if (body.id === undefined) { res.writeHead(202); res.end(); return; }
    const result = body.method === "initialize"
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "test" } }
      : body.method === "tools/list"
        ? { tools: names.map(tool => ({ name: tool, inputSchema: { type: "object" } })) }
        : {};
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
}

test("MCP diagnostics initialize, discover all player tools and ping without creating a game", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arena-diagnostics-"));
  const app = await startServer({ port: 0, dataDir: directory, writeRuntime: false });
  t.after(async () => { await app.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const before = await app.call("arena_list");
  const result = await checkMcp(app.url);
  assert.equal(result.connected, true);
  assert.equal(result.transport, "streamable-http");
  assert.equal(result.mcpUrl, `${app.url}/mcp`);
  assert.equal(result.serverInfo.name, "topology-gomoku-arena");
  assert.match(result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(result.toolCount, 10);
  assert.deepEqual(result.toolNames, EXPECTED);
  assert.equal(result.ping, true);
  assert.equal(result.clientSessionVerified, false);
  assert.ok(!JSON.stringify(result).includes(app.hostToken));
  assert.deepEqual(await app.call("arena_list"), before);
  let output = "", errors = "";
  const exitCode = await main(["mcp-check", "--url", app.url], {
    root: directory, stdout: { write: text => { output += text; } }, stderr: { write: text => { errors += text; } }
  });
  assert.equal(exitCode, 0, errors);
  assert.equal(JSON.parse(output).result.clientSessionVerified, false);
  assert.deepEqual(JSON.parse(output).result.toolNames, EXPECTED);
  assert.deepEqual(await app.call("arena_list"), before);
});

test("MCP diagnostics reject remote, credentialed and non-base addresses", async () => {
  for (const url of ["https://example.com", "http://example.com", "http://127.0.0.1:4318/mcp", "http://user:secret@127.0.0.1", "http://127.0.0.1/?token=secret", "http://127.0.0.1/#secret", "https://127.0.0.1"]) {
    await assert.rejects(checkMcp(url), { code: "LOCAL_ONLY" });
  }
  await assert.rejects(checkMcp("invalid"), { code: "INVALID_URL" });
});

test("MCP diagnostics distinguish a different server from missing or unexpected tools", async t => {
  await assert.rejects(checkMcp(await fakeMcp(t, { name: "unrelated-server" })), { code: "MCP_WRONG_SERVER" });
  for (const names of [EXPECTED.slice(1), [...EXPECTED, "arena_control"], [...EXPECTED.slice(1), EXPECTED[1]]]) {
    await assert.rejects(checkMcp(await fakeMcp(t, { names })), { code: "MCP_TOOLS_MISMATCH" });
  }
});

test("MCP diagnostics fail cleanly for non-MCP HTTP responses without exposing the body", async t => {
  const url = await endpoint(t, (req, res) => {
    req.resume(); res.writeHead(500); res.end("private-server-details");
  });
  await assert.rejects(checkMcp(url), error => {
    assert.equal(error.code, "MCP_CHECK_FAILED");
    assert.match(error.message, /initialize/);
    assert.ok(!error.message.includes("private-server-details"));
    return true;
  });
});

test("MCP diagnostics never follow redirects", async t => {
  let followed = 0;
  const url = await endpoint(t, (req, res) => {
    req.resume();
    if (req.url !== "/mcp") followed++;
    res.writeHead(req.url === "/mcp" ? 307 : 500, { Location: "/redirect-target" }); res.end();
  });
  await assert.rejects(checkMcp(url), { code: "MCP_CHECK_FAILED" });
  assert.equal(followed, 0);
});

test("MCP diagnostics time out and release stalled requests", async t => {
  let connected = 0;
  const url = await endpoint(t, (req, res) => {
    connected++; req.resume();
    res.on("close", () => connected--);
  });
  const started = Date.now();
  await assert.rejects(checkMcp(url), { code: "MCP_TIMEOUT" });
  assert.ok(Date.now() - started < 6500);
  for (let i = 0; i < 50 && connected; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(connected, 0);
});
