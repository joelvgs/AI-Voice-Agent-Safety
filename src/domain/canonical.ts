/**
 * Deterministic JSON serialization with recursively sorted object keys.
 * Matches JSON.stringify semantics for undefined (omits object properties,
 * maps undefined array elements to null, and falls back to 'undefined' at root).
 */
export function stableStringify(value: unknown): string {
  const serialized = serializeCanonical(value);
  return serialized === undefined ? 'undefined' : serialized;
}

function serializeCanonical(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return serializeCanonical((value as { toJSON: () => unknown }).toJSON());
  }

  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const serialized = serializeCanonical(item);
      return serialized === undefined ? 'null' : serialized;
    });
    return `[${items.join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const serialized = serializeCanonical(record[key]);
    if (serialized !== undefined) {
      entries.push(`${JSON.stringify(key)}:${serialized}`);
    }
  }
  return `{${entries.join(',')}}`;
}
