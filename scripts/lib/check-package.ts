/** What is wrong with a package about to be published. An empty list means it can go out. */

export type PackedFile = { path: string; size: number; text?: string }

/** The only places a published file may come from. Keep in step with "files" in package.json. */
const ALLOWED = [
  /^src\//,
  /^dist\/.+\.d\.ts(\.map)?$/,
  /^dist\/(browser|worker)\.mjs$/,
  /^dist\/canvas-vendor\//,
  /^(package\.json|README\.md|LICENSE[^/]*|main\.py|pyproject\.toml|uv\.lock|tsconfig\.json|install\.sh)$/,
]

const SECRETS = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-(?:ant|proj)-[\w-]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bnpm_[A-Za-z0-9]{30,}|\bAKIA[0-9A-Z]{16}\b/

const MAX_FILE = 30 * 1024 * 1024
const MAX_TOTAL = 120 * 1024 * 1024

/** Every file an export, bin, main, types or browser entry needs. A `*` entry needs at least one match. */
export function entryFiles(pkg: any): string[] {
  const out = new Set<string>()
  const walk = (value: any) => {
    if (typeof value === 'string') out.add(value.replace(/^\.\//, ''))
    else if (value && typeof value === 'object') Object.values(value).forEach(walk)
  }
  ;[pkg.main, pkg.types, pkg.browser, pkg.bin, pkg.exports].forEach(walk)
  return [...out]
}

export function checkPackage(pkg: any, files: PackedFile[]): string[] {
  const problems: string[] = []
  const paths = new Set(files.map((f) => f.path))
  for (const file of files) {
    if (!ALLOWED.some((re) => re.test(file.path))) problems.push(`not allowed in the package: ${file.path}`)
    if (file.size > MAX_FILE) problems.push(`too big (${(file.size / 1e6).toFixed(0)} MB): ${file.path}`)
    if (file.text && SECRETS.test(file.text)) problems.push(`looks like it holds a secret: ${file.path}`)
  }
  const total = files.reduce((sum, f) => sum + f.size, 0)
  if (total > MAX_TOTAL) problems.push(`the package is ${(total / 1e6).toFixed(0)} MB unpacked`)

  for (const entry of [...entryFiles(pkg), 'dist/worker.mjs', 'dist/canvas-vendor/excalidraw.mjs']) {
    if (entry.includes('*')) {
      const [head, tail] = entry.split('*') as [string, string]
      if (![...paths].some((p) => p.startsWith(head) && p.endsWith(tail))) problems.push(`no file matches ${entry}`)
    } else if (!paths.has(entry)) problems.push(`missing: ${entry}`)
  }
  for (const file of files) {
    if (/generated[^/]*\.ts$/.test(file.path) && file.text?.startsWith('// Stub written by')) problems.push(`is an unbuilt stub: ${file.path}`)
  }
  return problems
}
