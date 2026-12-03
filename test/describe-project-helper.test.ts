import { describe, it, expect, afterAll } from 'bun:test'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'

const REPO_ROOT = join(import.meta.dir, '..')
const CLI = join(REPO_ROOT, 'src/cli/cli.ts')

/**
 * A person who just wrote a helper runs `luca describe` on it first. Its
 * JSDoc used to show only after `luca introspect` wrote a generated file, so
 * the first look said "No description provided" and listed no methods.
 */
describe('luca describe on a project helper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'luca-describe-project-'))
  mkdirSync(join(dir, 'features'))
  copyFileSync(join(REPO_ROOT, 'docs/bootstrap/templates/example-feature.ts'), join(dir, 'features/example.ts'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('reads the JSDoc from source with no introspect step, and writes nothing', () => {
    const result = spawnSync('bun', ['run', CLI, 'describe', 'example'], { cwd: dir, encoding: 'utf-8', timeout: 60000 })
    const output = result.stdout + result.stderr
    expect(output).toContain('An example feature demonstrating the luca feature pattern.')
    expect(output).toContain('### greet')
    expect(output).toContain("example.greet('Luca')")
    expect(existsSync(join(dir, 'features/introspection.generated.ts'))).toBe(false)
  })
})
