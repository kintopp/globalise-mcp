/**
 * HTTP transport for MCP server
 *
 * Stateless Streamable HTTP: createMcpHandler serves both 2025-era and
 * 2026-07-28 clients on POST /mcp, building a fresh server per request. No
 * session IDs, no session maps, nothing to expire — and immune to proxies
 * killing long-lived connections or clients caching stale session IDs.
 */

import type { Server } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMcpHandler, type McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import express, { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import cors from 'cors';
import { createHostGuard, createOriginGuard, resolveAllowedHosts, resolveBindHost } from '../utils/origin.js';
import { LANDING_PAGE_HTML } from './landing-page.js';
import { clientFields, ENVELOPE_REVISION } from '../utils/client-fields.js';

// express.json only reads JSON bodies; the MCP adapter reads the rest.
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

// Keyed by body-parser's err.type: err.status alone would also match errors
// that have nothing to do with the body.
const BODY_REJECTIONS: Record<string, { status: number; code: number; message: string }> = {
  'entity.parse.failed': { status: 400, code: -32700, message: 'Parse error: the request body is not valid JSON' },
  'entity.too.large': { status: 413, code: -32000, message: `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BODY_BYTES} bytes` },
  'encoding.unsupported': { status: 415, code: -32000, message: 'Unsupported Media Type: Content-Encoding is not accepted' },
  'charset.unsupported': { status: 415, code: -32000, message: 'Unsupported Media Type: unsupported request body charset' },
};

const handleBodyRejection: ErrorRequestHandler = (err, _req, res, next) => {
  const rejection = BODY_REJECTIONS[err?.type];
  if (!rejection) {
    next(err);
    return;
  }
  // err.message can quote the client's input, so only the type is logged.
  console.warn(`[MCP] Rejected request body: ${err.type}`);
  res.status(rejection.status).json({
    jsonrpc: '2.0',
    error: { code: rejection.code, message: rejection.message },
    id: null,
  });
};

const LANDING_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

/**
 * Stateless 2025 clients name themselves only in `initialize`, a request of its
 * own whose server closes holding that identity; the tool calls that follow
 * carry none. 2026-07-28 clients are named on each tool-call line (runTool).
 */
function logInitialize(mcp: McpServer): McpServer {
  const { server } = mcp;
  server.onclose = () => {
    const protocol = server.getNegotiatedProtocolVersion();
    const info = server.getClientVersion();
    if (!info || !protocol || protocol >= ENVELOPE_REVISION) return;
    console.error(JSON.stringify({ event: 'initialize', ...clientFields(info, protocol, server.getClientCapabilities()) }));
  };
  return mcp;
}

const RATE_WINDOW_MS = 60_000;
/** Distinct IPs tracked at once; past this the table is cleared rather than grown. */
const MAX_TRACKED_IPS = 10_000;

/**
 * Fixed-window per-IP limit on POST /mcp. In memory, so it is per process,
 * which is all a single Railway instance needs. Client IPs are never logged.
 */
function createRateLimiter(perMinute: number): RequestHandler {
  const windows = new Map<string, { start: number; count: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const ip = req.ip ?? 'unknown';
    let w = windows.get(ip);
    if (!w || now - w.start >= RATE_WINDOW_MS) {
      if (!w && windows.size >= MAX_TRACKED_IPS) {
        for (const [key, entry] of windows) {
          if (now - entry.start >= RATE_WINDOW_MS) windows.delete(key);
        }
        if (windows.size >= MAX_TRACKED_IPS) windows.clear();
      }
      w = { start: now, count: 0 };
      windows.set(ip, w);
    }
    w.count += 1;
    if (w.count <= perMinute) {
      next();
      return;
    }
    const retryAfter = Math.max(1, Math.ceil((w.start + RATE_WINDOW_MS - now) / 1000));
    res.status(429).set('Retry-After', String(retryAfter)).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: `Too Many Requests: limit is ${perMinute} requests per minute per client; retry after ${retryAfter} s` },
      id: null,
    });
  };
}

