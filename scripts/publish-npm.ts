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

/**
 * npm accepts a version many minutes before it shows it, and returns 404 until
 * then. Without this wait, a publish that worked looks like one that failed.
 */
async function waitForNpm(version: string, minutes = 30) {
  const started = Date.now()
  const elapsed = () => Math.round((Date.now() - started) / 60_000)
  console.log(`npm accepted luca@${version}. It can take 10 minutes or more to show it, and says 404 until then.`)
  console.log('Waiting for it. Ctrl-C is safe: the upload is done.')
  while (Date.now() - started < minutes * 60_000) {
    const status = await fetch(`https://registry.npmjs.org/luca/${version}`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.status, () => 0)
    if (status === 200) return console.log(`luca@${version} is on npm.`)
    await Bun.sleep(15_000)
    console.log(`  not shown yet (${elapsed()} min)`)
  }
  throw new Error(`npm accepted luca@${version} but does not show it after ${minutes} minutes. Do not publish it again. Check https://status.npmjs.org and the email npm sent.`)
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

  console.log('Checking it, and installing it in an empty project')
  console.log(`${tag}: ${run(['bun', 'run', 'scripts/verify-package.ts', tarball], clone)}`)
  if (dryRun) console.log('Dry run: nothing was uploaded.')
  else {
    run(['npm', 'publish', tarball], work, true)
    await waitForNpm(version)
    console.log(`This does not publish the GitHub release. If ${tag} is still a draft there: gh release edit ${tag} --draft=false --latest`)
  }
} catch (err: any) {
  console.error(err?.message ?? err)
  process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
