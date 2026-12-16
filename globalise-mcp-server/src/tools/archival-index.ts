/**
 * Archival Index tool for querying local SQLite database of VOC document indexes.
 * Provides access to OBP (Digitized Indexes) and Generale Missiven metadata.
 */

import { z } from 'zod';
import { ensureDatabaseFile, takeProvisionReport, formatMb, getDatabase, isDatabaseAvailable, createConnectionState, type ConnectionState } from '../utils/database.js';
import { ToolError } from '../utils/errors.js';
import { sanitizeFtsQuery, FTS_OPERATORS, FTS_AUTOQUOTE } from '../utils/fts.js';
import { normalizeInventoryList } from '../utils/inventory-scope.js';
import { queryText, shortText, year, stringOrList } from '../utils/input-limits.js';

// Input schema for archival index queries
export const findArchivalDocumentsInputSchema = z.object({
  source: z.enum(['obp', 'gm', 'all']).default('all')
    .describe('Data source: "obp" (Digitized Indexes, ~227K docs), "gm" (Generale Missiven, ~950 letters), "all" (both)'),
  query: queryText('query').optional()
    .describe(`Full-text search in descriptions (SQLite FTS5). ${FTS_OPERATORS}, and (expr) grouping. ${FTS_AUTOQUOTE} (Implicit-AND before a group like \`compagnie (a OR b)\` is rejected by FTS5 itself — write \`compagnie AND (a OR b)\`.) Descriptions are one-line catalogue headings, not a subject index, so prefer the structured filters (settlement/year/inventory) for discovery.`),
  inventoryNumber: stringOrList('inventoryNumber', '1543').optional()
    .describe('Filter by inventory number(s). Single: "1543" or multiple: ["1543", "1068"]'),
  settlement: shortText('settlement').optional()
    .describe('Filter by settlement name (OBP only) — the VOC office the papers came *from* (origin), not the subject. Exact match on one value. Mostly one spelling per place, but unpredictable (e.g. "Malakka" NOT "Malacca"; "Ceylon" NOT the period "Ceijlon"), and a few places are split across spellings (e.g. "Kanton" and "Canton"): run once with includeAggregations, copy every variant from the settlements breakdown (top 20; narrow with yearFrom/yearTo or inventoryNumber to surface a minor office), and run once per variant. Examples: "Ceylon", "Batavia", "Malakka".'),
  yearFrom: year('yearFrom').optional()
    .describe('Filter by earliest year (inclusive). Example: 1700'),
  yearTo: year('yearTo').optional()
    .describe('Filter by latest year (inclusive). Example: 1750'),
  folioFrom: z.number().int().optional()
    .describe('Filter by folio range start (OBP only, requires inventoryNumber)'),
  folioTo: z.number().int().optional()
    .describe('Filter by folio range end (OBP only, requires inventoryNumber)'),
  chamber: shortText('chamber').optional()
    .describe('Filter by VOC chamber (GM only). Values: "Amsterdam", "Zeeland"'),
  htrAvailable: z.boolean().optional()
    .describe('Filter on the IJsberg sub-project flag (GM only). NOT a reliable "has transcriptions" flag: it effectively marks chamber=Zeeland (all 70 Zeeland letters true, all 876 Amsterdam false), yet many Amsterdam inventories ARE transcribed in GLOBALISE. To find letters you can actually read, take the inventoryNumber and probe globalise_search_transcriptions(query="*", size=1) instead of filtering on this.'),
  from: z.number().int().min(0).default(0)
    .describe('Pagination offset (default: 0)'),
  size: z.number().int().min(1).max(500).default(25)
    .describe('Results per page (1-500, default: 25)'),
  includeAggregations: z.boolean().default(true)
    .describe('Include aggregation counts: top 20 settlements and inventories, records per decade (OBP), chambers (GM). Default: true.'),
});

const VOLUME_CANDIDATES_DESCRIPTION = 'Set when this document lies in one of several lettered volumes (e.g. 9014A, 9014B) and the source does not say which: inventoryNumber is then the bare base number, which has no scans of its own — look in these volumes instead. Null otherwise.';

// OBP document result type
const obpDocumentSchema = z.object({
  type: z.literal('obp'),
  id: z.number(),
  idCsv: z.number().nullable(),
  idTanap: z.number().nullable(),
  description: z.string(),
  inventoryNumber: z.string(),
  section: z.string().nullable(),
  folioStart: z.number().nullable(),
  folioEnd: z.number().nullable(),
  yearEarliest: z.number().nullable(),
  yearLatest: z.number().nullable(),
  settlement: z.string().nullable(),
  locationTanap: z.string().nullable(),
  geographicalCoverage: z.string().nullable(),
  documentType: z.string().nullable(),
  volumeCandidates: z.array(z.string()).nullable()
    .describe(VOLUME_CANDIDATES_DESCRIPTION),
});

