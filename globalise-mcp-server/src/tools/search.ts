/**
 * Search tools for GLOBALISE API
 *
 * One consolidated search tool (R6): free-text query plus composable
 * inventory and language filters, with matchAll for bilingual documents.
 */

import { z } from 'zod';
import { apiPost, buildUrl, API_CONFIG, validateSearchFields } from '../utils/api-client.js';
import { SearchResponse } from '../utils/types.js';
import { languageSchema, zipLanguages } from '../utils/languages.js';
import { expandInventoryRanges, normalizeInventoryList, resolveInventoryScope } from '../utils/inventory-scope.js';
import { assertYearWindow, resolveInventoriesByYear, INDEX_COVERAGE_CAVEAT } from './archival-index.js';
import { joinNotes } from '../utils/notes.js';
import { queryText, textList, year, stringOrList } from '../utils/input-limits.js';

/**
 * ISO 639-3 code to human-readable label mapping for languages in the GLOBALISE corpus.
 * Used for aggregation display and for normalizing user-supplied language names.
 */
const ISO_TO_LABEL: Record<string, string> = {
  nld: 'Dutch',
  eng: 'English',
  fra: 'French',
  deu: 'German',
  spa: 'Spanish',
  por: 'Portuguese',
  ita: 'Italian',
  lat: 'Latin',
  fas: 'Persian',
  ben: 'Bengali',
  tam: 'Tamil',
  sin: 'Sinhala',
  msa: 'Malay',
  jav: 'Javanese',
  zho: 'Chinese',
  jpn: 'Japanese',
  guj: 'Gujarati',
  bug: 'Buginese',
  chu: 'Old Church Slavonic',
  grc: 'Ancient Greek',
  hbo: 'Ancient Hebrew',
  ara: 'Arabic',
  art: 'Cipher',
  unknown: 'Unknown',
};

/** Lowercased label → ISO code, derived from ISO_TO_LABEL. */
const LABEL_TO_ISO: Record<string, string> = Object.fromEntries(
  Object.entries(ISO_TO_LABEL).map(([code, label]) => [label.toLowerCase(), code]),
);

/**
 * Normalize a user-supplied language (ISO 639-3 code or English label,
 * any case) to an ISO code. Unrecognized values pass through lowercased,
 * which simply matches nothing upstream. Replaces the old `length <= 3`
 * heuristic that misrouted mixed input like ["Dutch", "eng"] (R12).
 */
function normalizeLanguage(entry: string): string {
  const lower = entry.toLowerCase();
  if (ISO_TO_LABEL[lower]) return lower;
  return LABEL_TO_ISO[lower] || lower;
}

/** Cap on raw candidates scanned when post-filtering for matchAll. */
const MATCH_ALL_SCAN_CAP = 500;

/**
 * Internal full-featured search input. A plain interface, not a zod object:
 * it's never `.parse()`d (searchTranscriptions builds it explicitly and is the
 * only caller), so a zod object's `.default()`s would be silently inert — a
 * trap for future tuning (CODE-REVIEW finding 18). The previously-dead
 * `indexName` and `languageLabels` knobs (never set by the caller) were dropped;
 * the index is always API_CONFIG.DEFAULT_INDEX.
 */
interface SearchInput {
  query: string;
  from: number;
  size: number;
  fragmentSize: number;
  sortBy: string;
  sortOrder: 'asc' | 'desc';
  includeAggregations: boolean;
  /** Filter by language ISO codes. */
  languages?: string[];
  /** Advanced term filters, field name → values. */
  filters?: Record<string, string[]>;
}

