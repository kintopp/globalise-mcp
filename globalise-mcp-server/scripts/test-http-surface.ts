/**
 * HTTP surface outside the MCP protocol: the per-IP rate limit on POST /mcp and
 * the browser landing page on GET / and GET /mcp.
 *
 * How it could fail:
 *   - the limit never triggers, or triggers below the configured number
 *   - a 429 lacks Retry-After or a JSON-RPC error body
 *   - one client's limit throttles another client (keyed on the proxy, not the
 *     X-Forwarded-For client)
 *   - GET /mcp from an MCP client (event-stream or wildcard Accept) gets HTML, not 405
 *   - a browser gets the raw 405 or "Cannot GET /"
 *   - the landing page loses its CSP, or a route loses nosniff/HSTS, or HSTS
 *     gains includeSubDomains (other apps share Railway's up.railway.app)
 *   - responses advertise Express via X-Powered-By
 *   - a local run listens beyond loopback, or answers a foreign Host on /mcp
 *     (DNS rebinding); the Host check reaches /health, which Railway probes
 *     with its own Host
 *   - a hosted run refuses its Railway domain, or MCP_ALLOWED_ORIGINS=* still
 *     refuses a foreign Origin or its browser preflight, or turns the check
 *     off without a log line
 *
 * Requires a prior `npm run build` (runs dist/index.js).
 *
 * Run with: npm run test:http-surface
 */

import { spawn } from 'node:child_process';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, finish, waitForHealth } from './test-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.join(__dirname, '..', 'dist', 'index.js');
const PORT = 3921;
const LIMIT = 5;
const base = `http://localhost:${PORT}`;

const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'http-surface-test', version: '1.0.0' } },
});

const post = (forwardedFor: string) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': forwardedFor },
    body: INIT,
  });

/** Raw request, because fetch() forbids setting Host. */
const statusWithHost = (port: number, path: string, host: string, method = 'POST'): Promise<number> =>
  new Promise((resolve, reject) => {
    const body = method === 'POST' ? INIT : undefined;
    const req = request(
      { host: '127.0.0.1', port, path, method, headers: {
        host, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(body && { 'content-length': Buffer.byteLength(body) }) } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); },
    );
    req.on('error', reject);
    req.end(body);
  });

async function hostAndOriginChecks() {
  console.log('4. Host check and bind, local run');
  const localPort = PORT + 1;
  const local = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, TRANSPORT: 'http', PORT: String(localPort), RAILWAY_PUBLIC_DOMAIN: '', MCP_BIND_HOST: '', MCP_ALLOWED_HOSTS: '', MCP_ALLOWED_ORIGINS: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let localErr = '';
  local.stderr?.on('data', (c) => { localErr += c; });
  try {
    await waitForHealth(local, localPort, 10_000);
    check(localErr.includes('[HTTP] Bound to: 127.0.0.1'), 'a local run binds 127.0.0.1');
    check((await statusWithHost(localPort, '/mcp', 'evil.example.com')) === 403, 'a foreign Host on POST /mcp is 403');
    check((await statusWithHost(localPort, '/mcp', `localhost:${localPort}`)) === 200, 'Host localhost on POST /mcp is 200');
    check((await statusWithHost(localPort, '/health', 'evil.example.com', 'GET')) === 200, '/health ignores the Host');
  } finally {
    local.kill('SIGTERM');
  }

  console.log('5. hosted run with MCP_ALLOWED_ORIGINS=*');
  const hostedPort = PORT + 2;
  const hosted = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, TRANSPORT: 'http', PORT: String(hostedPort), RAILWAY_PUBLIC_DOMAIN: 'globalise.example.test', MCP_ALLOWED_ORIGINS: '*', MCP_BIND_HOST: '', MCP_ALLOWED_HOSTS: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let hostedErr = '';
  hosted.stderr?.on('data', (c) => { hostedErr += c; });
  try {
    await waitForHealth(hosted, hostedPort, 10_000);
    check(/\[HTTP\] Bound to: (::|0\.0\.0\.0)\n/.test(hostedErr), 'a hosted run binds all interfaces');
    check(hostedErr.includes('[ORIGIN] Validation DISABLED'), 'the disabled Origin check is logged');
    check((await statusWithHost(hostedPort, '/mcp', 'globalise.example.test')) === 200, 'the Railway domain is an allowed Host');
    check((await statusWithHost(hostedPort, '/mcp', 'evil.example.com')) === 403, 'a foreign Host is still 403');
    const foreign = await fetch(`http://127.0.0.1:${hostedPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', origin: 'http://evil.example.com' },
      body: INIT,
    });
    check(foreign.status === 200, `a foreign Origin is served (got: ${foreign.status})`);
    const pre = await fetch(`http://127.0.0.1:${hostedPort}/mcp`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example.com', 'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, accept, mcp-protocol-version' },
    });
    check(pre.status === 204 && pre.headers.get('access-control-allow-origin') === '*', `a foreign preflight passes (got: ${pre.status})`);
  } finally {
    hosted.kill('SIGTERM');
  }
}

