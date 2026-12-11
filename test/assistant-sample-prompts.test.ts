import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { AGIContainer } from '../src/agi/container.server'
import { parseSamplePrompts, renderSamplePrompt, findPlaceholders } from '../src/agi/lib/sample-prompts'

const ABOUT = `# Researcher

Finds things out.

## Sample Prompts

### Summarize a file

Summarize {{path|README.md}} in {{count|3}} bullets.

### Compare two things

Compare {{left}} and {{right}}.
Then pick one of {{left}} or {{right}}.

\`\`\`md
### Not a title, it is inside a fence
\`\`\`

### Empty one

## Notes

### Not a sample prompt
This heading is outside the section.
`

describe('parseSamplePrompts', () => {
	it('returns each ### title under ## Sample Prompts with its body', () => {
		const prompts = parseSamplePrompts(ABOUT)
		expect(prompts.map((p) => p.title)).toEqual(['Summarize a file', 'Compare two things'])
		expect(prompts[0]!.prompt).toBe('Summarize {{path|README.md}} in {{count|3}} bullets.')
	})

	it('keeps fenced code in the body and ignores headings inside it', () => {
		const compare = parseSamplePrompts(ABOUT)[1]!
		expect(compare.prompt).toContain('### Not a title, it is inside a fence')
	})

	it('lists unique placeholders with defaults', () => {
		const [summarize, compare] = parseSamplePrompts(ABOUT)
		expect(summarize!.placeholders).toEqual([{ name: 'path', default: 'README.md' }, { name: 'count', default: '3' }])
		expect(compare!.placeholders).toEqual([{ name: 'left' }, { name: 'right' }])
	})

	it('returns an empty array without the section', () => {
		expect(parseSamplePrompts('# Hi\n\nNo prompts here.')).toEqual([])
		expect(parseSamplePrompts(undefined)).toEqual([])
	})

	it('takes a default from a later use of the same placeholder', () => {
		expect(findPlaceholders('{{a}} then {{a|x}}')).toEqual([{ name: 'a', default: 'x' }])
	})
})

describe('renderSamplePrompt', () => {
	it('fills values, falls back to defaults, and leaves unknown placeholders', () => {
		expect(renderSamplePrompt('Read {{path|README.md}} for {{who}} ({{n}})', { n: 2 })).toBe('Read README.md for {{who}} (2)')
	})
})

describe('Assistant.samplePrompts', () => {
	let container: AGIContainer
	let tmpDir: string
	let originalCwd: string

	beforeEach(() => {
		container = new AGIContainer()
		tmpDir = container.paths.resolve(container.os.tmpdir, `luca-sample-prompts-${container.utils.uuid().slice(0, 8)}`)
		container.fs.mkdirSync(`${tmpDir}/assistants/researcher`, { recursive: true })
		container.fs.writeFileSync(`${tmpDir}/assistants/researcher/CORE.md`, 'You are a researcher.')
		container.fs.writeFileSync(`${tmpDir}/assistants/researcher/ABOUT.md`, ABOUT)
		originalCwd = process.cwd()
		process.chdir(tmpDir)
		container = new AGIContainer()
		Object.defineProperty(container.os, 'homedir', { value: tmpDir, configurable: true })
	})

	afterEach(() => {
		process.chdir(originalCwd)
		container.fs.rmSync(tmpDir, { recursive: true, force: true })
	})

	it('reads them from ABOUT.md in the assistant folder', () => {
		const assistant = container.feature('assistant', { folder: `${tmpDir}/assistants/researcher` })
		expect(assistant.samplePrompts.map((p) => p.title)).toEqual(['Summarize a file', 'Compare two things'])
	})

	it('renders one by title or index', () => {
		const assistant = container.feature('assistant', { folder: `${tmpDir}/assistants/researcher` })
		expect(assistant.renderSamplePrompt('summarize a file', { path: 'docs/a.md' })).toBe('Summarize docs/a.md in 3 bullets.')
		expect(assistant.renderSamplePrompt(1, { left: 'A', right: 'B' })).toStartWith('Compare A and B.')
		expect(() => assistant.renderSamplePrompt('missing')).toThrow(/Summarize a file, Compare two things/)
	})

	it('reads them from the about option', () => {
		const assistant = container.feature('assistant', { about: '## Sample Prompts\n### Hi\nSay hi to {{name}}.' })
		expect(assistant.samplePrompts).toEqual([{ title: 'Hi', prompt: 'Say hi to {{name}}.', placeholders: [{ name: 'name' }] }])
	})

	it('appear on discovered entries', async () => {
		const manager = container.feature('assistantsManager')
		await manager.discover()
		expect(manager.get('researcher')?.samplePrompts?.map((p) => p.title)).toEqual(['Summarize a file', 'Compare two things'])
	})
})
