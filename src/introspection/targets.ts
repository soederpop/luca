/**
 * What `luca introspect` scans inside this repo, one entry per runtime.
 *
 * A helper in a folder that is not listed here still registers and runs, but
 * `luca describe` has no docs for it. `test/introspection-targets.test.ts`
 * fails when a registered helper is outside these sources.
 */
export type IntrospectionTarget = { name: 'node' | 'web' | 'agi'; src: string[]; outputPath: string }

const NODE_HELPERS = ['src/node/features', 'src/clients', 'src/servers']
const NODE_CONTAINER = ['src/container.ts', 'src/node/container.ts']

export const introspectionTargets: IntrospectionTarget[] = [
	{
		name: 'node',
		src: [...NODE_HELPERS, ...NODE_CONTAINER],
		outputPath: 'src/introspection/generated.node.ts',
	},
	{
		name: 'web',
		src: ['src/web/features', 'src/clients/speech-to-text.ts', 'src/clients/text-to-speech.ts', 'src/container.ts', 'src/web/container.ts'],
		outputPath: 'src/introspection/generated.web.ts',
	},
	{
		// The container the CLI runs on, so the helpers that CLI commands register belong here too.
		name: 'agi',
		src: [...NODE_HELPERS, 'src/agi/features', 'src/workbench', 'src/commands/lib', ...NODE_CONTAINER, 'src/agi/container.server.ts'],
		outputPath: 'src/introspection/generated.agi.ts',
	},
]
