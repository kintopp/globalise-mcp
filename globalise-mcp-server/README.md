# GLOBALISE MCP Server

> **IMPORTANT**: The hosted instance of this server has been _turned off_ in deference to the [official MCP server](https://globalise.nl/content/ai-assistant) of the [Globalise project](https://globalise.nl/). The hosted URL (`https://globalise-mcp-production.up.railway.app/mcp`) in the instructions below no longer works. The code remains available to run locally, but there are currently no plans to update it to draw on the Globalise project's new APIs and resources.

## Overview

A TypeScript MCP server, built on the official [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk), that exposes ten tools over two transports: **stdio** for local hosts (Claude Desktop, ChatGPT Desktop) and **Streamable HTTP** (Express) for web hosts and the hosted Railway instance. The tools fall into two groups. The transcription tools (`search`, `retrieve`, `navigate`, `inspect_page_image`) proxy the upstream GLOBALISE services — the Gloccoli search API, TextRepo text storage, AnnoRepo annotations, and the Dutch National Archives IIIF image service — behind a unified client with caching, a byte-budget response trimmer, and structured error mapping. The archival finding-aid and glossary tools run entirely offline against bundled SQLite databases (an FTS5-indexed TANAP archival index plus the commodities and weights-&-measures reference glossaries), read via Node's built-in `node:sqlite` — the dependency tree is pure JavaScript, with no native binaries.

The server also registers an interactive document viewer: a single-file Vite SPA (OpenSeadragon deep-zoom scan beside the line-numbered transcription) served as an MCP Apps resource and rendered inline by supporting hosts, with a pair of session tools providing a two-way channel between the model and the open viewer. Finally, `scripts/cli.mjs` (`glob-mcp`) is a headless CLI **client** that drives the same server tools an LLM does — useful as a `jq`-friendly pipe or a debug harness.

## Architecture

```mermaid
%%{init: {"flowchart": {"rankSpacing": 75}}}%%
flowchart TD
    A["LLM host / glob-mcp CLI"] --> B1["stdio JSON-RPC"]
    A --> B2["Streamable HTTP<br/>(Express)"]
    B1 --> C["src/index.ts<br/>createServer + register tools"]
    B2 --> C

    C --> G1["Transcription tools (4)<br/>search · retrieve · navigate ·<br/>inspect_page_image"]
    C --> G2["Finding-aid & glossary tools (3)<br/>find_archival_documents ·<br/>lookup_commodity · lookup_measure"]
    C --> G3["Viewer tools (3)<br/>view_document_ui · navigate_viewer ·<br/>poll_viewer_commands"]

    G1 --> GC["api-client<br/>cache, error mapping"]
    G3 --> GC
    GC -. "fetch" .-> GLO["Gloccoli search &<br/>retrieval API"]

    G2 --> FTS["FTS5 query sanitizer"]
    FTS --> DBU["database.ts<br/>node:sqlite, read-only"]
    DBU --> ARC[("archival-index.sqlite<br/>TANAP finding aids, ~112 MB")]
    DBU --> REF[("reference.sqlite<br/>commodities + measures")]

    G1 --> IM["iiif utils<br/>region math, dimension parser"]
    IM -. "fetch crop" .-> IIIF["National Archives<br/>IIIF image service"]

    G3 --> UI["ui://globalise/document-viewer.html<br/>single-file Vite SPA (OpenSeadragon)"]
    UI --> V["Viewer iframe<br/>rendered by the host"]
    V -. "deep-zoom tiles" .-> IIIF
    V -- "poll" --> G3
    G3 <--> VS["viewer-session<br/>command queue"]

    G1 --> O["response-size trimmer →<br/>content + structuredContent"]
    G2 --> O
    O --> A

    classDef client fill:#eef2ff,stroke:#4f46e5,color:#111827;
    classDef server fill:#ecfeff,stroke:#0891b2,color:#111827;
    classDef tools fill:#fef3c7,stroke:#d97706,color:#111827;
    classDef wrapper fill:#f3e8ff,stroke:#9333ea,color:#111827;
    classDef api fill:#dcfce7,stroke:#16a34a,color:#111827;
    classDef data fill:#ffe4e6,stroke:#e11d48,color:#111827;
    classDef backend fill:#e5e7eb,stroke:#374151,color:#111827;

    class A,B1,B2,V client;
    class C server;
    class G1,G2,G3 tools;
    class VS,O,UI wrapper;
    class GC,IM api;
    class FTS,DBU,ARC,REF data;
    class GLO,IIIF backend;
```

## Requirements

- **Node 24.x** — the server uses the built-in `node:sqlite` module, which needs no flag on Node 24. The `engines` field pins `>=24.22.1 <25` to match the runtime bundled with Claude Desktop.
- **~150 MB of disk** for the local databases: the committed `data/*.sqlite.gz` archives (~29 MB) are decompressed to ~120 MB on first build and kept alongside.
- **Network access** to the upstream GLOBALISE services for the transcription tools (locally-run servers may receive upstream `403` responses — see the transports table under [CLI](#cli)); the finding-aid and glossary tools work fully offline.
- **No native binaries** — all dependencies are pure JavaScript, so there is no compilation step and the same install works across platforms.

## Quick Start

**Local** 

stdio:
```bash
npm install && npm run build && node dist/index.js
```

Note that currently (October, 2026) Mistral Vibe can't use a locally hosted MCP server.

HTTP:
```bash
TRANSPORT=http PORT=3000 node dist/index.js
```

## Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "globalise": {
      "command": "node",
      "args": ["/absolute/path/to/globalise-mcp-server/dist/index.js"]
    }
  }
}
```

### Extension bundle (`.mcpb`)

For a one-click install, download `globalise-voc-research.mcpb` from the [latest release](https://github.com/kintopp/globalise-mcp/releases/latest) and open it with Claude Desktop, or build it yourself:

```bash
npm ci
npm run build:mcpb     # → mcpb-build/globalise-voc-research.mcpb
```

The bundle is ~5 MB, runs on Claude Desktop's own Node 24 and needs no config-file editing. It ships the glossary database but not the ~112 MB archival index: the server downloads that once, on first use of `find_archival_documents` or the viewer, into the data directory chosen at install time (default `~/.globalise-mcp`). The install dialog also exposes debug logging and the structured-content switch. See [docs/mcpb.md](docs/mcpb.md) for the lazy download, staging and validation details. The companion research skill (`skill/globalise-voc-research/`) is published alongside the bundle on the release page.

**Hosted instance** (no setup required):
```
https://globalise-mcp-production.up.railway.app/mcp
```
## CLI

`scripts/cli.mjs` (`glob-mcp`) is a headless MCP **client** over this server's stateless tools. A CLI
query and an LLM query call the *same* `callTool()` on the *same* server, so results are identical — it
doubles as a `jq`-friendly pipe, an offline debug harness, and an agent bootstrap. JSON-first output:
list tools → JSONL, single-object tools → one compact JSON; counts/notes go to stderr. Four tools
(`globalise_view_document_ui`, `globalise_inspect_page_image`, `globalise_navigate_viewer`,
`globalise_poll_viewer_commands`) are excluded — the viewer and the two session tools need the MCP-App
iframe, and the image tool returns base64 bytes for the model, none of which is meaningful headless.
Exit codes: `0` ok · `1` tool/connection error · `2` usage error.

### Install (CLI-only)

Node 24.x is the only prerequisite — no extra tooling. From `globalise-mcp-server/`:

```bash
npm run setup   # stdio (default): install deps + build (decompresses the local DBs) — run once
npm run deps    # http-only: install just the npm deps (the MCP SDK); skips the build + DBs
```

Both are thin aliases (`setup` = `npm install && npm run build`; `deps` = `npm install`) that exist to
name the two starting points: the hosted-server route needs neither the build nor the ~120 MB of DBs.

### Transports & requirements

The CLI defaults to **stdio** (spawns `node dist/index.js` locally). Pass `--http <url>` (or set
`GLOBALISE_MCP_HTTP`) to drive a running server instead — e.g. the hosted Railway instance, no local
build required. `--protocol <legacy|auto|2026-07-28>` picks the MCP protocol era (default `legacy`;
`auto` and `2026-07-28` probe first, which over stdio spawns a short-lived extra server process).

| | **stdio** (default) | **http** (`--http <url>`) |
|---|---|---|
| Setup | `npm run setup` | `npm run deps` |
| Node.js | 24.x | 24.x |
| Local build (`dist/`) | required | — |
| Local DBs (~120 MB) | required (build decompresses them) | — |
| Network | only `search` / `retrieve` / `navigate`; these may receive upstream 403, while `find` / `commodity` / `measure` run offline | always (to the remote server) |
| Best for | local development and offline finding-aid + glossary lookups | quickest start and hosted transcription access, no 120 MB build |

### Usage

Everything after `npm run cli --` is forwarded verbatim to the CLI (the `--` is what stops npm from
eating the flags); `node scripts/cli.mjs …` is the equivalent direct invocation.

```bash
# stdio (after `npm run setup`): glob-mcp spawns node dist/index.js
npm run cli -- search "peper" --inventoryNumber 9966 --max 5 --fields id,document
npm run cli -- search "peper AND malabar" --yearFrom 1700 --yearTo 1710 --max 5   # year window via the archival index
npm run cli -- retrieve NL-HaNA_1.04.02_9966_0106 --json
npm run cli -- find "Amsterdam" --source gm --chamber Amsterdam --max 5 --table
npm run cli -- commodity "mace" --fields prefLabelNl,prefLabelEn
npm run cli -- navigate NL-HaNA_1.04.02_9966_0106 --direction next --fields targetDocument

