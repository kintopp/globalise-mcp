/**
 * Protocol-era matrix: the server must serve both the 2025-era (legacy) and
 * 2026-07-28 (modern) protocols over stdio and HTTP. Each connection asserts
 * the negotiated era, tool listing, an offline tool call and the MCP Apps
 * resource read; the HTTP child also answers /health, returns the 2026-07-28
 * error bodies (-32022 unsupported version, -32020 header/body mismatch),
 * server/discover and listChanged: false, and the cache hints. Cache hints
 * fail if: a list or discover result is uncached or hinted longer than an hour
 * (strict schemas make a stale list a hard error), the viewer read is not
 * hinted, a tools/call result or a 2025-11-25 response carries cache fields, or
 * the cached tools/list changes order between requests. It is then SIGTERMed
 * while a modern subscriptions/listen stream is open, to prove the shutdown
 * drains (exit 0, no forced-exit backstop) and closes the stream. On a hung
 * drain the backstop also exits 0, which is why the backstop and elapsed
 * checks matter, not just the exit code.
 *
 * Client logging over HTTP: a 2025 client is named once, on an `initialize`
 * line; a 2026-07-28 tool call names its client on its own log line. Failure
 * modes: fields missing, capability values (not just names) leaking into the
 * log, or a modern client also emitting an `initialize` line.
 *
 * Requires a prior `npm run build` (runs dist/index.js).
 *
 * Run with: npm run test:protocol-eras
 */

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport, type ClientOptions } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { check, finish, waitForHealth } from './test-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.join(__dirname, '..', 'dist', 'index.js');
const PORT = 3919;

// Duplicated from smoke-test.ts (source of truth); importing it would run the whole smoke test.
const EXPECTED_TOOLS = [
  'globalise_search_transcriptions',
  'globalise_retrieve_document',
  'globalise_navigate',
  'globalise_find_archival_documents',
  'globalise_lookup_commodity',
  'globalise_lookup_measure',
  'globalise_inspect_page_image',
  'globalise_navigate_viewer',
  'globalise_poll_viewer_commands',
  'globalise_view_document_ui',
];

const MODERN_REVISION = '2026-07-28';
const MODERN: ClientOptions = { versionNegotiation: { mode: { pin: MODERN_REVISION } } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function exercise(client: Client, label: string, expectedEra: 'legacy' | 'modern'): Promise<void> {
  console.log(label);
  const era = client.getProtocolEra();
  check(era === expectedEra, `${label}: era is ${expectedEra} (got: ${era})`);
  check(Boolean(client.getInstructions()), `${label}: server instructions present`);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  check(
    names.length === EXPECTED_TOOLS.length && EXPECTED_TOOLS.every((n) => names.includes(n)),
    `${label}: tool set matches (got ${names.length})`,
  );

  const res = await client.callTool({ name: 'globalise_lookup_commodity', arguments: { query: 'peper', size: 2 } });
  const content = res.content as Array<{ type: string; text?: string }>;
  const payload = JSON.parse(content[0]?.text ?? '{}');
  check(!res.isError && payload.total?.value > 0, `${label}: commodity lookup (total: ${payload.total?.value})`);

  const resource = await client.readResource({ uri: 'ui://globalise/document-viewer.html' });
  const item = resource.contents[0] as { mimeType?: string; text?: string } | undefined;
  console.log(`  viewer mimeType: ${item?.mimeType}`);
  check(
    resource.contents.length === 1 && item?.mimeType === 'text/html;profile=mcp-app' && (item.text?.length ?? 0) > 400_000,
    `${label}: viewer resource (${item?.text?.length} chars)`,
  );
}

async function stdioClient(options?: ClientOptions): Promise<Client> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], stderr: 'pipe' });
  const client = new Client({ name: 'globalise-era-test', version: '1.0.0' }, options);
  await client.connect(transport);
  return client;
}

