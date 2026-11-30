import { describe, it, expect } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import os from 'os'
import { join } from 'path'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs'

const SOURCE = '---\ntitle: Plan\nstatus: draft\n---\n\n# Plan\n\nIntro.\n\n## Steps\n\nOld steps.\n\n## Notes\n\nKeep me.\n'

describe('contentDb.document({ path })', () => {
  const setup = () => {
    const root = join(os.tmpdir(), `luca-contentdb-filedoc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    mkdirSync(join(root, 'docs', 'plans'), { recursive: true })
    mkdirSync(join(root, 'elsewhere'), { recursive: true })
    writeFileSync(join(root, 'docs', 'plans', 'one.md'), SOURCE)
    writeFileSync(join(root, 'elsewhere', 'loose.md'), SOURCE)
    const container = new NodeContainer({ cwd: root })
    const docs = container.feature('contentDb', { rootPath: join(root, 'docs') }) as any
    return { root, docs }
  }

  it('edits a section and saves a file outside the collection', async () => {
    const { root, docs } = setup()
    try {
      const file = join(root, 'elsewhere', 'loose.md')
      const doc = await docs.document({ path: 'elsewhere/loose.md' })
      expect(doc.path).toBe(file)
      expect(doc.meta.status).toBe('draft')

      // The default (non-mutating) edit returns a new document that still saves.
      const edited = doc.replaceSectionContent('Steps', 'New steps.')
      expect(edited).not.toBe(doc)
      await edited.save()

      const written = readFileSync(file, 'utf-8')
      expect(written).toContain('New steps.')
      expect(written).not.toContain('Old steps.')
      expect(written).toContain('Keep me.')
      expect(written).toContain('title: Plan')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('saves frontmatter changes and in-place edits', async () => {
    const { root, docs } = setup()
    try {
      const file = join(root, 'elsewhere', 'loose.md')
      const doc = await docs.document({ path: file })
      doc.meta.status = 'done'
      doc.appendToSection('Notes', 'Added.', { mutate: true })
      await doc.save()

      const written = readFileSync(file, 'utf-8')
      expect(written).toContain('status: done')
      expect(written).toContain('Added.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reload() drops unsaved edits and picks up the file on disk', async () => {
    const { root, docs } = setup()
    try {
      const file = join(root, 'elsewhere', 'loose.md')
      const doc = await docs.document({ path: file })
      doc.meta.status = 'unsaved'
      writeFileSync(file, '---\ntitle: Changed\n---\n\n# Changed\n\nFresh.\n')

      await doc.reload()
      expect(doc.meta).toEqual({ title: 'Changed' })
      expect(doc.title).toBe('Changed')
      expect(doc.content).toContain('Fresh.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refreshes the loaded collection copy after a save by path', async () => {
    const { root, docs } = setup()
    try {
      await docs.load()
      expect(docs.collection.document('plans/one').content).toContain('Old steps.')

      const doc = await docs.document({ path: join(root, 'docs', 'plans', 'one.md') })
      await doc.replaceSectionContent('Steps', 'New steps.').save()

      expect(docs.collection.document('plans/one').content).toContain('New steps.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