# http (after `npm run deps`): point at a running server — instant, no local build
npm run cli -- --http https://globalise-mcp-production.up.railway.app/mcp search "nootmuskaat" --max 3
npm run cli -- --http https://globalise-mcp-production.up.railway.app/mcp retrieve NL-HaNA_1.04.02_9966_0106 --json
GLOBALISE_MCP_HTTP=https://globalise-mcp-production.up.railway.app/mcp npm run cli -- find "Batavia"

# discovery / dry-run / batch
npm run cli -- --help                       # offline-safe usage + command list
npm run cli -- search --help                # schema-derived flags + a worked example
npm run cli -- tools --compact              # compact capability manifest (agent bootstrap)
npm run cli -- --show-call search "peper"   # resolve {tool, arguments} without calling
printf 'peper\nfoelie\n' | npm run --silent cli -- commodity --stdin --max 2 --fields prefLabelNl
```

**Piping:** `npm run` prints a `> globalise-mcp-server@x.y.z cli` banner to **stdout**, which would
corrupt the JSONL stream. When piping into `jq` or a file, either pass `--silent` *before* the script
name (`npm run --silent cli -- …`, as above) or call `node scripts/cli.mjs …` directly — both leave
stdout pure, with counts and notes on stderr. `npm test` covers the CLI offline (`test:cli-offline`,
with the upstream stubbed via `BROCCOLI_BASE_URL`); `npm run test:cli` runs it against the live
upstream and is out of the default chain, since it needs network.

## Environment Variables

All optional, read straight from `process.env`. The full list with comments is in [`.env.example`](.env.example); the ones you are most likely to set:

| Variable | Default | Purpose |
|----------|---------|---------|
| `TRANSPORT` | `stdio` | `http` for Streamable HTTP mode |
| `PORT` | `3000` | HTTP port |
| `ARCHIVAL_DB_PATH` | `data/archival-index.sqlite` | Location of the archival finding-aid index |
| `ARCHIVAL_DB_URL` | unset | Where to download the index (`.gz`) when it is missing at the path above; unset means no download and the finding-aid tool reports the index as unavailable |
| `REFERENCE_DB_PATH` | `data/reference.sqlite` | Location of the commodities + measures glossaries |
| `DEBUG` | `false` | `true` adds a response-length debug line per tool call on stderr |
| `MCP_ALLOWED_ORIGINS` | claude.ai, claude.com, chatgpt.com, openai.com, mistral.ai and their subdomains | **Enforced** Origin guard: rejects non-allowlisted browser origins with HTTP 403 (spec MUST, DNS-rebinding mitigation). Exact origins or `*.domain` globs; `*` disables (logged at startup; the public deployment runs this way). |
| `MCP_ALLOWED_HOSTS` | unset | Comma-separated hostnames `/mcp` answers to, besides localhost and `RAILWAY_PUBLIC_DOMAIN`. A local run accepts only localhost by default; with a non-loopback `MCP_BIND_HOST` and nothing set here the Host check is off (logged at startup). `/health` is never checked. |
| `MCP_BIND_HOST` | `127.0.0.1`; all interfaces when `RAILWAY_PUBLIC_DOMAIN` is set | HTTP listen address. `railway run` sets `RAILWAY_PUBLIC_DOMAIN` locally too. |
| `ALLOWED_ORIGINS` | `*` | **Advisory** CORS allowlist — sets `Access-Control-Allow-Origin` response headers only; rejects nothing. Comma-separated; `*` allows all. This is a *separate* var from `MCP_ALLOWED_ORIGINS`: tightening the 403 guard does **not** tighten CORS headers, and vice versa. |
| `STRUCTURED_CONTENT` | `true` | Set `false` to strip `outputSchema`/`structuredContent` for clients that reject them (MSTY, Jan.ai) |

## Development

```bash
npm run build                 # Viewer UI → tsc → stamp dist/version.txt → decompress the local DBs
npm run dev                   # tsc watch mode (npm run dev:ui rebuilds the viewer)
npm run lint                  # eslint over src/ and scripts/ — not part of npm test
npm run inspector             # Build + run against MCP Inspector
npm test                      # 28-step offline suite: typechecks, FTS, DB tools, viewer, CLI, response sizing, version sync, smoke, HTTP shutdown
npm run test:cli              # CLI against the live upstream (needs dist/, the DBs and network)
npm run test:live             # Opt-in live upstream tests; fails with 403 when local upstream access is denied
npm run build:mcpb            # Pack the extension bundle: clean `dist/`, build, stage, smoke-test, validate the manifest
npm run build:db              # Regenerate data/archival-index.sqlite from data/sources/ (slow)
npm run build:db:commodities  # Regenerate data/reference.sqlite
```

CI (`.github/workflows/ci.yml`) runs `lint → build → test → build:mcpb → test:mcpb → data-freshness check (non-blocking)` on every push.

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details. **The MIT License covers the source code only**; the bundled and derived datasets carry their own terms.