async function main() {
  const clients: Client[] = [];
  let child: ChildProcess | undefined;
  try {
    const a = await stdioClient();
    clients.push(a);
    await exercise(a, 'A. stdio / default', 'legacy');

    // Spawns two processes: the SDK probes the era on a short-lived sibling first.
    const b = await stdioClient(MODERN);
    clients.push(b);
    await exercise(b, 'B. stdio / pin 2026-07-28', 'modern');

    const proc = spawn(process.execPath, [serverEntry], {
      // D2 sends 1,025 POSTs from one IP; test-http-surface.ts covers the limiter.
      env: { ...process.env, TRANSPORT: 'http', PORT: String(PORT), RATE_LIMIT_PER_MINUTE: '0' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child = proc;
    let stderr = '';
    proc.stderr?.on('data', (d) => {
      stderr += String(d);
    });
    type LogLine = Record<string, unknown>;
    const logLines = (from: number, to = stderr.length): LogLine[] =>
      stderr.slice(from, to).split('\n').flatMap((l) => {
        try {
          const v = JSON.parse(l) as unknown;
          return v && typeof v === 'object' ? [v as LogLine] : [];
        } catch {
          return [];
        }
      });
    const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
    const health = await waitForHealth(proc, PORT, 10_000);

    console.log('C0. /health');
    check(health.status === 'ok', 'health endpoint responds ok');
    check(typeof health.version === 'string' && health.version.length > 0, 'health reports a version');
    check(typeof health.commit === 'string' && health.commit.length > 0, 'health reports a commit');

    const url = new URL(`http://localhost:${PORT}/mcp`);
    const cLog = stderr.length;
    const c = new Client({ name: 'globalise-era-test', version: '1.0.0' });
    clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(url));
    await exercise(c, 'C. http / default', 'legacy');
    await sleep(200);
    const cLines = logLines(cLog);
    const inits = cLines.filter((l) => l.event === 'initialize');
    check(
      inits.length === 1 && inits[0].client === 'globalise-era-test' && inits[0].client_version === '1.0.0' && String(inits[0].protocol).startsWith('2025-'),
      `C: a legacy initialize logs one line naming its client (got: ${JSON.stringify(inits)})`,
    );

    const dLog = stderr.length;
    const d = new Client({ name: 'globalise-era-test', version: '1.0.0' }, MODERN);
    clients.push(d);
    await d.connect(new StreamableHTTPClientTransport(url));
    await exercise(d, 'D. http / pin 2026-07-28', 'modern');
    await sleep(200);
    const dLines = logLines(dLog);
    const dCall = dLines.find((l) => l.tool === 'globalise_lookup_commodity');
    check(
      dCall?.ok === true && dCall.client === 'globalise-era-test' && dCall.client_version === '1.0.0' && dCall.protocol === MODERN_REVISION,
      `D: a modern tool-call log line names the envelope's client, version and protocol (got: ${JSON.stringify(dCall)})`,
    );
    check(!dLines.some((l) => l.event === 'initialize'), 'D: modern requests log no initialize line');

    console.log('D0. tool-call log carries capability names, not values');
    const MARKER = 'capability-value-marker-7f3a';
    const markerLog = stderr.length;
    const markerCall = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_REVISION,
        'mcp-method': 'tools/call',
        'mcp-name': 'globalise_lookup_measure',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'globalise_lookup_measure',
          arguments: { query: 'pond' },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_REVISION,
            'io.modelcontextprotocol/clientInfo': { name: 'globalise-era-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/ui': { [MARKER]: MARKER } } },
          },
        },
      }),
    });
    check(markerCall.status === 200, `raw modern tools/call succeeds (got: ${markerCall.status})`);
    await markerCall.text();
    await sleep(200);
    const markerLine = logLines(markerLog).find((l) => l.tool === 'globalise_lookup_measure');
    check(
      JSON.stringify(markerLine?.capabilities) === JSON.stringify(['extensions']) &&
        JSON.stringify(markerLine?.extensions) === JSON.stringify(['io.modelcontextprotocol/ui']),
      `it logs capability and extension names (got: ${JSON.stringify(markerLine)})`,
    );
    check(!stderr.slice(markerLog).includes(MARKER), 'capability values never reach the log');

    // 2 MiB sits between the 1 MiB limit and the adapter's 4 MiB default, so a
    // non-JSON body this size is only refused if the limit reaches the adapter.
    console.log('D1. request body limit');
    const postBody = (contentType: string, bytes: number) =>
      fetch(url, { method: 'POST', headers: { 'content-type': contentType }, body: 'x'.repeat(bytes) });
    const postRaw = (target: URL, headers: Record<string, string>, body: string) =>
      fetch(target, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    const checkJsonRpcError = async (res: Response, status: number, code: number, label: string) => {
      const body = (await res.clone().json().catch(() => undefined)) as
        | { jsonrpc?: string; error?: { code?: number; message?: string }; id?: unknown }
        | undefined;
      check(
        res.status === status && body?.jsonrpc === '2.0' && body.error?.code === code && Boolean(body.error.message) && body.id === null,
        `${label}: ${status} JSON-RPC error ${code} (got: ${res.status} ${res.headers.get('content-type')})`,
      );
    };

    // A rejected body is the client's mistake: it must stay a log line, not a stack trace.
    const logStart = stderr.length;
    await checkJsonRpcError(await postRaw(url, {}, '{nope'), 400, -32700, 'malformed JSON');
    await checkJsonRpcError(await postBody('application/json', 2 * 1024 * 1024), 413, -32000, 'oversized JSON');
    await checkJsonRpcError(await postRaw(url, { 'content-encoding': 'gzip' }, 'abc'), 415, -32000, 'compressed body');
    await checkJsonRpcError(await postRaw(url, { 'content-type': 'application/json; charset=latin1' }, '{}'), 415, -32000, 'non-UTF charset');
    await sleep(100);
    const rejectionLog = stderr.slice(logStart);
    check(rejectionLog.trim().length > 0, 'rejected bodies are logged');
    check(!/^\s+at /m.test(rejectionLog), `rejected bodies log no stack trace (got: ${rejectionLog.slice(0, 200)})`);

    // The origin check must not depend on the body being parseable.
    await checkJsonRpcError(await postRaw(url, { origin: 'https://evil.example' }, '{nope'), 403, -32000, 'bad origin with malformed JSON');

    const healthBadJson = await postRaw(new URL(`http://localhost:${PORT}/health`), {}, '{nope');
    check(healthBadJson.status === 404, `routes other than /mcp do not parse bodies (got: ${healthBadJson.status})`);

    const overText = await postBody('text/plain', 2 * 1024 * 1024);
    check(overText.status === 413, `oversized non-JSON body refused with 413 (got: ${overText.status})`);
    const underText = await postBody('text/plain', 900 * 1024);
    check(underText.status !== 413, `non-JSON body under the limit is not a 413 (got: ${underText.status})`);

    // The SDK produces these; the checks guard the wire contract across SDK upgrades.
    type ModernReply = {
      error?: { code?: number; data?: { supported?: string[] } };
      result?: {
        supportedVersions?: string[];
        capabilities?: { tools?: { listChanged?: boolean }; resources?: { listChanged?: boolean } };
        instructions?: string;
        resultType?: string;
        ttlMs?: number;
        cacheScope?: string;
        tools?: Array<{ name: string }>;
        contents?: Array<{ text?: string }>;
        isError?: boolean;
      };
    };
    console.log('D1b. 2026-07-28 error bodies, server/discover and cache hints');
    const modernPost = async (
      method: string,
      headerMethod: string,
      version = MODERN_REVISION,
      params: Record<string, unknown> = {},
      mcpName?: string,
    ) => {
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': version,
          'mcp-method': headerMethod,
          ...(mcpName && { 'mcp-name': mcpName }),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientInfo': { name: 'globalise-era-test', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      return { status: r.status, body: (await r.json().catch(() => undefined)) as ModernReply | undefined };
    };
    const badVersion = await modernPost('tools/list', 'tools/list', '1900-01-01');
    check(
      badVersion.status === 400 && badVersion.body?.error?.code === -32022 && badVersion.body.error.data?.supported?.includes(MODERN_REVISION),
      `unsupported version: 400 / -32022 listing the supported versions (got: ${badVersion.status} ${JSON.stringify(badVersion.body?.error)?.slice(0, 160)})`,
    );
    const mismatch = await modernPost('tools/list', 'tools/call');
    check(
      mismatch.status === 400 && mismatch.body?.error?.code === -32020,
      `Mcp-Method header disagreeing with the body: 400 / -32020 (got: ${mismatch.status} ${mismatch.body?.error?.code})`,
    );
    const discover = await modernPost('server/discover', 'server/discover');
    const disc = discover.body?.result;
    check(
      discover.status === 200 && disc?.supportedVersions?.includes(MODERN_REVISION) && disc.capabilities?.tools !== undefined && typeof disc.instructions === 'string' && disc.instructions.length > 0,
      `server/discover returns versions, tool capability and instructions (got: ${discover.status})`,
    );
    check(
      disc?.capabilities?.tools?.listChanged === false && disc.capabilities.resources?.listChanged === false,
      `server/discover advertises listChanged: false for tools and resources (got: ${JSON.stringify(disc?.capabilities)})`,
    );
    const listed = (await modernPost('tools/list', 'tools/list')).body?.result;
    check(listed?.resultType === 'complete', `tools/list is a complete result (got: ${listed?.resultType})`);

    // Deploy-stable results: cached publicly, for at most an hour.
    const HOUR_MS = 60 * 60 * 1000;
    const deployStable = (r: ModernReply['result']) =>
      typeof r?.ttlMs === 'number' && r.ttlMs > 0 && r.ttlMs <= HOUR_MS && r.cacheScope === 'public';
    const hintOf = (r: ModernReply['result']) => `ttlMs=${r?.ttlMs} cacheScope=${r?.cacheScope}`;
    const resList = (await modernPost('resources/list', 'resources/list')).body?.result;
    const viewerUri = 'ui://globalise/document-viewer.html';
    const resRead = (await modernPost('resources/read', 'resources/read', MODERN_REVISION, { uri: viewerUri }, viewerUri)).body?.result;
    check((resRead?.contents?.[0]?.text?.length ?? 0) > 400_000, 'modern resources/read serves the built viewer');
    for (const [label, r] of [['server/discover', disc], ['tools/list', listed], ['resources/list', resList], ['viewer resources/read', resRead]] as const) {
      check(deployStable(r), `${label} carries a public cache hint of at most an hour (got: ${hintOf(r)})`);
    }
    const toolCall = (await modernPost('tools/call', 'tools/call', MODERN_REVISION, { name: 'globalise_lookup_measure', arguments: { query: 'pond' } }, 'globalise_lookup_measure')).body?.result;
    check(
      toolCall !== undefined && !toolCall.isError && !('ttlMs' in toolCall) && !('cacheScope' in toolCall),
      `modern tools/call result carries no cache fields (got: ${toolCall && hintOf(toolCall)})`,
    );

    // A cached list is only useful if every server instance returns the same one.
    const orders = await Promise.all(
      Array.from({ length: 5 }, async () => ((await modernPost('tools/list', 'tools/list')).body?.result?.tools ?? []).map((t) => t.name).join(',')),
    );
    check(
      orders.every((o) => o === orders[0] && o.split(',').length === EXPECTED_TOOLS.length),
      'tools/list returns the same order on every request',
    );

    // 2025-11-25 responses must not change: no cache fields on any result.
    const legacyPost = async (method: string, params: Record<string, unknown>) => {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await r.text();
      // The legacy path answers SSE-framed; take the data line if there is one.
      const data = text.split('\n').find((l) => l.startsWith('data:'));
      return JSON.parse(data ? data.slice(5) : text) as ModernReply;
    };
    const legacyInit = await legacyPost('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'globalise-era-test', version: '1.0.0' } });
    const legacyResults = {
      initialize: legacyInit.result,
      'tools/list': (await legacyPost('tools/list', {})).result,
      'resources/list': (await legacyPost('resources/list', {})).result,
      'resources/read': (await legacyPost('resources/read', { uri: viewerUri })).result,
      'tools/call': (await legacyPost('tools/call', { name: 'globalise_lookup_measure', arguments: { query: 'pond' } })).result,
    };
    for (const [label, r] of Object.entries(legacyResults)) {
      check(r !== undefined && !('ttlMs' in r) && !('cacheScope' in r), `2025-11-25 ${label} carries no cache fields (got: ${r && hintOf(r)})`);
    }
    check(
      (legacyResults['tools/list']?.tools?.length ?? 0) === EXPECTED_TOOLS.length,
      `2025-11-25 tools/list returns the tools (got: ${legacyResults['tools/list']?.tools?.length})`,
    );

    // A listen stream the client abandons must be torn down, or it stays
    // registered and its keep-alive queues chunks forever (heap leak). The
    // observable symptom is the SDK's per-handler cap of 1024 open streams.
    console.log('D2. abandoned subscriptions/listen streams are torn down');
    const listenAndDrop = async (id: number): Promise<string> => {
      const ac = new AbortController();
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN_REVISION,
          'mcp-method': 'subscriptions/listen',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'subscriptions/listen',
          params: {
            notifications: { toolsListChanged: true },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN_REVISION,
              'io.modelcontextprotocol/clientInfo': { name: 'globalise-era-test', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
        signal: ac.signal,
      });
      const { value } = await r.body!.getReader().read();
      ac.abort();
      return new TextDecoder().decode(value);
    };
    const ACK = 'notifications/subscriptions/acknowledged';
    check((await listenAndDrop(1)).includes(ACK), 'subscriptions/listen is acknowledged');
    for (let i = 2; i <= 1024; i++) await listenAndDrop(i);
    await sleep(200);
    const next = await listenAndDrop(1025);
    check(next.includes(ACK), `listen accepted after 1024 dropped streams (got: ${next.slice(0, 120)})`);

    console.log('E. SIGTERM with an open subscriptions/listen stream');
    const sub = await d.listen({ toolsListChanged: true });
    const t0 = Date.now();
    proc.kill('SIGTERM');
    const timer = setTimeout(() => proc.kill('SIGKILL'), 15_000);
    const code = await exited;
    clearTimeout(timer);
    const elapsed = Date.now() - t0;
    console.log(`  exit=${code} elapsed=${elapsed}ms`);
    check(code === 0, `clean exit on SIGTERM (got: ${code})`);
    check(stderr.includes('[SHUTDOWN] SIGTERM received'), 'shutdown sequence logged');
    check(!stderr.includes('drain timed out'), 'drain did not hit the forced-exit backstop');
    check(elapsed < 8000, `drained in ${elapsed}ms (< 8000)`);
    const closed = await Promise.race([sub.closed, sleep(2000).then(() => 'timeout')]);
    console.log(`  subscription closed: ${closed}`);
    check(closed === 'graceful', `listen stream ended gracefully (got: ${closed})`);
  } finally {
    for (const cl of clients) await cl.close().catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

main()
  .then(() => {
    finish('Protocol eras');
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
