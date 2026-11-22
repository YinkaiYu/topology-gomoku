#!/usr/bin/env node
// Standalone Node 20 check: no npm packages or client settings are required.
import { pathToFileURL } from 'node:url';

const SERVICE = 'topology-gomoku-arena';
const DEFAULT_URL = 'http://127.0.0.1:4318';
const TIMEOUT_MS = 8000;
const MAX_BYTES = 512 * 1024;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const EXPECTED_TOOLS = [
  'arena_draw', 'arena_join', 'arena_move', 'arena_note', 'arena_ready',
  'arena_replay', 'arena_resign', 'arena_rules', 'arena_state', 'arena_wait'
];

function fail(code, message, detail = {}) {
  throw Object.assign(new Error(message), { code, ...detail });
}

export function localBase(value) {
  let url;
  try { url = new URL(value); } catch { fail('INVALID_URL', 'Use a local Arena base URL.'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash || /[?#]/.test(value)) {
    fail('LOCAL_ONLY', 'Use an HTTP loopback base URL without credentials, path, query or fragment.');
  }
  return url.origin;
}

export function parseArgs(argv) {
  const options = { url: DEFAULT_URL, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') options.json = true;
    else if (argv[i] === '--url') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) fail('USAGE', '--url requires a local Arena base URL.');
      options.url = argv[++i];
    } else fail('USAGE', 'Use --url URL and/or --json.');
  }
  options.url = localBase(options.url);
  return options;
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch { fail('INVALID_JSON', 'The endpoint did not return valid JSON.'); }
}