// Consolidated public tool schema (R6): one search tool with composable filters
export const searchTranscriptionsInputSchema = z.object({
  query: queryText('query')
    .min(1, 'Search query cannot be empty')
    .optional()
    .default('*')
    .describe('Search query (Elasticsearch). A space means OR — matches pages with ANY term; write uppercase AND for all-terms (peper AND koffie). Also NOT, wildcards (* ?, including leading *schip), fuzzy ~N (the key tool for HTR/OCR spelling noise — coffij~1 over koffie), exact phrases in quotes, proximity ("phrase"~N). NB: opposite default from globalise_find_archival_documents (FTS5, where space = AND). Defaults to "*" (match everything) — combine with filters and size=1 to get aggregation statistics cheaply.'),
  inventoryNumber: stringOrList('inventoryNumber', '9966')
    .optional()
    .describe('Restrict to inventory number(s). Single: "9966" or multiple: ["9966", "4293"]. Unions with inventoryRange.'),
  inventoryRange: stringOrList('inventoryRange', '1053-4454')
    .optional()
    .describe('Restrict to an inclusive span of inventory numbers, "A-B" (one or several). Expanded server-side, so a whole series is one filter: "1053-4454" = Overgekomen Brieven en Papieren (chronological, 1607-1794), "7527-11024" = Zeeland chamber copies. Lettered part-inventories (9014A) are not matched by a range — list them in inventoryNumber.'),
  yearFrom: year('yearFrom')
    .optional()
    .describe(`Earliest year (inclusive) — resolved via the local archival index to the inventories whose finding-aid dates overlap the window, then applied as an inventory filter (intersecting any inventoryNumber/inventoryRange). Approximate: most inventories span 1-3 years, and ${INDEX_COVERAGE_CAVEAT} — the note reports the resolved count.`),
  yearTo: year('yearTo')
    .optional()
    .describe('Latest year (inclusive); see yearFrom. Either bound may be given alone.'),
  languages: textList('languages')
    .optional()
    .describe('Filter by language(s), as ISO 639-3 codes ("nld", "fas") or English names ("Dutch", "Persian"); mixing is fine. Default: documents matching ANY listed language.'),
  matchAll: z.boolean()
    .optional()
    .default(false)
    .describe('With 2+ languages: require pages to contain ALL of them (bilingual/multilingual). Post-filters the first 500 raw hits (one candidate window, independent of from/size); total is a lower bound unless the note says all candidates were scanned.'),
  from: z.number()
    .min(0, 'Pagination offset must be 0 or greater')
    .optional()
    .default(0)
    .describe('Pagination offset (default: 0)'),
  size: z.number()
    .min(1, 'Results per page must be at least 1')
    .max(500, 'Results per page cannot exceed 500')
    .optional()
    .default(10)
    .describe('Results per page (1-500, default: 10). Large result sets consume more context.'),
  sortBy: z.enum(['_score', 'document', 'invNr'])
    .optional()
    .default('_score')
    .describe('Sort by: "_score" (relevance), "document" (doc ID), "invNr" (inventory). Default: "_score"'),
  sortOrder: z.enum(['asc', 'desc'])
    .optional()
    .default('desc')
    .describe('Sort order: "asc" or "desc" (default: "desc")'),
  fragmentSize: z.number()
    .int()
    .min(20, 'fragmentSize must be at least 20')
    .max(500, 'fragmentSize cannot exceed 500')
    .optional()
    .default(200)
    .describe('Max length (characters) of each highlighted snippet in highlightedFragments. Lower = smaller responses; higher = more context per hit. 20-500, default 200 (the upstream API default is 100).'),
});

