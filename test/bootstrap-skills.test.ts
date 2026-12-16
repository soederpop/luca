import { describe, it, expect } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// The skills beside luca-framework. Their links are written for the installed
// layout, so each one is mapped back to the file it is installed from.

const REPO = join(import.meta.dir, '..')
const SKILLS = join(REPO, 'docs/bootstrap/skills')

const INSTALLED_FROM: Array<[string, string]> = [
  ['references/live-todo-board/', 'docs/examples/live-todo-board/'],
  ['../luca-framework/references/tutorials/', 'docs/tutorials/'],
  ['../luca-framework/references/examples/', 'docs/examples/'],
]

for (const name of readdirSync(SKILLS)) {
  describe(`skill ${name}`, () => {
    const text = readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8')

    it('names itself after its folder and says when to use it', () => {
      const [, frontmatter] = text.match(/^---\n([\s\S]*?)\n---\n/)!
      expect(frontmatter).toContain(`name: ${name}\n`)
      const description = frontmatter!.match(/^description: (.+)$/m)![1]!
      expect(description).toContain('Use when')
      expect(description.length).toBeLessThan(1024)
    })

    it('links only to files that exist', () => {
      const links = [...text.matchAll(/\]\(([^)#]+)[^)]*\)/g)].map((match) => match[1]!).filter((link) => !link.startsWith('http'))
      expect(links.length).toBeGreaterThan(0)
      const broken = links.filter((link) => {
        const from = INSTALLED_FROM.find(([installed]) => link.startsWith(installed))
        return !from || !existsSync(join(REPO, link.replace(from[0], from[1])))
      })
      expect(broken).toEqual([])
    })
  })
}