// Arena uses stateless JSON responses; this helper checks that exact endpoint.
async function readMessage(response, id, signal) {
  const type = response.headers.get('content-type') || '';
  if (!type.toLowerCase().startsWith('application/json')) fail('CONTENT_TYPE', 'Expected the Arena JSON response.');
  if (!response.body) fail('EMPTY_RESPONSE', 'The endpoint returned no response body.');
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const decoder = new TextDecoder();
  let source = '', bytes = 0;
  try {
    while (true) {
      if (signal.aborted) fail('TIMEOUT', 'The service check exceeded 8 seconds.');
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) fail('RESPONSE_TOO_LARGE', 'The endpoint response exceeds the diagnostic size limit.');
      source += decoder.decode(value, { stream: true });
    }
    return parseJSON(source + decoder.decode());
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export async function checkConnector(value) {
  const base = localBase(value);
  const verdict = { ok: false, scope: 'server', clientSessionVerified: false, url: base, checks: [] };
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error('The service check exceeded 8 seconds.'), { code: 'TIMEOUT' }));
    }, TIMEOUT_MS);
  });
  let stage = 'health', sessionId, protocolVersion, nextId = 0;
  const pass = detail => verdict.checks.push({ name: stage, pass: true, detail });
  const request = async (pathname, init = {}) => {
    const response = await fetch(`${base}${pathname}`, { ...init, redirect: 'error', signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      fail('HTTP_ERROR', `The endpoint returned HTTP ${response.status}.`, { httpStatus: response.status });
    }
    return response;
  };
  const rpc = async (method, params, notification = false) => {
    const id = notification ? undefined : ++nextId;
    const response = await request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
        ...(sessionId ? { 'MCP-Session-Id': sessionId } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) })
    });
    if (notification) {
      await response.body?.cancel().catch(() => {});
      if (response.status !== 202) fail('MCP_RESPONSE', 'An accepted MCP notification must return HTTP 202.');
      return;
    }
    const message = await readMessage(response, id, controller.signal);
    if (message?.jsonrpc !== '2.0' || message.id !== id) fail('MCP_RESPONSE', 'Invalid or mismatched JSON-RPC response.');
    if (message.error) fail('MCP_RPC_ERROR', 'The MCP endpoint returned a JSON-RPC error.', { rpcCode: message.error.code });
    if (!message.result || typeof message.result !== 'object' || Array.isArray(message.result)) fail('MCP_RESPONSE', 'Missing MCP result object.');
    if (method === 'initialize') sessionId = response.headers.get('mcp-session-id') || undefined;
    return message.result;
  };
  try {
    await Promise.race([(async () => {
    const response = await request('/api/health');
    const health = await readMessage(response, undefined, controller.signal);
    if (health?.service !== SERVICE || typeof health.workspacePath !== 'string' || !health.workspacePath) {
      fail('WRONG_SERVICE', 'Health response does not identify an Arena checkout.');
    }
    verdict.health = { service: health.service, version: health.version, gameVersion: health.gameVersion, workspacePath: health.workspacePath };
    pass('Local Arena checkout identified.');
    stage = 'initialize';
    const initialized = await rpc('initialize', {
      protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: 'topology-gomoku-connector-check', version: '1.0.0' }
    });
    if (initialized.serverInfo?.name !== SERVICE) fail('WRONG_SERVICE', 'MCP server identity is not Topology Gomoku Arena.');
    if (!PROTOCOLS.includes(initialized.protocolVersion)) fail('MCP_VERSION', 'The server selected an unsupported protocol version.');
    protocolVersion = initialized.protocolVersion;
    verdict.protocolVersion = protocolVersion;
    verdict.serverInfo = { name: initialized.serverInfo.name, version: initialized.serverInfo.version };
    pass(`Negotiated ${protocolVersion}.`);
    stage = 'notifications/initialized';
    await rpc('notifications/initialized', undefined, true);
    pass('Initialization notification accepted.');
    stage = 'tools/list';
    const listed = await rpc('tools/list', {});
    const names = Array.isArray(listed.tools) ? listed.tools.map(tool => tool.name).sort() : [];
    if (listed.nextCursor || names.length !== EXPECTED_TOOLS.length || names.some((name, index) => name !== EXPECTED_TOOLS[index])) {
      fail('MCP_TOOLS_MISMATCH', 'Expected the complete set of 10 Arena player tools.');
    }
    verdict.toolCount = names.length;
    verdict.toolNames = names;
    pass('All 10 player tools discovered.');
    stage = 'tools/call';
    const called = await rpc('tools/call', { name: 'arena_state', arguments: { gameId: 'connection-check', token: 'connection-check' } });
    const text = called.content?.find(item => item.type === 'text')?.text;
    const business = typeof text === 'string' ? parseJSON(text) : null;
    if (called.isError !== true || business?.error?.code !== 'GAME_NOT_FOUND') {
      fail('MCP_TOOL_RESULT', 'Expected GAME_NOT_FOUND from the read-only connection check.');
    }
    pass('arena_state reached the service through MCP and returned the expected GAME_NOT_FOUND.');
    verdict.ok = true;
    })(), deadline]);
  } catch (error) {
    const detail = controller.signal.aborted
      ? { code: 'TIMEOUT', message: 'The service check exceeded 8 seconds.' }
      : { code: error.code || 'CONNECTION_FAILED', message: error.code ? error.message : 'Could not complete the local service request.',
        ...(Number.isInteger(error.httpStatus) ? { httpStatus: error.httpStatus } : {}),
        ...(Number.isInteger(error.rpcCode) ? { rpcCode: error.rpcCode } : {}) };
    verdict.checks.push({ name: stage, pass: false, detail });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return verdict;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    if (Number(process.versions.node.split('.')[0]) < 20) fail('NODE_VERSION', 'Node.js 20 or newer is required.');
    options = parseArgs(argv);
  } catch (error) {
    console.error(JSON.stringify({ ok: false, scope: 'server', clientSessionVerified: false, error: { code: error.code, message: error.message } }));
    return 2;
  }
  const result = await checkConnector(options.url);
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const check of result.checks) console.log(`${check.pass ? 'PASS' : 'FAIL'}  ${check.name} — ${typeof check.detail === 'string' ? check.detail : check.detail.message}`);
    if (result.health) console.log(`工作目录：${result.health.workspacePath}`);
    console.log(result.ok ? '服务端 MCP 检查通过；豆包会话仍需通过原生连接器实际调用验收。' : '服务端 MCP 检查未通过。');
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
