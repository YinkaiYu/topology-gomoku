"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { startServer } = require("../arena/server.cjs");
const script = path.resolve(__dirname, "../arena/skills/topology-gomoku-connector/scripts/check-connector.mjs");
const load = () => import(pathToFileURL(script).href);

async function endpoint(t, handler) {
  const server = http.createServer(handler);
  const sockets = new Set();
  let closing = false;
  server.on("connection", socket => {
    if (closing) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    closing = true;
    server.close(resolve);
    for (const socket of sockets) socket.destroy();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("standalone Doubao Skill checks the real MCP tool path without creating a game or claiming a client session", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arena-doubao-skill-"));
  const app = await startServer({ port: 0, dataDir: directory, writeRuntime: false });
  t.after(async () => { await app.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const methods = [];
  app.server.prependListener("request", request => methods.push(`${request.method} ${request.url}`));
  const before = await app.call("arena_list");
  const { stdout } = await promisify(execFile)(process.execPath, [script, "--url", app.url, "--json"]);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.scope, "server");
  assert.equal(result.clientSessionVerified, false);
  assert.equal(result.health.service, "topology-gomoku-arena");
  assert.equal(result.health.workspacePath, path.resolve(__dirname, ".."));
  assert.match(result.protocolVersion, /^2025-/);
  assert.equal(result.toolCount, 10);
  assert.deepEqual(result.checks.map(check => check.name), ["health", "initialize", "notifications/initialized", "tools/list", "tools/call"]);
  assert.ok(result.checks.every(check => check.pass));
  assert.match(result.checks.at(-1).detail, /GAME_NOT_FOUND/);
  assert.deepEqual(methods, ["GET /api/health", "POST /mcp", "POST /mcp", "POST /mcp", "POST /mcp"]);
  assert.ok(!stdout.includes(app.hostToken));
  assert.deepEqual(await app.call("arena_list"), before);
});

test("standalone check rejects remote and non-base URLs before making requests", async () => {
  const { localBase, parseArgs } = await load();
  for (const url of ["http://example.com", "https://127.0.0.1:4318", "http://user:secret@127.0.0.1:4318", "http://127.0.0.1:4318/mcp", "http://127.0.0.1:4318?x=1", "http://127.0.0.1:4318#x", "http://127.0.0.1:4318?", "http://127.0.0.1:4318#"]) {
    assert.throws(() => localBase(url), { code: "LOCAL_ONLY" });
  }
  assert.throws(() => localBase("not a URL"), { code: "INVALID_URL" });
  for (const argv of [["--url"], ["--url", "--json"], ["--unknown"], ["http://127.0.0.1:4318"]]) {
    assert.throws(() => parseArgs(argv), { code: "USAGE" });
  }
  assert.equal(parseArgs(["--json"]).json, true);
  assert.equal(parseArgs(["--url", "http://localhost:4319/"]).url, "http://localhost:4319");
  await assert.rejects(promisify(execFile)(process.execPath, [script, "--url"]), error => {
    assert.equal(error.code, 2);
    assert.equal(JSON.parse(error.stderr).error.code, "USAGE");
    assert.equal(JSON.parse(error.stderr).clientSessionVerified, false);
    return true;
  });
});

test("standalone check fails non-success HTTP even when its JSON claims to be healthy", async t => {
  const { checkConnector } = await load();
  const url = await endpoint(t, (req, res) => {
    req.resume(); res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ service: "topology-gomoku-arena", workspacePath: "private-response-body" }));
  });
  const result = await checkConnector(url);
  assert.equal(result.ok, false);
  assert.equal(result.checks[0].detail.httpStatus, 503);
  assert.equal(result.checks[0].detail.code, "HTTP_ERROR");
  assert.ok(!JSON.stringify(result).includes("private-response-body"));
});

test("standalone check reports JSON-RPC errors and never follows redirects", async t => {
  const { checkConnector } = await load();
  let redirected = 0;
  const destination = await endpoint(t, (req, res) => { req.resume(); redirected++; res.end(); });
  for (const behavior of ["rpc", "redirect"]) {
    const url = await endpoint(t, async (req, res) => {
      if (req.url === "/api/health") {
        req.resume(); res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ service: "topology-gomoku-arena", workspacePath: "test-workspace" })); return;
      }
      let source = "";
      for await (const chunk of req) source += chunk;
      const request = JSON.parse(source);
      if (behavior === "redirect") { res.writeHead(307, { Location: destination }); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "private-debug-detail" } }));
    });
    const result = await checkConnector(url);
    assert.equal(result.ok, false);
    assert.equal(result.checks.at(-1).name, "initialize");
    assert.equal(result.checks.at(-1).detail.code, behavior === "rpc" ? "MCP_RPC_ERROR" : "CONNECTION_FAILED");
    if (behavior === "rpc") assert.equal(result.checks.at(-1).detail.rpcCode, -32601);
    assert.ok(!JSON.stringify(result).includes("private-debug-detail"));
  }
  assert.equal(redirected, 0);
});

test("standalone check applies one deadline and closes a stalled response body", { timeout: 12000 }, async t => {
  const { checkConnector } = await load();
  let open = 0;
  const url = await endpoint(t, (req, res) => {
    req.resume(); open++;
    res.on("close", () => open--);
    res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"service":');
  });
  const started = Date.now();
  const result = await checkConnector(url);
  assert.equal(result.ok, false);
  assert.equal(result.checks.at(-1).detail.code, "TIMEOUT");
  assert.ok(Date.now() - started < 10000);
  for (let i = 0; i < 50 && open; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(open, 0);
});
