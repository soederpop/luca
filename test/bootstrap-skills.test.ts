import { describe, it, expect } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import { bundledSkills } from '../src/bootstrap/skills'

// The skills beside luca-framework. Their links are written for the installed
// layout, so each one is checked against the files `luca bootstrap` writes.

const SKILLS = join(import.meta.dir, '..', 'docs/bootstrap/skills')

const installed: Record<string, string> = {}
for (const [skill, files] of Object.entries(bundledSkills())) {
  for (const [file, content] of Object.entries(files)) installed[`${skill}/${file}`] = content
}

for (const name of readdirSync(SKILLS)) {
  describe(`skill ${name}`, () => {
    const text = installed[`${name}/SKILL.md`]!

    it('is written by luca bootstrap', () => {
      expect(text).toBeDefined()
    })

    it('names itself after its folder and says when to use it', () => {
      const [, frontmatter] = text.match(/^---\n([\s\S]*?)\n---\n/)!
      expect(frontmatter).toContain(`name: ${name}\n`)
      const description = frontmatter!.match(/^description: (.+)$/m)![1]!
      expect(description).toContain('Use when')
      expect(description.length).toBeLessThan(1024)
    })

    it('links only to files that are installed with it', () => {
      const links = [...text.matchAll(/\]\(([^)#]+)[^)]*\)/g)].map((match) => match[1]!).filter((link) => !link.startsWith('http'))
      expect(links.length).toBeGreaterThan(0)
      const broken = links.filter((link) => !(posix.join(name, link) in installed))
      expect(broken).toEqual([])
    })

    it('ships no installs, build output or local data', () => {
      const junk = Object.keys(installed).filter((file) => file.startsWith(`${name}/`) && /node_modules|\/data\/|public\/react\/|bun\.lock/.test(file))
      expect(junk).toEqual([])
    })
  })
}