// Links to the published RGP (Rijks Geschiedkundige Publicatiën) edition of a
// Generale Missive. Null on the GM object when the missive was not published in
// RGP (~41% are not). Built by buildPublishedEdition() from rgp_volume/rgp_page.
const publishedEditionSchema = z.object({
  retroboekenUrl: z.string().nullable()
    .describe('Retroboeken interactive viewer (page-scan pane) at the missive’s start page; null if rgp_page is missing. Page-precise via a per-volume mapping from printed page to the site’s scan index.'),
  githubPageUrl: z.string().nullable()
    .describe('Raw GitHub plain text of the missive’s first page only (keyed directly by rgp_page, no offset) — NOT the whole letter; longer letters continue onto following pages, so use githubVolumeUrl for the complete text. Null if rgp_page is missing, or if the start page is a leaf the GitHub edition omits.'),
  githubVolumeUrl: z.string()
    .describe('Raw GitHub full-volume plain-text transcription (entire RGP volume). Plain text only — link-only, never fetched/cached (CC BY-NC-SA 4.0).'),
});

// GM document result type
const gmDocumentSchema = z.object({
  type: z.literal('gm'),
  id: z.number(),
  idCsv: z.number().nullable(),
  idTanap: z.number().nullable(),
  description: z.string(),
  inventoryNumber: z.string(),
  chamber: z.string().nullable(),
  folioStart: z.number().nullable(),
  folioEnd: z.number().nullable(),
  scanStart: z.number().nullable(),
  scanEnd: z.number().nullable(),
  yearEarliest: z.number().nullable(),
  yearLatest: z.number().nullable(),
  dateDisplay: z.string().nullable(),
  dateNumeric: z.string().nullable(),
  scanUrlFirst: z.string().nullable(),
  scanUrlLast: z.string().nullable(),
  htrAvailable: z.boolean(),
  rgpVolume: z.string().nullable(),
  rgpPage: z.string().nullable(),
  volumeCandidates: z.array(z.string()).nullable().describe(VOLUME_CANDIDATES_DESCRIPTION),
  publishedEdition: publishedEditionSchema.nullable()
    .describe('Links to the published RGP edition — the scholarly Generale Missiven series (Rijks Geschiedkundige Publicatiën), a selective, edited text distinct from the HTR transcription (Retroboeken scans + GitHub plain text). Null if this missive was not published in the RGP edition in this form (~41% are not).'),
});

// Output schema
export const findArchivalDocumentsOutputSchema = z.object({
  total: z.object({
    value: z.number(),
    relation: z.enum(['eq', 'gte']),
  }),
  results: z.array(z.discriminatedUnion('type', [obpDocumentSchema, gmDocumentSchema])),
  aggregations: z.object({
    settlements: z.array(z.object({
      settlement: z.string(),
      count: z.number(),
    })).optional().describe('Top 20 settlements by record count (not exhaustive).'),
    decades: z.array(z.object({
      decade: z.number(),
      count: z.number(),
    })).optional().describe('OBP records per decade (decade = start year, e.g. 1700 = 1700–1709), keyed on year_earliest so a wide-range record counts once, in its earliest decade; ascending. With yearFrom/yearTo, records overlapping the window may sit in an earlier decade.'),
    inventories: z.array(z.object({
      inventoryNumber: z.string(),
      count: z.number(),
    })).optional().describe('Top 20 inventories by record count (not exhaustive).'),
    chambers: z.array(z.object({
      chamber: z.string(),
      count: z.number(),
    })).optional(),
  }).optional(),
  pagination: z.object({
    from: z.number(),
    size: z.number(),
    hasMore: z.boolean().describe('True when more results exist beyond this page, or when this response was size-capped and trailing results were dropped to fit the budget — in either case page with a higher `from` (the note states how many were kept) to reach the rest.'),
  }),
  databaseInfo: z.object({
    obpTotal: z.number(),
    gmTotal: z.number(),
    available: z.boolean(),
  }),
  note: z.string().optional().describe('Caveats about how this result was computed — e.g. a source skipped because a filter does not apply to it, or a size-cap that dropped trailing results to fit the response budget (it then states how many of how many were kept and how to recover the rest). May also open with a one-off "first use: downloaded ..." notice for the one-time index download — possibly triggered by an earlier call, such as opening the page viewer; that concerns setup, not the results, and will not recur.'),
});

export type FindArchivalDocumentsInput = z.infer<typeof findArchivalDocumentsInputSchema>;
export type FindArchivalDocumentsOutput = z.infer<typeof findArchivalDocumentsOutputSchema>;