export const searchOutputSchema = z.object({
  total: z.object({
    value: z.number(),
    relation: z.enum(['eq', 'gte']),
  }),
  results: z.array(z.object({
    id: z.string(),
    document: z.string(),
    inventoryNumber: z.string(),
    highlightedFragments: z.array(z.string()),
    tokenCount: z.number(),
    languages: z.array(languageSchema).describe('Languages detected on this page with ISO codes and labels'),
  })),
  aggregations: z.object({
    topInventoryNumbers: z.array(z.object({
      inventoryNumber: z.string(),
      count: z.number(),
    })).optional(),
    topDocuments: z.array(z.object({
      document: z.string(),
      count: z.number(),
    })).optional(),
    languages: z.array(languageSchema.extend({ count: z.number() })).optional(),
  }).optional().describe('Facet counts over the filtered result set. A facet for a field you are filtering ON is omitted (upstream computes self-facets without their own filter, i.e. as unfiltered corpus counts) — the note field says so when it happens.'),
  pagination: z.object({
    from: z.number(),
    size: z.number(),
    hasMore: z.boolean().describe('True when more results exist beyond this page, or when this response was size-capped and trailing results were dropped to fit the budget — in either case page with a higher `from` (the note states how many were kept) to reach the rest.'),
  }),
  note: z.string().optional().describe('Caveats about how this result was computed — e.g. how an inventoryRange/year filter was resolved (and its coverage limit), a matchAll scan cap, or a size-cap that shortened snippets and/or dropped trailing results to fit the response budget (it then states how many of how many were kept and how to recover the rest).'),
});

export type SearchOutput = z.infer<typeof searchOutputSchema>;
export type SearchTranscriptionsInput = z.infer<typeof searchTranscriptionsInputSchema>;

/**
 * Core search against the upstream Broccoli API.
 */
async function search(input: SearchInput): Promise<SearchOutput> {
  const indexName = API_CONFIG.DEFAULT_INDEX;

  // Upstream facets are multi-select: a field's own facet ignores that
  // field's filter and returns unfiltered corpus counts (verified live for
  // both invNr and langIso). Cross-field facets respect the filters. A
  // self-facet would read as filtered statistics when it is not — skip it
  // upstream and record the omission for the response note.
  const selfFacetOmitted = {
    invNr: Boolean(input.filters?.invNr),
    langIso: Boolean(input.languages?.length),
  };
  const aggs = input.includeAggregations ? {
    ...(selfFacetOmitted.invNr ? {} : { invNr: { order: 'countDesc', size: 10 } }),
    document: { order: 'countDesc', size: 10 },
    ...(selfFacetOmitted.langIso ? {} : {
      langIso: { order: 'countDesc', size: 10 },
      langLabel: { order: 'countDesc', size: 10 },
    }),
  } : {};

  // Build terms filters from language codes and custom filters
  const terms: Record<string, string[]> = {
    ...(input.languages?.length ? { langIso: input.languages } : {}),
    ...input.filters,
  };

  // Validate that all filter fields are indexed and searchable
  const filterFields = Object.keys(terms);
  if (filterFields.length > 0) {
    await validateSearchFields(filterFields, indexName);
  }

  const requestBody = { text: input.query, terms, aggs };

  const url = buildUrl(
    `${API_CONFIG.BROCCOLI_BASE_URL}/projects/globalise/search`,
    {
      indexName,
      fragmentSize: input.fragmentSize,
      from: input.from,
      size: input.size,
      sortBy: input.sortBy,
      sortOrder: input.sortOrder,
    }
  );

  const response = await apiPost<SearchResponse>(url, requestBody);

  const results = response.results.map(result => ({
    id: result._id,
    document: result.document,
    inventoryNumber: result.invNr,
    highlightedFragments: result._hits?.text || [],
    tokenCount: result.textTokenCount,
    languages: zipLanguages(result.langIso, result.langLabel),
  }));

  let aggregations: SearchOutput['aggregations'];
  if (input.includeAggregations && response.aggs) {
    aggregations = {
      // Sort by count: JS enumerates integer-like keys in numeric order, not JSON order.
      topInventoryNumbers: response.aggs.invNr
        ? Object.entries(response.aggs.invNr)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([invNr, count]) => ({ inventoryNumber: invNr, count }))
        : undefined,
      topDocuments: response.aggs.document
        ? Object.entries(response.aggs.document)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([doc, count]) => ({ document: doc, count }))
        : undefined,
      languages: response.aggs.langIso
        ? Object.entries(response.aggs.langIso).map(([code, count]) => ({
            code,
            label: ISO_TO_LABEL[code] || code,
            count,
          }))
        : undefined,
    };
  }

  let note: string | undefined;
  if (input.includeAggregations) {
    const omitted = [
      ...(selfFacetOmitted.invNr ? ['topInventoryNumbers (inventory filter active)'] : []),
      ...(selfFacetOmitted.langIso ? ['languages (languages filter active)'] : []),
    ];
    if (omitted.length) {
      note = `Aggregations omitted: ${omitted.join(', ')} — the upstream facet for a filtered field ignores its own filter and would show unfiltered corpus counts. The other aggregations respect the filters.`;
    }
  }

  return {
    total: response.total,
    results,
    aggregations,
    pagination: {
      from: input.from,
      size: input.size,
      hasMore: response.total.value > input.from + input.size,
    },
    ...(note ? { note } : {}),
  };
}

