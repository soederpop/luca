import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, realpathSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { NodeContainer } from '../src/node/container'

/**
 * Outside a git repo the scan used to walk everything: the excludes were not
 * passed on, node_modules was indexed, and the file IDs were absolute paths
 * while the docs and every pattern assumed paths relative to the cwd.
 */
describe('fileManager outside a git repo', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'luca-fm-nogit-')))
  mkdirSync(join(dir, 'src'))
  mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true })
  mkdirSync(join(dir, 'coverage'))
  writeFileSync(join(dir, 'README.md'), '# hi\n')
  writeFileSync(join(dir, 'src/index.ts'), 'export {}\n')
  writeFileSync(join(dir, 'node_modules/pkg/index.js'), '')
  writeFileSync(join(dir, 'coverage/report.txt'), '')
  const container = new NodeContainer({ cwd: dir })
  const fm = container.feature('fileManager') as any

  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('indexes by path relative to the cwd and applies the excludes', async () => {
    expect(container.git.isRepo).toBe(false)
    await fm.start({ exclude: ['coverage'] })
    expect([...fm.fileIds].sort()).toEqual(['README.md', 'src/index.ts'])
    expect(fm.files.get('src/index.ts')).toMatchObject({ relativePath: 'src/index.ts', absolutePath: join(dir, 'src/index.ts') })
    expect(fm.match('src/*.ts')).toEqual(['src/index.ts'])
  })

  it('a changed file updates its own entry when the watcher gives an absolute path', async () => {
    writeFileSync(join(dir, 'src/index.ts'), 'export const a = 1\n')
    await fm.updateFile(join(dir, 'src/index.ts'))
    expect([...fm.fileIds].sort()).toEqual(['README.md', 'src/index.ts'])
    expect(fm.files.get('src/index.ts').size).toBe(19)
    await fm.removeFile(join(dir, 'README.md'))
    expect([...fm.fileIds]).toEqual(['src/index.ts'])
  })
})