type ObpDbRow = {
  id: number;
  id_csv: number | null;
  id_tanap: number | null;
  description: string;
  inventory_number: string;
  section: string | null;
  folio_start: number | null;
  folio_end: number | null;
  year_earliest: number | null;
  year_latest: number | null;
  settlement: string | null;
  location_tanap: string | null;
  geographical_coverage: string | null;
  document_type: string | null;
  volume_candidates: string | null;
}

type GmDbRow = {
  id: number;
  id_csv: number | null;
  id_tanap: number | null;
  description: string;
  inventory_number: string;
  chamber: string | null;
  folio_start: number | null;
  folio_end: number | null;
  scan_start: number | null;
  scan_end: number | null;
  year_earliest: number | null;
  year_latest: number | null;
  date_display: string | null;
  date_numeric: string | null;
  scan_url_first: string | null;
  scan_url_last: string | null;
  htr_available: number;
  rgp_volume: string | null;
  rgp_page: string | null;
  volume_candidates: string | null;
}

type WhereClause = {
  where: string;
  params: Record<string, string | number>;
};

/**
 * Build common WHERE conditions shared between OBP and GM queries:
 * FTS query, inventory number filter, and year range filter.
 */
function buildCommonConditions(
  input: FindArchivalDocumentsInput,
  ftsTable: string,
): { conditions: string[]; params: Record<string, string | number> } {
  const conditions: string[] = [];
  const params: Record<string, string | number> = {};

  if (input.query) {
    conditions.push(`id IN (SELECT rowid FROM ${ftsTable} WHERE ${ftsTable} MATCH @query)`);
    params.query = input.query;
  }

  if (input.inventoryNumber) {
    const invNumbers = Array.isArray(input.inventoryNumber) ? input.inventoryNumber : [input.inventoryNumber];
    const placeholders = invNumbers.map((_, i) => `@inv${i}`).join(', ');
    // A row whose volume is unknown matches each of its candidate volumes.
    const candidateMatches = invNumbers
      .map((_, i) => ` OR instr('|' || volume_candidates || '|', '|' || @inv${i} || '|') > 0`).join('');
    conditions.push(`(inventory_number IN (${placeholders})${candidateMatches})`);
    for (let i = 0; i < invNumbers.length; i++) {
      params[`inv${i}`] = invNumbers[i];
    }
  }

  addYearOverlap(conditions, params, input.yearFrom, input.yearTo, { nullTolerant: true });

  return { conditions, params };
}

/**
 * Records overlapping [yearFrom, yearTo], either bound optional. Null-tolerant
 * for the finding-aid listing (an undated record should still be findable);
 * strict for the search tool's year filter, where an undated row would put its
 * inventory into every window.
 */
function addYearOverlap(
  conditions: string[],
  params: Record<string, string | number>,
  yearFrom: number | undefined,
  yearTo: number | undefined,
  { nullTolerant }: { nullTolerant: boolean },
): void {
  const orNull = (col: string) => (nullTolerant ? ` OR ${col} IS NULL` : '');
  if (yearFrom !== undefined) {
    conditions.push(`(year_latest >= @yearFrom${orNull('year_latest')})`);
    params.yearFrom = yearFrom;
  }
  if (yearTo !== undefined) {
    conditions.push(`(year_earliest <= @yearTo${orNull('year_earliest')})`);
    params.yearTo = yearTo;
  }
}

/** Reject a reversed year window instead of silently matching nothing. */
export function assertYearWindow(yearFrom: number | undefined, yearTo: number | undefined): void {
  if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
    throw new ToolError(
      `yearFrom (${yearFrom}) is greater than yearTo (${yearTo})`,
      'Swap the bounds, or give only one of them.',
    );
  }
}

/**
 * Format conditions into a WHERE clause string.
 */
function toWhereClause(conditions: string[], params: Record<string, string | number>): WhereClause {
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { where, params };
}

/**
 * Build WHERE clause for OBP queries.
 */
function buildObpWhereClause(input: FindArchivalDocumentsInput): WhereClause {
  const { conditions, params } = buildCommonConditions(input, 'obp_fts');

  if (input.settlement) {
    conditions.push('settlement = @settlement');
    params.settlement = input.settlement;
  }

  if (input.inventoryNumber) {
    if (input.folioFrom !== undefined) {
      conditions.push('(folio_end >= @folioFrom OR folio_end IS NULL)');
      params.folioFrom = input.folioFrom;
    }
    if (input.folioTo !== undefined) {
      conditions.push('(folio_start <= @folioTo OR folio_start IS NULL)');
      params.folioTo = input.folioTo;
    }
  }

  return toWhereClause(conditions, params);
}

/**
 * Build WHERE clause for GM queries.
 */