async function main() {
  const proc = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, TRANSPORT: 'http', PORT: String(PORT), RATE_LIMIT_PER_MINUTE: String(LIMIT) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  try {
    await waitForHealth(proc, PORT, 10_000);

    console.log('1. per-IP rate limit on POST /mcp');
    const statuses: number[] = [];
    for (let i = 0; i < LIMIT; i++) statuses.push((await post('203.0.113.1')).status);
    check(statuses.every((s) => s === 200), `first ${LIMIT} requests pass (got: ${statuses.join(',')})`);
    const over = await post('203.0.113.1');
    check(over.status === 429, `request ${LIMIT + 1} gets 429 (got: ${over.status})`);
    const retryAfter = Number(over.headers.get('retry-after'));
    check(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60, `429 carries Retry-After in seconds (got: ${over.headers.get('retry-after')})`);
    const body = (await over.json().catch(() => undefined)) as { jsonrpc?: string; error?: { message?: string }; id?: unknown } | undefined;
    check(body?.jsonrpc === '2.0' && body.id === null, '429 body is a JSON-RPC error');
    check(
      body?.error?.message === `Too Many Requests: limit is ${LIMIT} requests per minute per client; retry after ${retryAfter} s`,
      `429 message names the limit (got: ${body?.error?.message})`,
    );
    const other = await post('203.0.113.2');
    check(other.status === 200, `another client IP is unaffected (got: ${other.status})`);
    const health = await fetch(`${base}/health`, { headers: { 'x-forwarded-for': '203.0.113.1' } });
    check(health.status === 200, `the limit covers POST /mcp only (/health got: ${health.status})`);

    console.log('2. landing page');
    for (const p of ['/', '/mcp']) {
      const r = await fetch(`${base}${p}`, { headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } });
      const text = await r.text();
      check(
        r.status === 200 && (r.headers.get('content-type') ?? '').startsWith('text/html') && text.includes('https://github.com/kintopp/globalise-mcp/'),
        `browser GET ${p} gets the HTML page (got: ${r.status} ${r.headers.get('content-type')})`,
      );
      check((r.headers.get('vary') ?? '').toLowerCase().includes('accept'), `GET ${p} varies on Accept`);
      check(/default-src 'none'/.test(r.headers.get('content-security-policy') ?? ''), `GET ${p} landing page carries a CSP`);
    }
    for (const accept of ['text/event-stream', '*/*', 'application/json']) {
      const r = await fetch(`${base}/mcp`, { headers: { accept } });
      check(r.status === 405 && r.headers.get('allow') === 'POST', `GET /mcp with Accept ${accept} still gets 405 (got: ${r.status})`);
    }
    const root = await fetch(`${base}/`, { headers: { accept: 'application/json' } });
    check(root.status === 404, `non-browser GET / is unchanged (got: ${root.status})`);

    console.log('3. security headers');
    for (const p of ['/mcp', '/health']) {
      const r = await fetch(`${base}${p}`, { headers: { accept: 'application/json' } });
      check(r.headers.get('x-content-type-options') === 'nosniff', `GET ${p} sends nosniff`);
      check(
        r.headers.get('strict-transport-security') === 'max-age=31536000',
        `GET ${p} sends HSTS without includeSubDomains (got: ${r.headers.get('strict-transport-security')})`,
      );
      check(r.headers.get('x-powered-by') === null, `GET ${p} doesn't advertise Express`);
    }
  } finally {
    proc.kill('SIGTERM');
  }

  await hostAndOriginChecks();
  finish('HTTP surface');
}

main().catch((error) => {
  console.error('HTTP surface test crashed:', error);
  process.exit(1);
});
