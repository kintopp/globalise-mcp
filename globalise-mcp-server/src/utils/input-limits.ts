import { z } from 'zod';

/** Bounds on free-text arguments, checked before any upstream call or SQL query. */
export const MAX_QUERY_CHARS = 1000;
export const MAX_FIELD_CHARS = 200;
export const MAX_LIST_ITEMS = 200;

/** Covers every finding-aid year bar one 1983 typo; the corpus itself ends ~1800. */
export const YEAR_MIN = 1500;
export const YEAR_MAX = 1900;

export const queryText = (field: string) =>
  z.string().max(MAX_QUERY_CHARS, `${field} must be at most ${MAX_QUERY_CHARS} characters`);

export const shortText = (field: string) =>
  z.string().max(MAX_FIELD_CHARS, `${field} must be at most ${MAX_FIELD_CHARS} characters`);

export const textList = (field: string) =>
  z.array(shortText(field)).max(MAX_LIST_ITEMS, `${field} must list at most ${MAX_LIST_ITEMS} items`);

export const year = (field: string) =>
  z.number().int()
    .min(YEAR_MIN, `${field} must be between ${YEAR_MIN} and ${YEAR_MAX}`)
    .max(YEAR_MAX, `${field} must be between ${YEAR_MIN} and ${YEAR_MAX}`);

/** A string or an array of strings; a wrong type names both accepted forms. */
export const stringOrList = (field: string, example: string) =>
  z.union([shortText(field), textList(field)], {
    error: (issue) => issue.code === 'invalid_union' && issue.errors.every((branch) => branch.every((i) => i.code === 'invalid_type'))
      ? `${field} must be a string ("${example}") or an array of strings (["${example}", ...])`
      : undefined,
  });