function buildGmWhereClause(input: FindArchivalDocumentsInput): WhereClause {
  const { conditions, params } = buildCommonConditions(input, 'gm_fts');

  if (input.chamber) {
    conditions.push('chamber = @chamber');
    params.chamber = input.chamber;
  }

  if (input.htrAvailable !== undefined) {
    conditions.push('htr_available = @htrAvailable');
    params.htrAvailable = input.htrAvailable ? 1 : 0;
  }

  return toWhereClause(conditions, params);
}

/**
 * Map an OBP database row to the output format.
 */
function mapObpRow(row: ObpDbRow) {
  return {
    type: 'obp' as const,
    id: row.id,
    idCsv: row.id_csv,
    idTanap: row.id_tanap,
    description: row.description,
    inventoryNumber: row.inventory_number,
    section: row.section,
    folioStart: row.folio_start,
    folioEnd: row.folio_end,
    yearEarliest: row.year_earliest,
    yearLatest: row.year_latest,
    settlement: row.settlement,
    locationTanap: row.location_tanap,
    geographicalCoverage: row.geographical_coverage,
    documentType: row.document_type,
    volumeCandidates: row.volume_candidates?.split('|') ?? null,
  };
}

const RETROBOEKEN_BASE = 'https://resources.huygens.knaw.nl/retroboeken/generalemissiven/';
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com/globalise-huygens/globalise-generale-missiven-rgp/main';

/**
 * Retroboeken page ranges per RGP volume: from printed page `from` on, the link is
 * `source=<source>&page=<printed + offset>`. Ground truth is the site's
 * `pages.json?source=…`, not a single front-matter offset: vol. 7 has two inserted
 * leaves after p. 350, and vol. 14 is split into sources 14_1 and 14_2 (there is
 * no source 14). The 537/538 labels at the end of 14_1 are a blank page and the
 * colophon; the text of p. 537 is in 14_2. Ranges are in ascending `from` order.
 * GitHub per-page files need no offset: they are keyed directly by rgp_page.
 */
const RETROBOEKEN_RANGES: Record<string, { from: number; source: string; offset: number }[]> = {
  '1': [{ from: 1, source: '1', offset: 23 }],
  '2': [{ from: 1, source: '2', offset: 13 }],
  '3': [{ from: 1, source: '3', offset: 13 }],
  '4': [{ from: 1, source: '4', offset: 15 }],
  '5': [{ from: 1, source: '5', offset: 15 }],
  '6': [{ from: 1, source: '6', offset: 15 }],
  '7': [{ from: 1, source: '7', offset: 11 }, { from: 351, source: '7', offset: 13 }],
  '8': [{ from: 1, source: '8', offset: 11 }],
  '9': [{ from: 1, source: '9', offset: 13 }],
  '10': [{ from: 1, source: '10', offset: 11 }],
  '11': [{ from: 1, source: '11', offset: 11 }],
  '12': [{ from: 1, source: '12', offset: 11 }],
  '13': [{ from: 1, source: '13', offset: 11 }],
  '14': [{ from: 1, source: '14_1', offset: 13 }, { from: 537, source: '14_2', offset: -527 }],
};

/**
 * Unnumbered leaves that start a letter, keyed `<volume>:<rgp_page>`. Leaf 7:350-1
 * ("XVIIa (Geheim)") is missing from the GitHub edition, so it has no page file.
 */
const RGP_LEAVES: Record<string, { source: string; page: number }> = {
  '7:350-1': { source: '7', page: 362 },
};

/**
 * Build published-edition links for a Generale Missive from its raw RGP fields.
 *
 * Returns null when the missive has no RGP volume (~392 of 950 are unpublished).
 * The full-volume GitHub link needs only the volume, so it is always present
 * when the object exists — including the one row (inv 3066) that has a volume
 * but a null page. The page-precise Retroboeken and per-page GitHub links require
 * a parseable first page: rgp_page may hold a multi-page list ("172;173",
 * "28; 29; 33"), whose leading integer is the first page.
 */
function buildPublishedEdition(
  rgpVolume: string | null,
  rgpPage: string | null,
): z.infer<typeof publishedEditionSchema> | null {
  if (!rgpVolume) return null;

  const githubVolumeUrl = `${GITHUB_RAW_BASE}/full_volumes/GM_${rgpVolume}.txt`;

  const retroboekenUrlFor = (source: string, page: number) =>
    `${RETROBOEKEN_BASE}#source=${source}&page=${page}&view=imagePane`;

  const leaf = rgpPage != null ? RGP_LEAVES[`${rgpVolume}:${rgpPage.trim()}`] : undefined;
  if (leaf) {
    return { retroboekenUrl: retroboekenUrlFor(leaf.source, leaf.page), githubPageUrl: null, githubVolumeUrl };
  }

  const firstPage = rgpPage != null ? parseInt(rgpPage, 10) : NaN;
  if (Number.isNaN(firstPage)) return { retroboekenUrl: null, githubPageUrl: null, githubVolumeUrl };

  const range = [...(RETROBOEKEN_RANGES[rgpVolume] ?? [])].reverse().find((r) => firstPage >= r.from);
  return {
    retroboekenUrl: range ? retroboekenUrlFor(range.source, firstPage + range.offset) : null,
    githubPageUrl: `${GITHUB_RAW_BASE}/txt/GM${rgpVolume}/${rgpVolume}_${firstPage}.txt`,
    githubVolumeUrl,
  };
}

