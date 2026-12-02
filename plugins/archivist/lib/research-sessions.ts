// Pure rules for features/researchSessions.ts, tested in test/research-sessions.test.ts.

/**
 * JSON with each item of a top-level array on its own line, so `match` in `result()` gives whole
 * captures. Still valid JSON.
 */
export function linesJson(value: any): string {
  if (Array.isArray(value)) return value.length ? `[\n${value.map((v) => JSON.stringify(v)).join(',\n')}\n]` : '[]'
  if (!value || typeof value !== 'object') return JSON.stringify(value)
  const keys = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${Array.isArray(v) ? linesJson(v) : JSON.stringify(v)}`)
  return `{\n${keys.join(',\n')}\n}`
}
