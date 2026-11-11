"use strict";

const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { tools } = require("./tools.cjs");
const { version } = require("./package.json");

const TIMEOUT_MS = 5000;
const SERVICE = "topology-gomoku-arena";

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function endpointFor(value) {
  let base;
  try { base = new URL(value); } catch {
    throw failure("INVALID_URL", "Use the local Arena base URL.");
  }
  if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || base.pathname !== "/") {
    throw failure("LOCAL_ONLY", "MCP diagnostics require a loopback HTTP base URL without credentials, path, query or fragment.");
  }
  return new URL("/mcp", base);
}

// This checks the server with an independent SDK client. It cannot inspect or
// certify a desktop client's connector settings or its current conversation.
async function checkMcp(baseUrl) {
  const endpoint = endpointFor(baseUrl);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), TIMEOUT_MS);
  const cleanups = [];
  const client = new Client({ name: "topology-gomoku-arena-diagnostics", version });
  const wire = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { redirect: "error" },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    fetch: (input, init = {}) => {
      // Cover both requests and streaming bodies, including the SDK's optional
      // background GET. Node 20.0 does not yet provide AbortSignal.any.
      const controller = new AbortController();
      const abort = () => controller.abort();
      for (const signal of [deadline.signal, init.signal]) {
        if (!signal) continue;
        signal.addEventListener("abort", abort, { once: true });
        cleanups.push(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
      }
      return fetch(input, { ...init, redirect: "error", signal: controller.signal });
    }
  });
  const options = { signal: deadline.signal, timeout: TIMEOUT_MS };
  let stage = "initialize";
  try {
    await client.connect(wire, options);
    const serverInfo = client.getServerVersion();
    if (serverInfo?.name !== SERVICE) {
      throw failure("MCP_WRONG_SERVER", "The MCP endpoint is not Topology Gomoku Arena. Check the service address.");
    }
    stage = "tools/list";
    const result = await client.listTools({}, options);
    const expected = Object.keys(tools).sort();
    const names = result.tools.map(tool => tool.name).sort();
    if (result.nextCursor || names.length !== expected.length || names.some((name, index) => name !== expected[index])) {
      throw failure("MCP_TOOLS_MISMATCH", "The MCP endpoint did not provide the complete Arena player tool set. Restart the service from this checkout.");
    }
    stage = "ping";
    await client.ping(options);
    return {
      connected: true,
      transport: "streamable-http",
      mcpUrl: endpoint.href,
      serverInfo: { name: serverInfo.name, version: serverInfo.version },
      protocolVersion: wire.protocolVersion,
      toolCount: names.length,
      toolNames: names,
      ping: true,
      clientSessionVerified: false
    };
  } catch (error) {
    if (deadline.signal.aborted || error.code === -32001) {
      throw failure("MCP_TIMEOUT", `MCP diagnostics timed out during ${stage} (5 seconds total).`);
    }
    if (["MCP_WRONG_SERVER", "MCP_TOOLS_MISMATCH"].includes(error.code)) throw error;
    // Do not echo arbitrary server bodies, auth challenges or local runtime
    // records into a setup prompt. The failing protocol stage is sufficient.
    throw failure("MCP_CHECK_FAILED", `MCP diagnostics failed during ${stage}. Check the service address and local connection.`);
  } finally {
    clearTimeout(timer);
    deadline.abort();
    await client.close().catch(() => {});
    for (const cleanup of cleanups) cleanup();
  }
}

module.exports = { checkMcp };