export interface HttpServerOptions {
  port?: number;
  /** CORS allowlist for browser-facing routes (response headers only). */
  allowedOrigins?: string[];
  /** Server name reported by /health. */
  name?: string;
  /** Server version reported by /health and the startup log (git-tag derived). */
  version?: string;
  /** Deployed commit (short SHA) reported by /health. */
  commit?: string;
  /** Per-IP limit on POST /mcp, requests per minute; 0 disables it. */
  rateLimitPerMinute?: number;
  /** Factory producing a fully configured MCP server, called per connection. */
  createServer: () => McpServer;
}

export interface HttpServerHandle {
  server: Server;
  /** Ends long-lived MCP streams (2026-07-28 subscriptions/listen) that would block server.close(). */
  closeMcp: () => Promise<void>;
}

/**
 * Create and start the HTTP server. Returns the http.Server and the MCP close
 * hook so the caller can drain both on shutdown.
 */
export function createHttpServer(options: HttpServerOptions): HttpServerHandle {
  const { port = 3000, allowedOrigins = ['*'], name = 'mcp-server', version = 'unknown', commit = 'unknown', rateLimitPerMinute = 300, createServer } = options;

  const app = express();

  // Behind Railway's proxy: required so req.ip (the rate limiter's key) is the
  // client from X-Forwarded-For, not the proxy
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // No includeSubDomains: other people's apps share Railway's up.railway.app.
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  // Middleware
  // cors() only emits `Access-Control-Allow-Origin: *` when origin is the STRING
  // '*'; an array containing '*' is an exact-membership list that matches no real
  // browser origin. Collapse a wildcard allowlist to the string form.
  const corsOrigin = allowedOrigins.includes('*') ? '*' : allowedOrigins;
  app.use(cors({ origin: corsOrigin }));
  // inflate: false rejects Content-Encoding'd bodies (415): MCP clients never
  // compress requests, and it keeps zlib/Brotli decoding off attacker input.
  const parseMcpBody = express.json({ limit: MAX_REQUEST_BODY_BYTES, inflate: false });

  // Origin validation on MCP endpoints (spec MUST: 403 on invalid origins).
  // Separate from CORS, which only sets response headers and rejects nothing.
  const originGuard = createOriginGuard();
  const bindHost = resolveBindHost(process.env);
  const hostGuard = createHostGuard(resolveAllowedHosts(process.env, bindHost));

  // Default legacy: 'stateless' keeps 2025-era clients working — don't set 'reject'.
  const mcpHandler = createMcpHandler(() => logInitialize(createServer()), {
    onerror: (error) => console.error('[MCP] Error handling request:', error),
  });
  const handleMcp = toNodeHandler(mcpHandler, {
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    onerror: (error) => console.error('[MCP] adapter error:', error),
  });

  // ==========================================================================
  // Health Check Endpoint
  // ==========================================================================

  app.get('/health', originGuard, (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      // `server`/`commit` mirror the sibling rijksmuseum-mcp+ health shape so a
      // single probe reads uniformly across deployments. `version` is the git
      // tag of the running release; `commit` is the exact deployed SHA (so drift
      // between a tag and prod's auto-deployed HEAD is visible by comparison).
      server: name,
      version,
      commit,
      // Surfaces the runtime the platform actually selected, so the deployed
      // Node version is verifiable via curl (the build pins Node 24 through
      // package.json "engines" + .nvmrc, but Railway's builder ultimately
      // chooses the patch). Expected: v24.x on Railway and in Claude Desktop.
      node: process.version,
    });
  });

  // ==========================================================================
  // Archival index download (thin-.mcpb support)
  // ==========================================================================

  // Serves the committed compressed finding-aid index so thin .mcpb installs
  // can fetch it from this deployment instead of a GitHub release asset —
  // release-download URLs 404 while the repo is private, this route does not.
  // The .gz ships in the deploy (it is the build's own DB source), so there is
  // nothing extra to provision. sendFile handles ETag/ranges; the gzip is the
  // payload itself, not transport encoding, hence the explicit content-type.
  const archivalGzPath = fileURLToPath(new URL('../../data/archival-index.sqlite.gz', import.meta.url));
  app.get('/archival-index.sqlite.gz', originGuard, (_req: Request, res: Response) => {
    if (!existsSync(archivalGzPath)) {
      res.status(404).json({ error: 'archival-index.sqlite.gz is not present on this deployment' });
      return;
    }
    res.sendFile(archivalGzPath, {
      headers: { 'Content-Type': 'application/gzip' },
    });
  });

  // ==========================================================================
  // Streamable HTTP Transport (stateless)
  // ==========================================================================

  /**
   * POST /mcp - Handle MCP requests (both protocol eras)
   *
   * Stateless: the handler builds a fresh server per request and tears it
   * down when the response ends. No session IDs; every request is
   * self-contained.
   */
  const rateLimit: RequestHandler = rateLimitPerMinute > 0
    ? createRateLimiter(rateLimitPerMinute)
    : (_req, _res, next) => next();

  app.post('/mcp', hostGuard, originGuard, rateLimit, parseMcpBody, async (req: Request, res: Response) => {
    try {
      await handleMcp(req, res, req.body);
    } catch (error) {
      console.error('[MCP] Error handling request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  }, handleBodyRejection);

  /**
   * GET /mcp (no server-initiated notification stream in stateless mode) and
   * DELETE /mcp (no sessions to terminate) both get a JSON-RPC 405
   * (spec-legal: servers MAY return 405 for these on the MCP endpoint).
   */
  const methodNotAllowed = (message: string) => (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message },
      id: null,
    });
  };

  // Browsers get a short explanation; MCP clients (Accept: text/event-stream,
  // application/json or */*) still get the 405.
  const wantsHtml = (req: Request) => req.accepts(['json', 'html']) === 'html';
  const landingPage = (req: Request, res: Response, next: NextFunction) => {
    res.vary('Accept');
    if (!wantsHtml(req)) {
      next();
      return;
    }
    res.set('Content-Security-Policy', LANDING_PAGE_CSP).type('html').send(LANDING_PAGE_HTML);
  };

  app.get('/', landingPage);
  app.get('/mcp', hostGuard, originGuard, landingPage, methodNotAllowed('Method Not Allowed: this server runs stateless Streamable HTTP (POST only)'));
  app.delete('/mcp', hostGuard, originGuard, methodNotAllowed('Method Not Allowed: stateless server, no sessions to terminate'));

  // ==========================================================================
  // Start Server
  // ==========================================================================

  const onListening = () => {
    console.error('='.repeat(65));
    console.error('[HTTP] GLOBALISE MCP Server started');
    console.error(`[HTTP] Version: ${version} (commit ${commit})`);
    console.error(`[HTTP] Listening on: http://localhost:${port}`);
    const address = server.address();
    console.error(`[HTTP] Bound to: ${typeof address === 'object' && address ? address.address : bindHost}`);
    console.error('[HTTP] Endpoints:');
    console.error(`[HTTP]   POST http://localhost:${port}/mcp     (Streamable HTTP, stateless)`);
    console.error(`[HTTP]   GET  http://localhost:${port}/health`);
    console.error(`[HTTP]   GET  http://localhost:${port}/archival-index.sqlite.gz`);
    console.error(`[HTTP] CORS: ${allowedOrigins.join(', ')}`);
    console.error(`[HTTP] Rate limit: ${rateLimitPerMinute > 0 ? `${rateLimitPerMinute}/min per IP on POST /mcp` : 'off'}`);
    console.error('='.repeat(65));
  };
  const server = bindHost === undefined ? app.listen(port, onListening) : app.listen(port, bindHost, onListening);

  return { server, closeMcp: () => mcpHandler.close() };
}