/**
 * Recompute aggregations over an in-memory result set. matchAll filters upstream
 * on a single language and then post-filters to the pages carrying ALL requested
 * languages, so the upstream aggregations describe that single-language candidate
 * pool — a different, usually far larger, population than the bilingual pages
 * actually returned. Recomputing here keeps total, results, and aggregations all
 * describing the same set (CODE-REVIEW finding 3).
 */
function aggregateResults(results: SearchOutput['results']): NonNullable<SearchOutput['aggregations']> {
  const invCounts = new Map<string, number>();
  const docCounts = new Map<string, number>();
  const langCounts = new Map<string, { label: string; count: number }>();

  for (const r of results) {
    invCounts.set(r.inventoryNumber, (invCounts.get(r.inventoryNumber) ?? 0) + 1);
    docCounts.set(r.document, (docCounts.get(r.document) ?? 0) + 1);
    for (const lang of r.languages) {
      const entry = langCounts.get(lang.code);
      if (entry) entry.count++;
      else langCounts.set(lang.code, { label: lang.label, count: 1 });
    }
  }

  return {
    topInventoryNumbers: [...invCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([inventoryNumber, count]) => ({ inventoryNumber, count })),
    topDocuments: [...docCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([document, count]) => ({ document, count })),
    languages: [...langCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([code, { label, count }]) => ({ code, label, count })),
  };
}

/**
 * Consolidated search tool (R6): replaces the former search_transcriptions /
 * search_by_inventory / search_by_language trio. Inventory and language
 * filters compose with the free-text query.
 *
 * matchAll (AND across languages) is not expressible upstream (the terms
 * filter is OR-within-field), so it filters at the API on one language —
 * preferring a non-Dutch one, since Dutch is ~97% of the corpus — then
 * post-filters a capped candidate window to require all of them (R12:
 * the cap is reported honestly in `note`).
 */
