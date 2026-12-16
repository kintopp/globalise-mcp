/**
 * Unit tests for the archival-index tool (R16):
 *   1. filter-combination matrix — incompatible combos throw structured
 *      errors instead of silently returning total: 0 (R7)
 *   2. one-sided filters on source "all" skip the other source with a note
 *   3. FTS5 hostile inputs (hyphens, unbalanced quotes) never surface raw
 *      SQLite syntax errors
 *   4. combined OBP→GM pagination across the source boundary
 *   5. unfiltered aggregations are cached per connection and stable (R14)
 *   6. RGP published-edition links — Retroboeken offset, GitHub per-page/full-volume
 *      URLs, multi-page and volume-only rows, null for unpublished missives. Ways
 *      links go wrong (issue #431): a source the site lacks (vol 14 is 14_1/14_2),
 *      an offset that shifts mid-volume (vol 7 after p. 350), a leaf label read as
 *      a page number ("350-1"), a source value outside the volume (1674).
 *   7. per-connection statement cache rebuilds after a DB reopen
 *   8. GM rows the source marks deleted are excluded from the build
 *   9. GM scan URLs are normalized to a 4-digit scan tail
 *  10. resolveInventoriesByYear (the search tool's year filter) — overlap
 *      semantics (strict, undated rows never match), numeric ordering, empty windows
 *  11. lettered volumes — the OBP source writes 9014A/9014B as "9014", a number
 *      with no scans. Ways this can fail: a base number reported with no hint of
 *      its volumes; a volume filter missing rows that may lie in it, or matching
 *      rows that cannot; a folio rule misplacing a row (2352: foliation continues
 *      across volumes, A = 1-300, B = 301-600, verified on the scans); a row
 *      landing in the wrong volume at a boundary read off the scans, or 9015's
 *      restarted foliation sending 9015B rows to 9015A; the year
 *      filter of search_transcriptions sending a scanless base number upstream.
 *
 * Plain Node script (no framework). Imports the tool directly from src via
 * tsx — no build needed, but the local SQLite database must exist.
 *
 * Run with: npm run test:archival
 */

import { isDeepStrictEqual } from 'node:util';
import {
  findArchivalDocuments,
  findArchivalDocumentsInputSchema,
  FindArchivalDocumentsOutput,
  resolveInventoriesByYear,
} from '../src/tools/archival-index.js';
import { isDatabaseAvailable, closeDatabase, getDatabasePath } from '../src/utils/database.js';
import { ToolError } from '../src/utils/errors.js';
import { check, checkEvery, finish } from './test-utils.js';

type GmResult = Extract<FindArchivalDocumentsOutput['results'][number], { type: 'gm' }>;
const isGm = (r: FindArchivalDocumentsOutput['results'][number]): r is GmResult => r.type === 'gm';

/** Parse args through the tool schema (applies defaults) and run the query. */
async function call(args: Record<string, unknown>): Promise<FindArchivalDocumentsOutput> {
  return findArchivalDocuments(findArchivalDocumentsInputSchema.parse(args));
}

/** GM rows for a given inventory number (source "gm" so the filter stays GM-only). */
async function gmRowsFor(inventoryNumber: string): Promise<GmResult[]> {
  const res = await call({ source: 'gm', inventoryNumber, size: 50, includeAggregations: false });
  return res.results.filter(isGm);
}

async function expectStructuredError(args: Record<string, unknown>, label: string): Promise<void> {
  try {
    await call(args);
    check(false, `${label} (no error thrown)`);
  } catch (e) {
    check(e instanceof ToolError && typeof e.suggestion === 'string', label);
  }
}

