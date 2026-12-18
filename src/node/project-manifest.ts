/**
 * `luca.yml`: what a Luca project is (name, description, version) and how it
 * is set up (plugins, coding assistant, bundle settings). It means a project
 * needs no `package.json`, which coding agents read as a hint to run bun or npm.
 *
 * Its keys go over those of a `package.json` in the same folder. `.env` keeps
 * secrets and per-machine choices; `luca.yml` is committed, so it holds neither.
 */

import { expandEnvIn } from './env-vars.js'

export const PROJECT_FILE = 'luca.yml'

/** Keys that say what the project is. Every other key is a setting. */
const IDENTITY_KEYS = ['name', 'description', 'version']

export type ProjectFile = {
  path: string
  /** The file's text, or null when there is no file. */
  text: string | null
  data: Record<string, any>
  /** Why the file could not be used. `data` is then empty. */
  error: string | null
}

export type PluginEntry = { entry: string; source: 'luca.yml' | '.env' }

function parseProjectText(container: any, text: string): Record<string, any> {
  const data = container.feature('yaml').parse(text)
  // A file of comments only parses to nothing.
  if (data === null || data === undefined) return {}
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error('it must be a map of keys and values')
  pluginList(data.plugins)
  if (data.assistants != null && (typeof data.assistants !== 'object' || Array.isArray(data.assistants))) {
    throw new Error('assistants must be a map, in the format of assistants/options.yml')
  }
  return data
}

function pluginList(value: unknown): string[] {
  if (value === null || value === undefined) return []
  const list = Array.isArray(value) ? value : [value]
  if (list.some((v) => typeof v !== 'string' || !v.trim())) throw new Error('plugins must be a list of plugin names or folder paths')
  return list.map((v) => v.trim())
}

/** Read the `luca.yml` of exactly this folder. Never throws: a bad file comes back with `error`. */
export function readProjectFile(container: any, dir: string): ProjectFile {
  const fs = container.feature('fs')
  const path = container.paths.resolve(dir, PROJECT_FILE)
  if (!fs.exists(path)) return { path, text: null, data: {}, error: null }
  let text: string | null = null
  try {
    text = String(fs.readFile(path))
    return { path, text, data: parseProjectText(container, text), error: null }
  } catch (err: any) {
    return { path, text, data: {}, error: String(err?.message ?? err) }
  }
}

const warned = new Set<string>()

/** Say on stderr that a `luca.yml` was ignored, once per problem. */
function warnProjectFile(file: ProjectFile) {
  const message = `luca: ignoring ${file.path}, its settings and plugins are off: ${file.error}`
  if (warned.has(message)) return
  warned.add(message)
  console.error(message)
}

/**
 * The manifest of exactly this folder: `package.json` with `luca.yml` over it.
 * Settings are also under `luca`, where `package.json` has always kept them,
 * so a reader looks in one place. Returns null when the folder has neither file.
 */
export function readManifestIn(container: any, dir: string): Record<string, any> | null {
  const fs = container.feature('fs')
  const packagePath = container.paths.resolve(dir, 'package.json')
  const hasPackage = fs.exists(packagePath)
  const file = readProjectFile(container, dir)
  if (!hasPackage && file.text === null && !file.error) return null

  let loadingError = file.error
  if (file.error) warnProjectFile(file)

  let pkg: Record<string, any> = {}
  if (hasPackage) {
    try {
      pkg = fs.readJson(packagePath) || {}
    } catch (err: any) {
      loadingError ??= String(err?.message ?? err)
    }
  }

  const { luca: nested, ...top } = file.data
  const settings = Object.fromEntries(Object.entries(top).filter(([key]) => !IDENTITY_KEYS.includes(key)))
  const luca = { ...pkg.luca, ...settings, ...nested }
  return {
    ...(hasPackage && !loadingError ? {} : fallbackManifest(container, dir)),
    ...pkg,
    ...top,
    ...(Object.keys(luca).length ? { luca } : {}),
    ...(loadingError ? { _loadingError: loadingError } : {}),
  }
}

export function fallbackManifest(container: any, dir: string): Record<string, any> {
  return { name: container.paths.basename(dir), version: '0.0.0', type: 'module' }
}

/**
 * The `assistants:` block of a folder's `luca.yml`: assistant options in the
 * format of `assistants/options.yml`, with `${VAR}` values filled in from the
 * environment. `assistants/options.yml` goes over it, key by key.
 */
