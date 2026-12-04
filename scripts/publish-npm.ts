/**
 * Publishes luca to npm from a clean clone of the v<version> tag.
 *
 * npm packs what is on disk, not what is in git. From a working checkout that
 * means git-ignored files, old builds in dist, and another session's
 * unfinished edits. A clean clone has none of them.
 *
 *   bun run release:npm              publish the version in package.json
 *   bun run release:npm --dry-run    do everything except the upload
 */
import { checkPackage, type PackedFile } from './lib/check-package.ts'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

if (process.argv.includes('--refuse')) {
  console.error('npm publish would ship files from this checkout that are not in git. Use: bun run release:npm')
  process.exit(1)
}

const dryRun = process.argv.includes('--dry-run')
const root = join(import.meta.dir, '..')
const env = { ...process.env, LUCA_SUBPROCESS: String(process.pid) }

function run(cmd: string[], cwd: string, show = false): string {
  const result = Bun.spawnSync({ cmd, cwd, env, stdin: 'inherit', stdout: show ? 'inherit' : 'pipe', stderr: show ? 'inherit' : 'pipe' })
  if (result.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed (${result.exitCode})\n${result.stderr?.toString() ?? ''}`)
  return result.stdout?.toString().trim() ?? ''
}

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const tag = `v${version}`
const work = mkdtempSync(join(tmpdir(), 'luca-publish-'))

try {
  const remote = run(['git', 'remote', 'get-url', 'origin'], root)
  if (!run(['git', 'ls-remote', '--tags', 'origin', `refs/tags/${tag}`], root)) throw new Error(`${tag} is not on origin. Push the tag first.`)
  if (!dryRun && Bun.spawnSync({ cmd: ['npm', 'view', `luca@${version}`, 'version'], cwd: work, env }).exitCode === 0) throw new Error(`luca@${version} is already on npm.`)

  const clone = join(work, 'luca')
  console.log(`Cloning ${tag}`)
  run(['git', '-c', 'advice.detachedHead=false', 'clone', '--quiet', '--depth', '1', '--branch', tag, remote, clone], work)
  run(['bun', 'install', '--frozen-lockfile'], clone)

  console.log('Building and packing')
  run(['npm', 'pack', '--pack-destination', work], clone)
  const tarball = join(work, `luca-${version}.tgz`)

  run(['tar', '-xzf', tarball], work)
  const packed = join(work, 'package')
  const files: PackedFile[] = []
  for await (const path of new Bun.Glob('**/*').scan({ cwd: packed, dot: true, onlyFiles: true })) {
    const file = Bun.file(join(packed, path))
    files.push({ path, size: file.size, text: /\.(ts|tsx|js|mjs|json|md|sh|py|toml|lock|html|map|css)$/.test(path) ? await file.text() : undefined })
  }
  const problems = checkPackage(JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8')), files)
  if (problems.length) throw new Error(`Not published. ${problems.length} problem(s):\n${problems.slice(0, 40).map((p) => `  ${p}`).join('\n')}`)

  console.log('Installing it in an empty project')
  const consumer = join(work, 'consumer')
  await Bun.write(join(consumer, 'package.json'), '{"name":"consumer","type":"module"}')
  run(['bun', 'add', tarball], consumer)
  await Bun.write(join(consumer, 'check.ts'), `for (const id of ['luca','luca/agi','luca/schemas','luca/container','luca/client','luca/server','luca/feature','luca/introspection','luca/web/desktop','luca/worker']) await import(id)\nconst { default: c } = await import('luca')\nif (c.features.available.length < 20) throw new Error('too few features: ' + c.features.available.length)\nprocess.exit(0)\n`)
  run(['bun', 'check.ts'], consumer)
  run(['bun', 'node_modules/.bin/luca', 'describe', 'proc'], consumer)

  const size = (files.reduce((sum, f) => sum + f.size, 0) / 1e6).toFixed(1)
  console.log(`${tag}: ${files.length} files, ${size} MB unpacked, all checks passed`)
  if (dryRun) console.log('Dry run: nothing was uploaded.')
  else run(['npm', 'publish', tarball], work, true)
} catch (err: any) {
  console.error(err?.message ?? err)
  process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
