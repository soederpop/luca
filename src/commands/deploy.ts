import { z } from 'zod'
import { commands } from '../command.js'
import { CommandOptionsSchema } from '../schemas/base.js'
import type { ContainerContext } from '../container.js'

declare module '../command.js' {
	interface AvailableCommands {
		deploy: ReturnType<typeof commands.registerHandler>
	}
}

export const argsSchema = CommandOptionsSchema.extend({
	workerName: z.string().optional().describe('Worker name, and the first label of its workers.dev URL. Default: the name in luca.deploy.yml, then luca.yml or package.json, then the folder name'),
	staticDir: z.string().optional().describe('Folder of static files to serve. Default: public/'),
	endpointsDir: z.string().optional().describe('Folder of endpoint files. Default: endpoints/ or src/endpoints/'),
	dryRun: z.boolean().default(false).describe('Build the Worker and print what would be deployed. Sends nothing to Cloudflare'),
	out: z.string().optional().describe('Also write the built Worker to this folder, with a wrangler.jsonc, so you can inspect it'),
	preview: z.boolean().default(false).describe('Run the built Worker on this machine with `wrangler dev` and deploy nothing. Needs wrangler'),
	port: z.number().default(8787).describe('Port for --preview'),
})

/**
 * Put the project in the current folder on Cloudflare.
 */
export default async function deploy(options: z.infer<typeof argsSchema>, context: ContainerContext) {
	const container = context.container as any
	const cloudflare = container.feature('cloudflare')
	const { paths } = container

	cloudflare.on('progress', (message: string) => console.log(`  ${message}`))

	console.log(`Building ${paths.basename(container.cwd)} for Cloudflare...`)
	let build: any
	try {
		build = await cloudflare.buildWorker({ name: options.workerName, staticDir: options.staticDir, endpointsDir: options.endpointsDir })
	} catch (error: any) {
		console.error(`\n${error.message}`)
		process.exit(1)
	}

	console.log(`\nWorker: ${build.name}`)
	if (build.assetsDirectory) console.log(`Static files: ${paths.relative(build.cwd, build.assetsDirectory) || '.'} (${cloudflare.listAssetFiles(build.assetsDirectory).length} files)`)
	if (build.endpoints.length) {
		console.log(`Endpoints:`)
		for (const endpoint of build.endpoints) console.log(`  ${endpoint.path.padEnd(28)} ${endpoint.file}`)
	}
	if (build.assistants.length) {
		console.log(`Assistants:`)
		for (const folder of build.assistants) console.log(`  /api/assistants/${paths.basename(folder)}/ask   ${folder}`)
		const database = cloudflare.databaseNameFor(build)
		console.log(database ? `History: D1 database "${database}"` : `History: memory only (database: false). It is lost when Cloudflare recycles the Worker.`)
	}
	const size = build.modules.reduce((total: number, module: any) => total + module.content.length, 0)
	console.log(`Code: ${build.modules.length} module${build.modules.length === 1 ? '' : 's'}, ${(size / 1024 / 1024).toFixed(2)} MB${build.usesRuntime ? '' : ' (static only, no luca runtime)'}`)
	const secrets = cloudflare.secretsFor(build)
	if (secrets.length) {
		const set = secrets.filter((secret: any) => secret.value).map((secret: any) => secret.name)
		const unset = secrets.filter((secret: any) => !secret.value).map((secret: any) => secret.name + (secret.optional ? '' : ' (required)'))
		console.log(`Secrets from this shell: ${set.length ? set.join(', ') : 'none'}${unset.length ? `. Not set: ${unset.join(', ')}` : ''}`)
	}
	for (const warning of build.warnings) console.warn(`Warning: ${warning}`)

	if (options.out || options.preview) {
		const dir = cloudflare.writeWorkerProject(build, options.out || '.luca/worker-preview')
		console.log(`\nWrote the built Worker to ${dir}`)
		if (options.preview) return preview(container, dir, options.port)
	}

	if (options.dryRun) {
		console.log(`\nDry run: nothing was sent to Cloudflare.`)
		return
	}

	if (!cloudflare.hasToken) {
		console.error(`\nNo Cloudflare API token found.`)
		console.error(`1. Create one at https://dash.cloudflare.com/profile/api-tokens with the "Edit Cloudflare Workers" template.`)
		if (build.assistants.length) console.error(`   Add the permission D1: Edit, because this project has assistants.`)
		console.error(`2. export CLOUDFLARE_API_TOKEN=<the token>`)
		console.error(`3. Run luca deploy again.`)
		process.exit(1)
	}

	console.log(`\nDeploying...`)
	try {
		const result = await cloudflare.deploy({ name: options.workerName, staticDir: options.staticDir, endpointsDir: options.endpointsDir })
		if (result.assets) console.log(`  ${result.assets.uploaded} of ${result.assets.files} static files were new`)
		if (result.database) console.log(`  D1 database "${result.database.name}" ${result.database.created ? 'created' : 'reused'}`)
		if (result.url) console.log(`\nLive at ${result.url}`)
		else console.log(`\nDeployed "${result.name}", but it has no public URL yet. ${result.urlHint || ''}`)
	} catch (error: any) {
		console.error(`\nDeploy failed: ${error.message}`)
		process.exit(1)
	}
}

/** Run the built Worker with wrangler's local runtime until the user stops it. */
async function preview(container: any, dir: string, port: number) {
	const proc = container.feature('proc')
	let command = 'wrangler'
	let prefix: string[] = []
	const found = await proc.spawnAndCapture('wrangler', ['--version']).catch(() => null)
	if (!found || found.exitCode !== 0 || !found.stdout) {
		command = 'bunx'
		prefix = ['wrangler']
	}

	console.log(`\nStarting the local Workers runtime on http://localhost:${port} (Ctrl+C to stop)\n`)
	const child = proc.spawn(command, [...prefix, 'dev', '--port', String(port), '--local'], { cwd: dir, stdout: 'inherit', stderr: 'inherit' })
	child.on('error', (error: Error) => {
		console.error(`Could not start wrangler: ${error.message}. Install it with: bun add -g wrangler`)
		process.exit(1)
	})
	child.on('exit', (code: number | null) => process.exit(code ?? 0))
	await container.runUntilShutdown(async () => { try { child.kill() } catch {} })
}

commands.registerHandler('deploy', {
	description: 'Deploy this project to Cloudflare: public/ as a static site, endpoints/ as routes, assistants/ as edge assistants',
	argsSchema,
	handler: deploy,
})