/**
 * Normalize a GM scan URL's trailing scan number to the canonical 4-digit form.
 *
 * The source CSV carries the URLs verbatim, and a batch of rows has unpadded
 * (or blank) scan tails — the Nationaal Archief viewer answers those with
 * HTTP 200 but silently opens scan 1 instead of the requested scan. The URL
 * cannot be rebuilt from inventory_number + scan number: some rows point to
 * lettered part-inventories (1179B, 1457A) that only the URL records. So keep
 * the stored URL and fix only the tail, using the scan-number column when the
 * tail is blank.
 */
function normalizeScanUrl(url: string | null, scan: number | null): string | null {
  if (!url) return url;
  const match = url.match(/^(.*_)(\d*)$/);
  if (!match) return url;
  const digits = match[2] !== '' ? match[2] : scan != null ? String(scan) : '';
  if (digits === '') return url;
  return match[1] + digits.padStart(4, '0');
}

/**
 * Map a GM database row to the output format.
 */
function mapGmRow(row: GmDbRow) {
  return {
    type: 'gm' as const,
    id: row.id,
    idCsv: row.id_csv,
    idTanap: row.id_tanap,
    description: row.description,
    inventoryNumber: row.inventory_number,
    chamber: row.chamber,
    folioStart: row.folio_start,
    folioEnd: row.folio_end,
    scanStart: row.scan_start,
    scanEnd: row.scan_end,
    yearEarliest: row.year_earliest,
    yearLatest: row.year_latest,
    dateDisplay: row.date_display,
    dateNumeric: row.date_numeric,
    scanUrlFirst: normalizeScanUrl(row.scan_url_first, row.scan_start),
    scanUrlLast: normalizeScanUrl(row.scan_url_last, row.scan_end),
    htrAvailable: row.htr_available === 1,
    rgpVolume: row.rgp_volume,
    rgpPage: row.rgp_page,
    volumeCandidates: row.volume_candidates?.split('|') ?? null,
    publishedEdition: buildPublishedEdition(row.rgp_volume, row.rgp_page),
  };
}

/**
 * Append a NOT NULL condition to an existing WHERE clause.
 */
function appendNotNull(where: string, column: string): string {
  return where
    ? `${where} AND ${column} IS NOT NULL`
    : `WHERE ${column} IS NOT NULL`;
}

type Aggregations = NonNullable<FindArchivalDocumentsOutput['aggregations']>;

/**
 * Per-connection state whose SQL or results are constant: the FTS probe
 * statement, the table totals, and (lazily) the unfiltered aggregations.
 * The database is read-only and rebuilt only at deploy, so these cannot change
 * for the life of a connection (R14) — without this, every call ran two
 * full-table COUNT(*)s, and unfiltered calls re-ran GROUP BYs over 227K rows
 * (node:sqlite is synchronous, so each blocks the event loop).
 *
 * createConnectionState (database.ts) owns the handle-keying and the statement
 * cache: `state.prepare(sql)` is shared with the per-call COUNT/SELECT/GROUP BY
 * below, so each distinct SQL shape is compiled once per connection rather than
 * re-prepared on every call (CODE-REVIEW findings 6, 15).
 */
const getDbState = createConnectionState((state) => ({
  // Syntax errors are query-side, so probing one FTS table covers both
  ftsProbe: state.prepare('SELECT rowid FROM obp_fts WHERE obp_fts MATCH @query LIMIT 1'),
  obpTotal: (state.prepare('SELECT COUNT(*) as count FROM obp_documents').get() as { count: number }).count,
  gmTotal: (state.prepare('SELECT COUNT(*) as count FROM generale_missiven').get() as { count: number }).count,
  obpUnfilteredAggregations: undefined as Pick<Aggregations, 'settlements' | 'inventories' | 'decades'> | undefined,
  gmUnfilteredAggregations: undefined as Pick<Aggregations, 'chambers'> | undefined,
  // Year window → inventory list, keyed "from:to"; paging a year-scoped search re-asks the same window.
  yearScopes: new Map<string, string[]>(),
}));

