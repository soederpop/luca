import { describe, it, expect } from 'bun:test'
import { NodeContainer } from '../src/node/container'

/**
 * In dev, a project whose node_modules holds luca loads its own helpers with
 * native import(). Folders outside the project (like ~/.luca/commands) must
 * still go through the VM: a native import there resolves bare specifiers
 * such as 'zod' from that folder's ancestors, which don't have them.
 */
describe('helpers native import is scoped to the project root', () => {
	it('loads a command outside rootDir that imports zod', async () => {
		// A project root with luca in node_modules turns native import on. Made
		// here, because this checkout only has that link where someone added it
		// by hand: CI's fresh install does not.
		const probe = new NodeContainer({ cwd: process.cwd() })
		const root = probe.paths.resolve(probe.feature('os').tmpdir, `luca-native-root-${probe.utils.uuid().slice(0, 8)}`)
		probe.fs.mkdirSync(probe.paths.resolve(root, 'node_modules', 'luca'), { recursive: true })
		const container = new NodeContainer({ cwd: root })
		const helpers = container.feature('helpers') as any
		expect(helpers.useNativeImport).toBe(true)

		const dir = container.paths.resolve(container.feature('os').tmpdir, `luca-global-cmds-${container.utils.uuid().slice(0, 8)}`)
		container.fs.mkdirSync(dir, { recursive: true })
		container.fs.writeFileSync(
			`${dir}/zod-user.ts`,
			[
				"import { z } from 'zod'",
				"export const description = 'uses zod from outside the project'",
				"export const argsSchema = z.object({ name: z.string().default('x') })",
				'export default async function run() { return "ok" }',
			].join('\n'),
		)

		try {
			expect(helpers.shouldNativeImport(dir)).toBe(false)
			expect(helpers.shouldNativeImport(container.paths.resolve(root, 'commands'))).toBe(true)

			const names = await helpers.discover('commands', { directory: dir })
			expect(names).toContain('zod-user')
		} finally {
			container.fs.rmSync(dir, { recursive: true, force: true })
			container.fs.rmSync(root, { recursive: true, force: true })
		}
	})

	it('does not treat a sibling folder sharing the root prefix as inside it', () => {
		const container = new NodeContainer({ cwd: process.cwd() })
		const helpers = container.feature('helpers') as any
		expect(helpers.shouldNativeImport(`${process.cwd()}-sibling/commands`)).toBe(false)
	})
})
