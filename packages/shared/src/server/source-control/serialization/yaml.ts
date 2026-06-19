import { stringify } from "yaml";

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined || v === null) continue; // omit defaults/empties
      out[key] = sortDeep(v);
    }
    return out;
  }
  return value;
}

/** Deterministic YAML: keys sorted, null/undefined omitted. */
export function toCanonicalYaml(value: unknown): string {
  return stringify(sortDeep(value), { sortMapEntries: true });
}