/** OBP aggregations (top settlements and inventories, records per decade of `year_earliest`) for the given WHERE clause. */
function computeObpAggregations(state: ConnectionState, { where, params }: WhereClause): Pick<Aggregations, 'settlements' | 'inventories' | 'decades'> {
  const aggs: Pick<Aggregations, 'settlements' | 'inventories' | 'decades'> = {};

  const settlementRows = state.prepare(
    `SELECT settlement, COUNT(*) as count FROM obp_documents ${appendNotNull(where, 'settlement')} GROUP BY settlement ORDER BY count DESC LIMIT 20`
  ).all(params) as { settlement: string; count: number }[];
  if (settlementRows.length > 0) {
    aggs.settlements = settlementRows;
  }

  const invRows = state.prepare(
    `SELECT inventory_number, COUNT(*) as count FROM obp_documents ${where} GROUP BY inventory_number ORDER BY count DESC LIMIT 20`
  ).all(params) as { inventory_number: string; count: number }[];
  if (invRows.length > 0) {
    aggs.inventories = invRows.map(r => ({ inventoryNumber: r.inventory_number, count: r.count }));
  }

  const decadeRows = state.prepare(
    `SELECT (year_earliest / 10) * 10 AS decade, COUNT(*) AS count FROM obp_documents ${appendNotNull(where, 'year_earliest')} GROUP BY decade ORDER BY decade`
  ).all(params) as { decade: number; count: number }[];
  if (decadeRows.length > 0) {
    aggs.decades = decadeRows;
  }

  return aggs;
}

/** GM aggregations (chamber counts) for the given WHERE clause. */
function computeGmAggregations(state: ConnectionState, { where, params }: WhereClause): Pick<Aggregations, 'chambers'> {
  const aggs: Pick<Aggregations, 'chambers'> = {};

  const chamberRows = state.prepare(
    `SELECT chamber, COUNT(*) as count FROM generale_missiven ${appendNotNull(where, 'chamber')} GROUP BY chamber ORDER BY count DESC`
  ).all(params) as { chamber: string; count: number }[];
  if (chamberRows.length > 0) {
    aggs.chambers = chamberRows;
  }

  return aggs;
}


/**
 * First-run provisioning (.mcpb): download or refresh the index if a source URL
 * is configured. A no-op without one (dev, HTTP deployment). The one gate every
 * index use passes through: callers must open the DB right after it.
 */
async function provisionIndex(): Promise<void> {
  try {
    await ensureDatabaseFile();
  } catch (error) {
    // A local filesystem failure (cache dir/write/rename) needs different
    // advice than a download failure — pointing someone with an unwritable
    // data directory at the URL setting sends them down the wrong road.
    const errno = (error as NodeJS.ErrnoException).code;
    const isFsError = typeof errno === 'string' &&
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EEXIST', 'EINVAL'].includes(errno);
    const message = error instanceof Error ? error.message : String(error);
    if (isFsError) {
      throw new ToolError(
        `Could not prepare the local index cache: ${message}`,
        `This is a local filesystem problem (${errno}), not a download failure — check that the "Data directory" extension setting points to a writable folder (it is created automatically if missing). The other GLOBALISE tools work without this local index.`,
      );
    }
    throw new ToolError(
      `Could not download the archival index: ${message}`,
      'Check the index download URL in the extension settings — it must serve archival-index.sqlite (or .sqlite.gz) over HTTP. The other GLOBALISE tools work without this local index.',
    );
  }
}

/** Coverage caveat every year-scoped search response and description must carry. */
export const INDEX_COVERAGE_CAVEAT =
  'the index dates ~4,981 of the corpus\'s ~6,890 inventories (the 9000-11024 Zeeland-copy series is largely unindexed), so pages in unindexed inventories are excluded';

/**
 * Inventory numbers whose finding-aid records overlap [yearFrom, yearTo] (either
 * bound optional), for the year filter of search_transcriptions. Strict on
 * dates (see addYearOverlap), numerically ordered, memoized per connection.
 */
export async function resolveInventoriesByYear(yearFrom?: number, yearTo?: number): Promise<string[]> {
  await provisionIndex();
  if (!isDatabaseAvailable()) {
    throw new ToolError(
      'The yearFrom/yearTo filter needs the local archival index, which is not available',
      'Scope by inventoryNumber or inventoryRange instead, or make the index available (see the extension settings / ARCHIVAL_DB_URL).',
    );
  }
  const state = getDbState(getDatabase());
  const key = `${yearFrom ?? ''}:${yearTo ?? ''}`;
  const cached = state.yearScopes.get(key);
  if (cached) return cached;

  const conditions: string[] = ["inventory_number != ''"];
  const params: Record<string, string | number> = {};
  addYearOverlap(conditions, params, yearFrom, yearTo, { nullTolerant: false });
  const { where } = toWhereClause(conditions, params);
  const rows = state.prepare(
    `SELECT DISTINCT inventory_number, volume_candidates FROM obp_documents ${where}
     UNION SELECT inventory_number, volume_candidates FROM generale_missiven ${where}`,
  ).all(params) as { inventory_number: string; volume_candidates: string | null }[];
  // A bare base number of lettered volumes has no scans; search its volumes.
  const inventories = new Set(rows.flatMap((r) => r.volume_candidates?.split('|') ?? [r.inventory_number]));
  const result = [...inventories].sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
  state.yearScopes.set(key, result);
  return result;
}