export async function searchTranscriptions(input: SearchTranscriptionsInput): Promise<SearchOutput> {
  const languages = input.languages?.map(normalizeLanguage);
  const useMatchAll = input.matchAll && (languages?.length ?? 0) > 1;

  const { invNr, scopeNote } = await buildInventoryFilter(input);
  if (invNr?.length === 0) {
    // Empty scope: never send an empty terms list (upstream treats it as no filter).
    return {
      total: { value: 0, relation: 'eq' },
      results: [],
      pagination: { from: input.from, size: input.size, hasMore: false },
      note: joinNotes(scopeNote, 'No inventory satisfies the combined inventory/year filters, so nothing was searched.'),
    };
  }
  const filters = invNr ? { invNr } : undefined;

  // For matchAll, filter upstream on the rarest plausible language (first
  // non-Dutch entry) to avoid a candidate window dominated by Dutch pages.
  const filterLanguages = useMatchAll
    ? [languages!.find(code => code !== 'nld') ?? languages![0]]
    : languages;

  const searchResult = await search({
    query: input.query,
    from: useMatchAll ? 0 : input.from,
    size: useMatchAll ? MATCH_ALL_SCAN_CAP : input.size,
    fragmentSize: input.fragmentSize,
    sortBy: input.sortBy,
    sortOrder: input.sortOrder,
    // matchAll recomputes aggregations client-side over the post-filtered set
    // (finding 3), so the upstream single-language aggregations would be unused.
    includeAggregations: !useMatchAll,
    languages: filterLanguages,
    filters,
  });

  if (!useMatchAll) {
    return withNote(searchResult, joinNotes(scopeNote, searchResult.note));
  }

  // Post-filter: keep only pages containing ALL requested languages
  const scanned = searchResult.results.length;
  const matched = searchResult.results.filter(result => {
    const docLangCodes = result.languages.map(l => l.code.toLowerCase());
    return languages!.every(code => docLangCodes.includes(code));
  });

  const exhausted = searchResult.total.value <= scanned;
  const pageResults = matched.slice(input.from, input.from + input.size);

  return {
    total: { value: matched.length, relation: exhausted ? 'eq' : 'gte' },
    results: pageResults,
    aggregations: aggregateResults(matched),
    pagination: {
      from: input.from,
      size: input.size,
      hasMore: input.from + input.size < matched.length,
    },
    note: joinNotes(
      scopeNote,
      exhausted
        ? `matchAll scanned all ${scanned} candidates; total and aggregations are exact.`
        : `matchAll post-filtered the first ${scanned} candidates (cap: ${MATCH_ALL_SCAN_CAP}); total and aggregations describe the matching pages within that window — the total is a lower bound and pages beyond the scanned window are unreachable.`,
      input.from >= matched.length && matched.length > 0 && !exhausted
        ? `No matching pages at from=${input.from}: only ${matched.length} matches lie within the ${MATCH_ALL_SCAN_CAP}-candidate window — narrow the query or filters to reach others.`
        : undefined,
    ),
  };
}

function withNote(result: SearchOutput, note: string | undefined): SearchOutput {
  return note ? { ...result, note } : result;
}

/**
 * Turn inventoryNumber / inventoryRange / yearFrom+yearTo into the upstream
 * `invNr` terms filter (union/intersection rules in inventory-scope.ts) plus a
 * note saying what the expansion did. `invNr: []` means the scope excludes
 * everything; the caller must not send it upstream.
 */
async function buildInventoryFilter(
  input: SearchTranscriptionsInput,
): Promise<{ invNr?: string[]; scopeNote?: string }> {
  assertYearWindow(input.yearFrom, input.yearTo);
  const explicit = normalizeInventoryList(input.inventoryNumber);
  const rangeSpecs = normalizeInventoryList(input.inventoryRange);
  const fromRanges = rangeSpecs && expandInventoryRanges(rangeSpecs);
  const fromYears = input.yearFrom !== undefined || input.yearTo !== undefined
    ? await resolveInventoriesByYear(input.yearFrom, input.yearTo)
    : undefined;

  const invNr = resolveInventoryScope(explicit, fromRanges, fromYears);
  if (invNr === undefined) return {};

  const notes: string[] = [];
  if (rangeSpecs && fromRanges) {
    notes.push(`inventoryRange ${rangeSpecs.join(', ')} expanded to ${fromRanges.length} inventory numbers`);
  }
  if (fromYears) {
    const window = input.yearFrom !== undefined && input.yearTo !== undefined
      ? `${input.yearFrom}-${input.yearTo}`
      : input.yearFrom !== undefined ? `from ${input.yearFrom}` : `to ${input.yearTo}`;
    const bounds = fromYears.length ? ` (${fromYears[0]}…${fromYears[fromYears.length - 1]})` : '';
    notes.push(`year filter ${window} resolved via the archival index to ${fromYears.length} inventories${bounds}; ${INDEX_COVERAGE_CAVEAT}`);
    if (explicit || fromRanges) {
      notes.push(`after intersecting with the inventory filter, ${invNr.length} inventories remain`);
    }
  }
  return { invNr, scopeNote: notes.length ? `Inventory scope: ${notes.join('; ')}.` : undefined };
}
