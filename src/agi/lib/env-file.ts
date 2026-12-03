/**
 * The project's `.env`: where a secret's value goes. Config files name the
 * variable (`apiKeyEnv`) and never hold the value, so a config file can be
 * read, printed or shared without leaking a key.
 */

/** The names set in a `.env` text. Values are not kept. Pure. */
export function envNames(text: string | null): string[] {
	if (!text) return []
	const out: string[] = []
	for (const line of text.split('\n')) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
		if (m && m[2]!.trim().replace(/^(['"])\1$/, '') !== '') out.push(m[1]!)
	}
	return out
}

/** A `.env` text with `name` set to `value`: its line replaced, or a new line at the end. Pure. */
export function setEnvValue(text: string | null, name: string, value: string): string {
	const line = `${name}=${/[\s#"'$`\\]/.test(value) ? JSON.stringify(value) : value}`
	const lines = (text ?? '').split('\n')
	const at = lines.findIndex((l) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(l))
	if (at >= 0) {
		lines[at] = line
		return lines.join('\n')
	}
	const body = (text ?? '').replace(/\n+$/, '')
	return (body ? body + '\n' : '') + line + '\n'
}

/** The variable that holds a provider's key when the provider names none: `my-box` gives `MY_BOX_API_KEY`. Pure. */
export function envNameFor(id: string): string {
	const stem = String(id).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
	return `${/^[0-9]/.test(stem) ? 'PROVIDER_' : ''}${stem || 'PROVIDER'}_API_KEY`
}

/**
 * Put a secret in the project's `.env` (readable by this user only) and in
 * this process's environment, so it works at once. Returns the file's path.
 */
export async function saveProjectKey(container: any, name: string, value: string): Promise<string> {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${name || 'That'} is not a name an environment variable can have`)
	const secret = String(value ?? '').trim()
	if (!secret || /[\r\n]/.test(secret)) throw new Error('The key must be one line')
	const fs = container.feature('fs')
	const path = container.paths.resolve('.env')
	const text = fs.exists(path) ? String(fs.readFile(path, 'utf8')) : null
	fs.writeFileSync(path, setEnvValue(text, name, secret), { mode: 0o600 })
	// writeFileSync's mode only applies to a new file.
	await container.feature('proc').spawnAndCapture('chmod', ['600', path])
	process.env[name] = secret
	return path
}
