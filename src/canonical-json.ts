/**
 * Serialises a JSON-compatible value with object keys sorted recursively and
 * no whitespace. Values that are `undefined` are omitted from objects and
 * serialised as `null` inside arrays, matching `JSON.stringify` semantics.
 */
export function canonicalJson(value: unknown): string {
  return serialiseCanonical(value)
}

function serialiseCanonical(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    case 'boolean':
      return value ? 'true' : 'false'
    case 'bigint':
      return JSON.stringify(value.toString())
    case 'object':
      break
    default:
      return 'null'
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => serialiseCanonical(item)).join(',')}]`
  }

  const record = value as Record<string, unknown>
  const entries: string[] = []
  for (const key of Object.keys(record).sort()) {
    const item = record[key]
    if (item === undefined) continue
    entries.push(`${JSON.stringify(key)}:${serialiseCanonical(item)}`)
  }
  return `{${entries.join(',')}}`
}