export function projectFileAssistants(container: any, dir: string): Record<string, any> {
  const file = readProjectFile(container, dir)
  if (file.error) warnProjectFile(file)
  const block = file.data.assistants ?? file.data.luca?.assistants
  if (!block || typeof block !== 'object' || Array.isArray(block)) return {}
  return expandEnvIn(block, file.path) ?? {}
}

/** The entries of a `LUCA_PLUGINS` value. */
export function splitPluginList(value: string | undefined | null): string[] {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean)
}

/** The plugins listed in a folder's `luca.yml`. */
export function projectFilePlugins(container: any, dir: string): string[] {
  const file = readProjectFile(container, dir)
  if (file.error) warnProjectFile(file)
  return pluginList(file.data.plugins)
}

/**
 * Every plugin this project loads, in load order: `luca.yml` first, then
 * `LUCA_PLUGINS`. A name in both loads once. Only the project's own folder
 * counts, as with `.env` and `luca.cli.ts`.
 */
export function projectPlugins(container: any): PluginEntry[] {
  const out: PluginEntry[] = projectFilePlugins(container, String(container.cwd)).map((entry) => ({ entry, source: 'luca.yml' as const }))
  for (const entry of splitPluginList(process.env.LUCA_PLUGINS)) out.push({ entry, source: '.env' })
  const seen = new Set<string>()
  return out.filter(({ entry }) => !seen.has(entry) && !!seen.add(entry))
}

function yamlScalar(container: any, value: string): string {
  if (/^[\w./~-]+$/.test(value)) {
    try { if (container.feature('yaml').parse(value) === value) return value } catch {}
  }
  return JSON.stringify(value)
}

/**
 * `luca.yml` text with its `plugins` set to `entries`. Comments and every
 * other line stay as written, which a parse and stringify would lose. The
 * result is parsed again and compared, so a layout this cannot edit throws
 * and nothing is written.
 */
export function setProjectPlugins(container: any, text: string | null, entries: string[]): string {
  const yaml = container.feature('yaml')
  const source = text ?? ''
  const before = parseProjectText(container, source)
  if (JSON.stringify(pluginList(before.plugins)) === JSON.stringify(entries)) return source

  const item = (entry: string, indent = '  ') => `${indent}- ${yamlScalar(container, entry)}`
  const lines = source.split('\n')
  const at = lines.findIndex((l) => /^plugins\s*:(\s|$)/.test(l))
  let after: string

  if (at < 0) {
    const head = source && !source.endsWith('\n') ? `${source}\n` : source
    after = `${head}plugins:\n${entries.map((e) => item(e)).join('\n')}\n`
  } else {
    const [, value = '', comment = ''] = lines[at]!.match(/^plugins\s*:\s*(.*?)(\s+#.*|#.*)?$/) || []
    const key = `plugins:${entries.length ? '' : ' []'}${comment ? ` ${comment.trim()}` : ''}`
    const kept: string[] = []
    const found = new Set<string>()
    let end = at + 1
    let indent = '  '
    let insertAt = 0
    if (!value.trim()) {
      // A block list: keep the lines of entries that stay, with their comments.
      for (; end < lines.length; end++) {
        const line = lines[end]!
        const m = line.match(/^(\s*)-\s+(.*)$/)
        if (m) {
          indent = m[1]!
          const entry = String(yaml.parse(m[2]!)).trim()
          if (!entries.includes(entry) || found.has(entry)) continue
          found.add(entry)
          kept.push(line)
          insertAt = kept.length
        } else if (/^\s*(#.*)?$/.test(line)) kept.push(line)
        else break
      }
    }
    const added = entries.filter((e) => !found.has(e)).map((e) => item(e, indent))
    kept.splice(insertAt, 0, ...added)
    after = [...lines.slice(0, at), key, ...kept, ...lines.slice(end)].join('\n')
  }

  const unreadable = new Error(`${PROJECT_FILE} has a plugins list in a layout Luca cannot edit. Write it as one "- name" line per plugin.`)
  let check: Record<string, any>
  try { check = parseProjectText(container, after) } catch { throw unreadable }
  const { plugins: _was, ...restBefore } = before
  const { plugins: now, ...restAfter } = check
  const same = JSON.stringify([...pluginList(now)].sort()) === JSON.stringify([...entries].sort())
  if (!same || JSON.stringify(restBefore) !== JSON.stringify(restAfter)) throw unreadable
  return after
}