/**
 * Query the archival index database.
 *
 * `claimProvisionNotice` is false for internal callers whose own result has no
 * `note` to carry it (the document viewer): the pending notice then stays put
 * for the next call that can actually surface it.
 */
export async function findArchivalDocuments(
  rawInput: FindArchivalDocumentsInput,
  { claimProvisionNotice = true }: { claimProvisionNotice?: boolean } = {},
): Promise<FindArchivalDocumentsOutput> {
  // Treat empty/whitespace-only settlement & chamber as absent. The
  // source-routing checks test `!== undefined` while the WHERE builders test
  // falsiness, so a literal '' diverged: `{settlement:''}` skipped GM and
  // returned every OBP doc as if filtered, and `{source:'gm', settlement:''}`
  // errored despite no effective filter (CODE-REVIEW finding 11). Normalizing
  // once here makes both views agree. inventoryNumber gets the same treatment —
  // an empty array is truthy and would otherwise build `IN ()`.
  const input: FindArchivalDocumentsInput = {
    ...rawInput,
    settlement: rawInput.settlement?.trim() || undefined,
    chamber: rawInput.chamber?.trim() || undefined,
    inventoryNumber: normalizeInventoryList(rawInput.inventoryNumber),
  };

  assertYearWindow(input.yearFrom, input.yearTo);
  await provisionIndex();

  // Check database availability
  if (!isDatabaseAvailable()) {
    return {
      total: { value: 0, relation: 'eq' },
      results: [],
      pagination: { from: input.from, size: input.size, hasMore: false },
      databaseInfo: { obpTotal: 0, gmTotal: 0, available: false },
    };
  }

  // Source-specific filters: combining filters that exclude every source
  // would silently return total: 0 and mislead the model into concluding
  // no documents exist (R7) — reject the combination instead.
  // folio is an OBP-only filter (like settlement): GM has folio columns but is
  // a different population, and folio is documented "OBP only", so it routes
  // exactly like settlement (CODE-REVIEW finding 2).
  const hasFolioFilter = input.folioFrom !== undefined || input.folioTo !== undefined;
  const hasObpOnlyFilters = input.settlement !== undefined || hasFolioFilter;
  const hasGmOnlyFilters = input.chamber !== undefined || input.htrAvailable !== undefined;

  if (hasObpOnlyFilters && hasGmOnlyFilters) {
    throw new ToolError(
      'Incompatible filters: OBP-only filters (settlement, folio range) cannot combine with GM-only filters (chamber, htrAvailable)',
      'Run two queries: source "obp" with the OBP-only filters, and source "gm" with chamber/htrAvailable.',
    );
  }
  if (input.source === 'obp' && hasGmOnlyFilters) {
    throw new ToolError(
      'chamber and htrAvailable filters apply only to GM (Generale Missiven), not to source "obp"',
      'Use source "gm" or "all" with these filters.',
    );
  }
  if (input.source === 'gm' && hasObpOnlyFilters) {
    throw new ToolError(
      'The settlement and folio filters apply only to OBP (Digitized Indexes), not to source "gm"',
      'Use source "obp" or "all" with these filters.',
    );
  }

  // Folio numbers are positions within a single inventory, so a folio range is
  // only meaningful with an inventoryNumber. These params were previously
  // dropped silently when no inventory was given, returning unfiltered results
  // presented as filtered (CODE-REVIEW finding 2).
  if (hasFolioFilter && !input.inventoryNumber) {
    throw new ToolError(
      'folioFrom/folioTo require an inventoryNumber',
      'Folio numbers are positions within one inventory; add an inventoryNumber (e.g. "1543") to use a folio range.',
    );
  }

  const db = getDatabase();
  const dbState = getDbState(db);
  const notes: string[] = [];

  // Leads the note: it explains the whole call's latency, not this query's
  // results.
  const provisioned = claimProvisionNotice ? takeProvisionReport() : null;
  if (provisioned) {
    const secs = (provisioned.elapsedMs / 1000).toFixed(1);
    notes.push(`first use: downloaded the ${formatMb(provisioned.downloadedBytes)} MB finding-aid index in ${secs}s — later searches run locally`);
  }

  // Reject or phrase-escape FTS5 queries that SQLite cannot parse. One probe
  // table covers both — FTS5 syntax errors are query-side, not table-side.
  let effectiveInput = input;
  if (input.query) {
    const sanitized = sanitizeFtsQuery(dbState.ftsProbe, input.query);
    if (sanitized.note) {
      effectiveInput = { ...input, query: sanitized.query };
      notes.push(sanitized.note);
    }
  }

  // Which sources does this query cover? On source "all", a one-sided filter
  // skips the other source with a note (R7). Decided once here — the result
  // queries and the aggregations below share these clauses, so the two
  // phases cannot drift apart.
  const skipObp = input.source === 'all' && hasGmOnlyFilters;
  const skipGm = input.source === 'all' && hasObpOnlyFilters;
  if (skipObp) notes.push('chamber/htrAvailable filters apply only to GM, so the OBP source was skipped');
  if (skipGm) {
    const obpOnly = [
      input.settlement !== undefined ? 'settlement' : null,
      hasFolioFilter ? 'folio' : null,
    ].filter(Boolean).join('/');
    notes.push(`the ${obpOnly} filter applies only to OBP, so the GM (Generale Missiven) source was skipped`);
  }

  const obpClause = (input.source === 'obp' || input.source === 'all') && !skipObp
    ? buildObpWhereClause(effectiveInput)
    : undefined;
  const gmClause = (input.source === 'gm' || input.source === 'all') && !skipGm
    ? buildGmWhereClause(effectiveInput)
    : undefined;

  const results: FindArchivalDocumentsOutput['results'] = [];
  let totalCount = 0;

  if (obpClause) {
    const { where, params } = obpClause;

    // Count total (an unfiltered count is the cached table total)
    const obpCount = where === ''
      ? dbState.obpTotal
      : (dbState.prepare(`SELECT COUNT(*) as count FROM obp_documents ${where}`).get(params) as { count: number }).count;
    totalCount += obpCount;

    // OBP results come first in combined pagination, so the offset is input.from
    const offset = input.from;
    const limit = input.size;

    if (offset < obpCount) {
      const selectSql = `SELECT * FROM obp_documents ${where} ORDER BY year_earliest, inventory_number, folio_start LIMIT @limit OFFSET @offset`;
      const rows = dbState.prepare(selectSql).all({ ...params, limit, offset }) as ObpDbRow[];

      results.push(...rows.map(mapObpRow));
    }
  }

  if (gmClause) {
    const { where, params } = gmClause;

    // Count total (an unfiltered count is the cached table total)
    const gmCount = where === ''
      ? dbState.gmTotal
      : (dbState.prepare(`SELECT COUNT(*) as count FROM generale_missiven ${where}`).get(params) as { count: number }).count;

    // In combined pagination GM results come after OBP, so the offset shifts
    // down by the OBP count accumulated above
    const gmOffset = input.source === 'all'
      ? Math.max(0, input.from - totalCount)
      : input.from;

    totalCount += gmCount;

    // Get results with pagination
    const limit = input.size - results.length;
    if (gmOffset < gmCount && limit > 0) {
      const selectSql = `SELECT * FROM generale_missiven ${where} ORDER BY date_numeric, inventory_number LIMIT @limit OFFSET @offset`;
      const rows = dbState.prepare(selectSql).all({ ...params, limit, offset: gmOffset }) as GmDbRow[];

      results.push(...rows.map(mapGmRow));
    }
  }

  let aggregations: FindArchivalDocumentsOutput['aggregations'];
  if (input.includeAggregations) {
    aggregations = {};

    // Unfiltered GROUP BYs scan all ~227K rows — cache them (R14)
    if (obpClause) {
      const obpAggs = obpClause.where === ''
        ? (dbState.obpUnfilteredAggregations ??= computeObpAggregations(dbState, obpClause))
        : computeObpAggregations(dbState, obpClause);
      Object.assign(aggregations, obpAggs);
    }

    if (gmClause) {
      const gmAggs = gmClause.where === ''
        ? (dbState.gmUnfilteredAggregations ??= computeGmAggregations(dbState, gmClause))
        : computeGmAggregations(dbState, gmClause);
      Object.assign(aggregations, gmAggs);
    }
  }

  return {
    total: { value: totalCount, relation: 'eq' },
    results,
    aggregations,
    pagination: {
      from: input.from,
      size: input.size,
      hasMore: totalCount > input.from + results.length,
    },
    databaseInfo: {
      obpTotal: dbState.obpTotal,
      gmTotal: dbState.gmTotal,
      available: true,
    },
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  };
}
