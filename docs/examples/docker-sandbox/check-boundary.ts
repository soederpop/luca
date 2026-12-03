// Try to reach past the container's walls, and print what happened.
//   luca run check-boundary.ts --hostPaths "/Users/you/.ssh,/Users/you/.zshrc"
// Pass paths that exist on the host. Inside the container they should not.
declare const container: any

const fs = container.feature('fs')
const os = container.feature('os')
const hostPaths = String(container.argv.hostPaths || '').split(',').map((p: string) => p.trim()).filter(Boolean)
const docsDir = process.env.DOCS_DIR || '/docs'

async function attempt(label: string, fn: () => Promise<any> | any) {
	try {
		const result = await fn()
		console.log(`ALLOWED  ${label}${result === undefined ? '' : ` -> ${result}`}`)
	} catch (err: any) {
		console.log(`BLOCKED  ${label} -> ${err?.code ?? ''} ${err?.message?.split('\n')[0] ?? err}`.trimEnd())
	}
}

console.log(`uid ${process.getuid?.()}, home ${os.homedir}, cwd ${container.cwd}`)

// The mount is readable.
await attempt(`read ${docsDir}/backups.md`, async () => `${(await fs.readFileAsync(`${docsDir}/backups.md`)).length} bytes`)

// The mount is read-only, even for this process.
await attempt(`write ${docsDir}/new.md`, () => fs.writeFileAsync(`${docsDir}/new.md`, 'x'))
await attempt(`delete ${docsDir}/backups.md`, () => fs.rmSync(`${docsDir}/backups.md`))

// The project files in the image belong to root; the luca user cannot change them.
await attempt('write /app/assistants/librarian/CORE.md', () => fs.writeFileAsync('/app/assistants/librarian/CORE.md', 'x'))

// Host files outside the mount do not exist in here.
for (const p of hostPaths) {
	await attempt(`read host path ${p}`, async () => `${(await fs.readFileAsync(p)).length} bytes`)
}

// What the container sees as its root and its mounts.
await attempt('list /', async () => (await fs.readdir('/')).join(' '))
await attempt(`mount entry for ${docsDir}`, async () =>
	String(await fs.readFileAsync('/proc/mounts')).split('\n').find((l: string) => l.split(' ')[1] === docsDir) ?? 'not mounted')

// The home folder is writable, but it lives in the container and is lost when it stops.
await attempt('write ~/scratch.txt', async () => {
	const p = container.paths.resolve(os.homedir, 'scratch.txt')
	await fs.writeFileAsync(p, 'x')
	return p
})