async function main() {
  if (!isDatabaseAvailable()) {
    console.error(`Archival DB missing at ${getDatabasePath()} — run npm run build:db first.`);
    process.exit(1);
  }

  console.log('1. incompatible filter combinations (R7)');
  await expectStructuredError(
    { source: 'all', settlement: 'Batavia', chamber: 'Amsterdam' },
    'settlement+chamber rejected with structured error',
  );
  await expectStructuredError({ source: 'obp', chamber: 'Amsterdam' }, 'obp+chamber rejected');
  await expectStructuredError({ source: 'obp', htrAvailable: true }, 'obp+htrAvailable rejected');
  await expectStructuredError({ source: 'gm', settlement: 'Batavia' }, 'gm+settlement rejected');

  console.log('2. one-sided filters on source "all" skip the other source with a note');
  const gmOnly = await call({ source: 'all', chamber: 'Amsterdam', size: 5, includeAggregations: false });
  checkEvery(gmOnly.results, (r) => r.type === 'gm', 'chamber on "all" → GM results only');
  check(Boolean(gmOnly.note?.includes('OBP')), 'chamber on "all" → note names the skipped OBP source');
  const obpOnly = await call({ source: 'all', settlement: 'Batavia', size: 5, includeAggregations: false });
  checkEvery(obpOnly.results, (r) => r.type === 'obp', 'settlement on "all" → OBP results only');
  check(Boolean(obpOnly.note?.includes('GM')), 'settlement on "all" → note names the skipped GM source');

  console.log('2b. folio is an OBP-only filter requiring an inventoryNumber (finding 2)');
  // A folio range without an inventoryNumber is rejected, not silently dropped
  // (the old bug: every matching doc returned as if folio-filtered).
  await expectStructuredError({ folioFrom: 100, folioTo: 200 }, 'folio range without inventoryNumber rejected');
  await expectStructuredError({ source: 'obp', folioTo: 50 }, 'lone folioTo without inventoryNumber rejected');
  // folio is OBP-only, so it cannot combine with GM-only filters or source "gm".
  await expectStructuredError(
    { inventoryNumber: '1543', folioFrom: 1, chamber: 'Amsterdam' },
    'folio + chamber rejected as incompatible',
  );
  await expectStructuredError(
    { source: 'gm', inventoryNumber: '1543', folioFrom: 1 },
    'folio on source "gm" rejected (OBP-only)',
  );
  // On source "all", a folio range routes like settlement: GM is skipped with a
  // note, so no unfiltered GM rows are mixed into a folio-filtered response.
  const folioInv = (
    await call({ source: 'obp', settlement: 'Batavia', size: 1, includeAggregations: false })
  ).results[0]?.inventoryNumber;
  check(typeof folioInv === 'string', 'found an OBP inventory to fold a folio range onto');
  const folioAll = await call({
    source: 'all',
    inventoryNumber: folioInv!,
    folioFrom: 1,
    folioTo: 1_000_000,
    size: 5,
    includeAggregations: false,
  });
  checkEvery(folioAll.results, (r) => r.type === 'obp', 'folio on "all" → OBP results only (GM skipped)');
  check(
    Boolean(folioAll.note?.includes('folio') && folioAll.note?.includes('GM')),
    'folio on "all" → note names folio and the skipped GM source',
  );

  console.log('2c. empty-string settlement/chamber are treated as absent (finding 11)');
  const fullTotal = (await call({ size: 1, includeAggregations: false })).total.value;
  // '' (or whitespace) is not a filter: it must not skip a source or change the
  // result, just behave like {} — previously it skipped GM and returned all OBP.
  const emptySettlement = await call({ source: 'all', settlement: '   ', size: 1, includeAggregations: false });
  check(!emptySettlement.note?.includes('skipped'), 'empty settlement does not skip the GM source');
  check(emptySettlement.total.value === fullTotal, 'empty settlement returns the full unfiltered total');
  // Previously {source:'gm', settlement:''} threw "settlement is OBP-only"; now
  // the empty filter is a no-op and the GM query runs.
  const gmEmptySettlement = await call({ source: 'gm', settlement: '', size: 1, includeAggregations: false });
  checkEvery(gmEmptySettlement.results, (r) => r.type === 'gm',
    'empty settlement on source "gm" no longer errors');

  console.log('2d. empty inventoryNumber array is treated as absent (audit finding #7)');
  // An empty array is truthy, so it previously bypassed the "folio requires an
  // inventoryNumber" guard and built `inventory_number IN ()` — a SQLite syntax
  // error surfaced as a generic tool failure. It must now behave like no filter.
  await expectStructuredError(
    { inventoryNumber: [], folioFrom: 1 },
    'empty inventoryNumber array + folio → folio guard fires (not a raw IN () error)',
  );
  const emptyInvArray = await call({ inventoryNumber: [], size: 1, includeAggregations: false });
  check(emptyInvArray.total.value === fullTotal, 'empty inventoryNumber array returns the full unfiltered total');
  const blankInvArray = await call({ inventoryNumber: ['   ', ''], size: 1, includeAggregations: false });
  check(blankInvArray.total.value === fullTotal, 'all-blank inventoryNumber array is treated as no filter');

  console.log('3. FTS5 hostile inputs (R7)');
  // A lone hyphenated term is per-term quoted (not whole-phrase wrapped), and
  // the term still matches the index.
  const hyphen = await call({ query: 'oost-indie', size: 3, includeAggregations: false });
  check(Boolean(hyphen.note?.includes('quoted')), 'hyphenated term is per-term quoted, with a note');
  check(hyphen.total.value > 0, 'per-term quoted hyphenated term still matches the index');
  // Operators survive a hyphenated operand: `peper OR oost-indie` must NOT
  // collapse to the phrase "peper or oost indie" (which matched nothing) — the
  // OR is preserved, so it returns at least as many hits as "peper" alone.
  const peper = await call({ query: 'peper', size: 1, includeAggregations: false });
  const peperOrOost = await call({ query: 'peper OR oost-indie', size: 1, includeAggregations: false });
  check(Boolean(peperOrOost.note?.includes('operators preserved')), 'OR + hyphenated operand → note says operators preserved');
  check(peperOrOost.total.value >= peper.total.value && peper.total.value > 0, 'OR is preserved (>= the "peper"-only count), not dropped');
  // Explicit-operator grouping is reconstructed faithfully (quote the operand,
  // keep the parens and the OR) rather than collapsed to a phrase.
  const grouped = await call({ query: 'compagnie AND (oost-indie OR ceylon)', size: 1, includeAggregations: false });
  check(Boolean(grouped.note?.includes('operators preserved')), 'explicit-operator grouped query is rebuilt per-term, not collapsed to an exact phrase');
  // The implicit-AND-before-group form (`compagnie (…)`) is rejected by FTS5
  // itself even when correctly quoted, so it safely falls back — no raw crash.
  const implicitGroup = await call({ query: 'compagnie (oost-indie OR ceylon)', size: 1, includeAggregations: false });
  check(typeof implicitGroup.total.value === 'number', 'implicit-AND-before-group falls back safely (no raw FTS5 error)');
  // Genuinely unparseable input (unbalanced quote) still falls back safely:
  // whole-phrase wrap with a note, or a structured error — never a raw crash.
  try {
    const unclosed = await call({ query: '"unclosed', size: 3, includeAggregations: false });
    check(typeof unclosed.total.value === 'number', 'unbalanced quote rescued by whole-phrase wrap');
  } catch (e) {
    check(e instanceof ToolError && typeof e.suggestion === 'string', 'unbalanced quote → structured error with suggestion');
  }

  console.log('4. combined OBP→GM pagination boundary');
  const info = await call({ size: 1, includeAggregations: false });
  const { obpTotal, gmTotal } = info.databaseInfo;
  check(obpTotal > 0 && gmTotal > 0, `both tables populated (obp: ${obpTotal}, gm: ${gmTotal})`);
  check(info.total.value === obpTotal + gmTotal, 'unfiltered total = obp + gm');
  const straddle = await call({ from: obpTotal - 2, size: 4, includeAggregations: false });
  check(straddle.results.length === 4, 'page straddling the boundary returns a full page');
  check(
    straddle.results[0]?.type === 'obp' && straddle.results[1]?.type === 'obp',
    'first half of the straddling page is OBP',
  );
  check(
    straddle.results[2]?.type === 'gm' && straddle.results[3]?.type === 'gm',
    'second half of the straddling page is GM',
  );
  const afterBoundary = await call({ from: obpTotal, size: 3, includeAggregations: false });
  check(
    afterBoundary.results.length === 3 && afterBoundary.results.every((r) => r.type === 'gm'),
    'page starting exactly at the boundary is all GM',
  );

  console.log('5. unfiltered aggregations cached and stable (R14)');
  const agg1 = await call({ size: 1 });
  const agg2 = await call({ size: 1 });
  check(Boolean(agg1.aggregations?.settlements?.length), 'settlements aggregation present');
  check(Boolean(agg1.aggregations?.chambers?.length), 'chambers aggregation present');
  check(
    JSON.stringify(agg1.aggregations) === JSON.stringify(agg2.aggregations),
    'repeated unfiltered call returns identical aggregations',
  );

  const decades = agg1.aggregations?.decades ?? [];
  check(decades.length > 0, 'decades aggregation present');
  checkEvery(decades, (d) => d.decade % 10 === 0, 'decade keys are decade start years');
  check(decades.every((d, i) => i === 0 || decades[i - 1].decade < d.decade), 'decades strictly ascending');
  const ceylon = await call({ settlement: 'Ceylon', size: 1 });
  check(
    (ceylon.aggregations?.decades ?? []).reduce((n, d) => n + d.count, 0) === ceylon.total.value,
    'Ceylon decade counts sum to the OBP total',
  );

  console.log('6. RGP published-edition links');
  const RETRO = 'https://resources.huygens.knaw.nl/retroboeken/generalemissiven/';
  const GH = 'https://raw.githubusercontent.com/globalise-huygens/globalise-generale-missiven-rgp/main';

  // inv 1208 → vol 3, page 1: all three links; vol-3 offset 13 → website page 14; imagePane
  const v3p1 = (await gmRowsFor('1208')).find((r) => r.rgpVolume === '3' && r.rgpPage === '1');
  check(Boolean(v3p1?.publishedEdition), 'inv 1208 (vol 3, p1) has publishedEdition');
  check(
    v3p1?.publishedEdition?.retroboekenUrl === `${RETRO}#source=3&page=14&view=imagePane`,
    'retroboekenUrl applies the vol-3 offset (1+13=14) and lands on imagePane',
  );
  check(
    v3p1?.publishedEdition?.githubPageUrl === `${GH}/txt/GM3/3_1.txt`,
    'githubPageUrl keys directly off rgp_page (no offset)',
  );
  check(
    v3p1?.publishedEdition?.githubVolumeUrl === `${GH}/full_volumes/GM_3.txt`,
    'githubVolumeUrl points at the full volume (underscore form)',
  );

  // multi-page rgp_page "172;173" (inv 1085, vol 1) → first page 172; vol-1 offset 23 → page 195
  const multi = (await gmRowsFor('1085')).find((r) => r.rgpPage === '172;173');
  check(
    multi?.publishedEdition?.githubPageUrl === `${GH}/txt/GM1/1_172.txt`,
    'multi-page rgp_page takes the first page for the per-page link',
  );
  check(
    multi?.publishedEdition?.retroboekenUrl === `${RETRO}#source=1&page=195&view=imagePane`,
    'multi-page rgp_page takes the first page for the Retroboeken offset (172+23=195)',
  );

  // inv 3066 → vol 14, page null: full-volume link present, page-precise links null
  const volOnly = (await gmRowsFor('3066')).find((r) => r.rgpVolume === '14' && r.rgpPage === null);
  check(Boolean(volOnly?.publishedEdition), 'volume-only row (inv 3066) still has publishedEdition');
  check(
    volOnly?.publishedEdition?.githubVolumeUrl === `${GH}/full_volumes/GM_14.txt`,
    'volume-only row gets the full-volume link',
  );
  check(
    volOnly?.publishedEdition?.retroboekenUrl === null && volOnly?.publishedEdition?.githubPageUrl === null,
    'volume-only row has null page-precise links',
  );

  // a GM row not published in RGP → publishedEdition is null
  const allGm = await call({ source: 'gm', size: 500, includeAggregations: false });
  const unpublished = allGm.results.find((r): r is GmResult => r.type === 'gm' && r.rgpVolume === null);
  check(Boolean(unpublished), 'corpus has an unpublished GM row (rgpVolume null) to check');
  check(unpublished?.publishedEdition === null, 'unpublished GM row has publishedEdition === null');

  // Expected targets from the site's pages.json and the page scans (issue #431),
  // not derived from the mapping in the code. p. 336 applies the issue's vol 7
  // rule (+11 up to p. 350); the rest are values the issue lists.
  const retroFor = async (inv: string, rgpPage: string) =>
    (await gmRowsFor(inv)).find((r) => r.rgpPage === rgpPage)?.publishedEdition ?? null;
  const siteCases: [inv: string, rgpPage: string, source: string, page: number, label: string][] = [
    ['1890', '336', '7', 347, 'vol 7 before the inserted leaves'],
    ['1899', '353', '7', 366, 'vol 7 after the inserted leaves'],
    ['2006', '754', '7', 767, 'vol 7 last record'],
    ['2998', '1', '14_1', 14, 'vol 14 first page is in source 14_1'],
    ['3095', '491', '14_1', 504, 'vol 14 last record in 14_1'],
    ['3099', '537', '14_2', 10, 'vol 14 p. 537 is in 14_2, not 14_1’s blank leaf'],
    ['3163', '1063', '14_2', 536, 'vol 14 last record'],
    ['1291', '894', '3', 907, 'letter of 31 Jan 1674 (source value 1674 corrected to 894)'],
  ];
  for (const [inv, rgpPage, source, page, label] of siteCases) {
    const pe = await retroFor(inv, rgpPage);
    check(pe?.retroboekenUrl === `${RETRO}#source=${source}&page=${page}&view=imagePane`, `${label}: source=${source}&page=${page}`);
  }
  check(
    (await retroFor('1291', '894'))?.githubPageUrl === `${GH}/txt/GM3/3_894.txt`,
    'letter of 31 Jan 1674 links GitHub page 3_894.txt',
  );

  // Leaf 350-1 starts a letter ("XVIIa (Geheim)"): parseInt would send it to p. 350,
  // the end of the previous letter. The GitHub edition omits the leaf.
  const leaf = await retroFor('1890', '350-1');
  check(leaf?.retroboekenUrl === `${RETRO}#source=7&page=362&view=imagePane`, 'vol 7 leaf 350-1 → source=7&page=362');
  check(leaf?.githubPageUrl === null, 'vol 7 leaf 350-1 has no GitHub page link (not in that edition)');
  check(leaf?.githubVolumeUrl === `${GH}/full_volumes/GM_7.txt`, 'vol 7 leaf 350-1 keeps the volume link');

  // Invariant over every record with a page. The site's sources are listed in its
  // book_data.js; the last pages are those of the GitHub edition's per-page files.
  const SITE_SOURCES = new Set(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14_1', '14_2']);
  const LAST_TEXT_PAGE: Record<string, number> = {
    '1': 744, '2': 826, '3': 952, '4': 838, '5': 864, '6': 924, '7': 762,
    '8': 242, '9': 831, '10': 1090, '11': 873, '12': 617, '13': 633, '14': 1076,
  };
  const rest = await call({ source: 'gm', size: 500, from: 500, includeAggregations: false });
  const paged = [...allGm.results, ...rest.results].filter(
    (r): r is GmResult => isGm(r) && r.rgpVolume !== null && r.rgpPage !== null,
  );
  check(paged.length === 557, `all 557 RGP records with a page are checked (got ${paged.length})`);
  checkEvery(paged, (r) => {
    const m = /#source=([^&]+)&page=(\d+)&/.exec(r.publishedEdition?.retroboekenUrl ?? '');
    return m !== null && SITE_SOURCES.has(m[1]) && Number(m[2]) >= 1;
  }, 'every paged record links a source the site has, at a positive page');
  checkEvery(paged, (r) => {
    const first = parseInt(r.rgpPage!, 10);
    return first >= 1 && first <= LAST_TEXT_PAGE[r.rgpVolume!];
  }, 'every paged record starts within its volume’s text');

  console.log('7. per-connection statement cache rebuilds after DB reopen (findings 6/15)');
  // A query primes the per-connection prepared-statement cache. After
  // closeDatabase() those statements belong to the old (closed) handle, so the
  // next call must rebuild state on the fresh handle rather than reuse stale
  // statements — the handle-keying invariant createConnectionState centralizes.
  const before = await call({ query: 'peper', size: 3, includeAggregations: true });
  closeDatabase();
  const after = await call({ query: 'peper', size: 3, includeAggregations: true });
  check(after.total.value === before.total.value && before.total.value > 0, 'same query returns the same total after closeDatabase + reopen');
  check(
    JSON.stringify(after.aggregations) === JSON.stringify(before.aggregations),
    'aggregations identical after reopen (state rebuilt on the fresh handle, not stale)',
  );

  console.log('8. GM rows the source marks deleted are excluded (DATA_VERSION 2)');
  // The source keeps deleted duplicates as blanked-out rows. They matched no FTS
  // query, so every other GM test here was blind to them — while date_numeric
  // sorts nulls first, which put all four at the head of *any* GM listing.
  // Assert on the unfiltered listing, the one path the suite never took.
  const gmHead = await call({ source: 'gm', size: 10, includeAggregations: false });
  const gmHeadRows = gmHead.results.filter(isGm);
  check(
    gmHeadRows.length === 10 && gmHeadRows.every((r) => r.description.trim() !== ''),
    'first page of an unfiltered GM listing has no blank-description rows',
  );
  checkEvery(
    gmHeadRows, (r) => r.inventoryNumber.trim() !== '',
    'first page of an unfiltered GM listing has no blank-inventoryNumber rows',
  );
  check(
    gmHead.databaseInfo.gmTotal === 946,
    `gmTotal excludes the 4 deleted entries (expected 946, got ${gmHead.databaseInfo.gmTotal})`,
  );

  // The reported symptom: the documented chamber+year pattern used to open on
  // four empty records, because the year filter is deliberately null-tolerant.
  const gmDecade = await call({
    source: 'gm', chamber: 'Amsterdam', yearFrom: 1680, yearTo: 1689,
    size: 6, includeAggregations: false,
  });
  const gmDecadeRows = gmDecade.results.filter(isGm);
  checkEvery(
    gmDecadeRows, (r) => r.description.trim() !== '',
    'chamber+year query returns rows, none of them blank stubs',
  );

  console.log('9. GM scan URLs are normalized to a 4-digit scan tail');
  // The source CSV carries some URLs with unpadded or blank scan numbers; the
  // NA viewer answers those with 200 but silently opens scan 1. mapGmRow pads
  // the tail at serialisation (it can't rebuild the whole URL — some rows point
  // to lettered part-inventories like 1457A that only the URL records).
  const gmPage1 = await call({ source: 'gm', size: 500, includeAggregations: false });
  const gmPage2 = await call({ source: 'gm', size: 500, from: 500, includeAggregations: false });
  const allGmRows = [...gmPage1.results, ...gmPage2.results].filter(isGm);
  check(allGmRows.length === gmPage1.databaseInfo.gmTotal, 'paged through every GM row');
  const badTails = allGmRows.flatMap((r) =>
    [r.scanUrlFirst, r.scanUrlLast].filter((u): u is string => u !== null && !/_\d{4,}$/.test(u)),
  );
  check(badTails.length === 0, `every non-null scan URL ends in a 4+-digit scan number (bad: ${badTails.slice(0, 3).join(', ') || 'none'})`);

  console.log('10. resolveInventoriesByYear (search_transcriptions year filter)');
  // Inventory 9016 is dated 1731-1734 and 8379 1715-1717 in the OBP index.
  const y1731 = await resolveInventoriesByYear(1731, 1731);
  check(y1731.includes('9016') && !y1731.includes('8379'), 'single-year window keeps overlapping inventories only');
  const numeric = y1731.filter((n) => /^\d+$/.test(n)).map(Number);
  check(numeric.every((n, i) => i === 0 || numeric[i - 1] <= n), 'resolved list is in numeric order');
  const openEnded = await resolveInventoriesByYear(1790, undefined);
  check(openEnded.includes('3819') && !openEnded.includes('9016'), 'one-sided window (from 1790) keeps 3819 (1787-1790), drops 9016');
  // 1990+, not 1900+: one OBP source row (inventory 7880) carries year_latest 1983, a typo for 1783.
  const future = await resolveInventoriesByYear(1990, 2000);
  check(future.length === 0, 'window after the corpus resolves to no inventories');
  const all = await resolveInventoriesByYear(undefined, undefined);
  check(all.length >= 4900 && all.length <= 5100, `unbounded window resolves to every indexed inventory (got ${all.length})`);
  check(isDeepStrictEqual(await resolveInventoriesByYear(undefined, undefined), all), 'a repeated resolution returns the same inventories');
  await expectStructuredError({ yearFrom: 1750, yearTo: 1700, size: 1 }, 'reversed year window is rejected by find_archival_documents too');

  console.log('11. Lettered volumes (EAD 1.04.02: 9014A/B, 2352A-E, 7872A/B, …)');
  type ObpResult = Extract<FindArchivalDocumentsOutput['results'][number], { type: 'obp' }>;
  const obpRows = async (inventoryNumber: string) =>
    (await call({ source: 'obp', inventoryNumber, size: 500, includeAggregations: false })).results as ObpResult[];
  const LETTERED_BASES = ['1171', '1179', '1457', '1604', '1615', '2352', '4022', '4025', '7872', '9013', '9014', '9015'];
  const unflagged = [];
  for (const base of LETTERED_BASES) {
    const rows = (await call({ source: 'all', inventoryNumber: base, size: 500, includeAggregations: false })).results;
    unflagged.push(...rows.filter((r) => r.inventoryNumber === base && !r.volumeCandidates?.length));
  }
  check(unflagged.length === 0, `no row reports a scanless base number without volume candidates (bad: ${unflagged.slice(0, 3).map((r) => r.id).join(', ') || 'none'})`);
  const r9014A = await obpRows('9014A');
  check(r9014A.some((r) => r.inventoryNumber === '9014A') && r9014A.some((r) => r.volumeCandidates?.includes('9014A')),
    'filtering on 9014A returns both the rows placed in it and those that may lie in it');
  // Rows whose volume was read off the scans (OBP ID → volume, or null when the
  // document runs across two volumes). 9015B restarts at folio 1.
  const SCAN_VERIFIED: [number, string, string | null][] = [
    [9135, '1171', '1171B'], [33116, '1457', '1457B'], [33178, '1457', '1457C'], [45256, '1604', '1604B'],
    [45257, '1604', '1604C'], [164014, '9014', null], [164015, '9014', '9014B'], [164068, '9015', '9015A'],
    [164069, '9015', '9015B'], [164071, '9015', '9015C'],
  ];
  const misplaced = [];
  for (const [idCsv, base, volume] of SCAN_VERIFIED) {
    const volumes = ['A', 'B', 'C'].map((l) => base + l);
    const found = (await Promise.all(volumes.map(obpRows))).flat().find((r) => r.idCsv === idCsv);
    if (!found || found.inventoryNumber !== (volume ?? base)) misplaced.push(`${idCsv}→${found?.inventoryNumber ?? 'missing'}`);
  }
  check(misplaced.length === 0, `rows land in the volume their scans show (bad: ${misplaced.join(', ') || 'none'})`);
  check((await obpRows('1179B')).every((r) => r.volumeCandidates !== null), '1179 (two copies, same folios) places no row in either copy');
  const r2352B = await obpRows('2352B');
  const placedB = r2352B.filter((r) => r.inventoryNumber === '2352B');
  check(placedB.length > 0 && placedB.every((r) => r.folioStart! >= 301 && r.folioEnd! <= 600 && r.volumeCandidates === null),
    'rows placed in 2352B lie within folios 301-600 and carry no candidates');
  check(r2352B.every((r) => r.inventoryNumber === '2352B' || r.volumeCandidates?.includes('2352B')), 'a volume filter returns only rows placed in or possibly in that volume');
  check((await obpRows('2352A')).every((r) => (r.folioStart ?? 0) <= 300), '2352A never returns a row starting past its last folio (300)');
  check((await obpRows('7872B')).every((r) => (r.yearEarliest ?? 0) >= 1763), '7872B (1764) never returns a row that ends before 1763');
  check((await obpRows('1543')).every((r) => r.volumeCandidates === null), 'an unsplit inventory carries no volume candidates');
  const allInv = new Set(all);
  check(LETTERED_BASES.every((b) => !allInv.has(b)), 'the year filter never resolves to a scanless base number');
  check(['9014A', '9014B', '2352A', '2352B', '7872B'].every((v) => allInv.has(v)), 'the year filter resolves to the lettered volumes instead');

  closeDatabase();

  finish('Archival-index tests');
}

main().catch((error) => {
  console.error('Archival-index tests crashed:', error);
  process.exit(1);
});
