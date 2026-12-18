/**
 * `${VAR}` substitution for config files (`luca.yml`, `assistants/options.yml`,
 * model provider files, `.mcp.json`). One syntax everywhere:
 *
 *   ${VAR}            the variable's value
 *   ${VAR:-fallback}  the fallback when the variable is not set
 *   $${VAR}           the literal text ${VAR}
 *
 * Only values are expanded, never keys.
 */

const ENV_VAR_PATTERN = /(\$?)\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g
const WHOLE_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/
const NUMBER = /^-?(\d+\.?\d*|\.\d+)$/

/** Marks a value that named an unset variable, so the walk can leave its key out. */
const UNSET = Symbol('unset')

export type ExpandEnvOptions = {
  /** Where variables are read from. Default: `process.env`. */
  env?: Record<string, string | undefined>
  /**
   * What to do with a value that names an unset variable with no fallback.
   * `omit` (default) leaves the key or list item out, so a weaker layer of
   * config shows through. `keep` leaves the `${VAR}` text as written.
   */
  unset?: 'omit' | 'keep'
  /** Turn a whole-value reference that holds a boolean or a number into one. Default true. */
  coerce?: boolean
}

export type ExpandEnvResult<T> = { value: T; missing: string[] }

/**
 * Expand environment variables in every string of a parsed config value.
 * A value that is one whole reference becomes a boolean or a number when the
 * variable holds one, so `temperature: ${TEMP}` gives a number as plain YAML would.
 */
export function expandEnv<T>(input: T, options: ExpandEnvOptions = {}): ExpandEnvResult<T> {
  const env = options.env ?? process.env
  const omit = options.unset !== 'keep'
  const missing = new Set<string>()

  const text = (source: string): unknown => {
    let unset = false
    const out = source.replace(ENV_VAR_PATTERN, (match, escape: string, name: string, fallback: string | undefined) => {
      if (escape) return match.slice(1)
      const found = env[name]
      if (found !== undefined) return found
      if (fallback !== undefined) return fallback
      missing.add(name)
      unset = true
      return match
    })
    if (unset) return omit ? UNSET : out
    if (options.coerce === false || !WHOLE_REFERENCE.test(source)) return out
    if (out === 'true') return true
    if (out === 'false') return false
    return NUMBER.test(out) ? Number(out) : out
  }

  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value)
    if (Array.isArray(value)) return value.map(walk).filter((item) => item !== UNSET)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner)]).filter(([, inner]) => inner !== UNSET))
    }
    return value
  }

  const value = walk(input)
  return { value: (value === UNSET ? undefined : value) as T, missing: [...missing] }
}

const warned = new Set<string>()

/** `expandEnv` for a config file: says once on stderr which variables were not set. */
export function expandEnvIn<T>(input: T, file: string, options: ExpandEnvOptions = {}): T {
  const { value, missing } = expandEnv(input, options)
  if (missing.length) {
    const message = `luca: ${file} names ${missing.length > 1 ? 'variables that are' : 'a variable that is'} not set: ${missing.join(', ')}. Each value that uses one is left out.`
    if (!warned.has(message)) {
      warned.add(message)
      console.warn(message)
    }
  }
  return value
}
