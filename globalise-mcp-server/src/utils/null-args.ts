import { z } from 'zod';

/**
 * Drop null-valued keys from plain objects, recursing into nested objects and
 * the objects inside arrays. A null array element is kept, so it still fails
 * validation instead of silently vanishing from a list.
 */
function stripNullKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => (v === null ? v : stripNullKeys(v)));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v !== null) out[key] = stripNullKeys(v);
  }
  return out;
}

/**
 * A tool's input schema: strict, so unknown params are rejected rather than
 * stripped, and tolerant of hosts that send `null` for omitted optional
 * arguments, so defaults still apply. Zod emits a preprocess pipe's JSON
 * schema from its output side, so the advertised schema is the strict object's.
 */
export function toolInput<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  return z.preprocess(stripNullKeys, schema.strict());
}
