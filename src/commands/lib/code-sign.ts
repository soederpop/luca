import { Feature } from '../../node/feature.js'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'

/**
 * Entitlements every bun-compiled binary needs under the hardened runtime.
 *
 * The hardened runtime blocks JIT unless these allow it. Signed without them,
 * JavaScriptCore falls back to its interpreter and the binary runs about 15x
 * slower. Must stay identical to scripts/luca.entitlements (a test checks it).
 */
export const DEFAULT_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
`

/** A code signing identity found in the macOS keychain. */
export interface SigningIdentity {
	/** SHA-1 of the certificate. Unambiguous, so this is what codesign receives. */
	sha: string
	/** Full certificate name, e.g. "Developer ID Application: Jane Doe (ABCDE12345)" */
	name: string
	/** The Apple team id from the name's trailing parentheses, when present */
	teamId: string | null
	/** True for "Developer ID Application" certificates, the only kind Apple notarizes */
	developerId: boolean
}

/** How to authenticate with the Apple notary service. */
export type NotaryCredentials =
	| { kind: 'profile'; profile: string }
	| { kind: 'appleId'; appleId: string; password: string; teamId: string }

/** Result of a notarization submission. */
export interface NotarizeResult {
	/** Submission id assigned by the notary service */
	id: string
	/** Final status. Only "Accepted" resolves; anything else throws. */
	status: string
}

interface RunResult {
	exitCode: number
	stdout: string
	stderr: string
}

/**
 * Parses `security find-identity -v -p codesigning` output.
 *
 * The same certificate shows up once per keychain that holds it, so results
 * are de-duplicated by SHA.
 */
export function parseIdentities(output: string): SigningIdentity[] {
	const seen = new Map<string, SigningIdentity>()
	for (const line of output.split('\n')) {
		const match = line.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"\s*$/i)
		if (!match) continue
		const sha = match[1]!.toUpperCase()
		const name = match[2]!
		const team = name.match(/\(([A-Z0-9]{10})\)$/)
		if (!seen.has(sha)) {
			seen.set(sha, {
				sha,
				name,
				teamId: team ? team[1]! : null,
				developerId: name.startsWith('Developer ID Application:'),
			})
		}
	}
	return [...seen.values()]
}

/**
 * Signs and notarizes macOS binaries with an Apple Developer ID.
 *
 * This feature is deliberately NOT part of the container's feature set. It is
 * not in the feature barrel, so no container has it until `luca bundle` loads
 * this module for `--sign` / `--notarize`. Signing puts a real person's name on
 * a binary; it must only ever happen because a human asked for it.
 *
 * Luca never holds the keys. The certificate stays in the macOS keychain and
 * the notary password stays in a `notarytool` keychain profile (or CI env
 * vars); this feature only drives `codesign`, `notarytool` and `ditto`.
 *
 * @extends Feature
 */
export class CodeSign extends Feature {
	static override shortcut = 'features.codeSign' as const
	static override stability = 'experimental' as const
	static override category = 'dev-tools' as const
	static override stateSchema = FeatureStateSchema
	static override optionsSchema = FeatureOptionsSchema
	static { Feature.register(this, 'codeSign') }

	/**
	 * Runs an Apple command line tool and captures its output. Never throws on a
	 * non-zero exit; callers decide what a failure means.
	 *
	 * @param {string} command - The executable to run
	 * @param {string[]} args - Arguments, passed without a shell
	 * @returns {Promise<RunResult>} Exit code, stdout and stderr
	 */
	async run(command: string, args: string[]): Promise<RunResult> {
		const proc = this.container.feature('proc') as any
		const result = await proc.spawnAndCapture(command, args)
		return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
	}

	/** True when this host can sign: `codesign` and `notarytool` only exist on macOS. */
	get supported(): boolean {
		return process.platform === 'darwin'
	}

	/**
	 * Lists the valid code signing identities in the user's keychains.
	 *
	 * @returns {Promise<SigningIdentity[]>} Every valid identity, de-duplicated by SHA
	 */
	async identities(): Promise<SigningIdentity[]> {
		const result = await this.run('security', ['find-identity', '-v', '-p', 'codesigning'])
		if (result.exitCode !== 0) {
			throw new Error(`Could not list signing identities:\n${result.stderr || result.stdout}`)
		}
		return parseIdentities(result.stdout)
	}

	/**
	 * Picks the identity to sign with.
	 *
	 * With no request, the keychain must hold exactly one Developer ID
	 * Application certificate; with several, guessing would sign under the wrong
	 * name, so this throws and lists them. A request matches by SHA, by full
	 * name, or by a unique case-insensitive substring of the name.
	 *
	 * @param {string} [requested] - SHA, full name, or part of the name
	 * @returns {Promise<SigningIdentity>} The single matching identity
	 */
	async resolveIdentity(requested?: string): Promise<SigningIdentity> {
		const all = await this.identities()
		const list = (items: SigningIdentity[]) => items.map((i) => `  ${i.name}`).join('\n')

		if (requested) {
			const needle = requested.trim().toLowerCase()
			const exact = all.filter((i) => i.sha.toLowerCase() === needle || i.name.toLowerCase() === needle)
			const matches = exact.length > 0 ? exact : all.filter((i) => i.name.toLowerCase().includes(needle))
			if (matches.length === 1) return matches[0]!
			if (matches.length === 0) {
				throw new Error(`No signing identity matches "${requested}". Valid identities in your keychain:\n${list(all) || '  (none)'}`)
			}
			throw new Error(`"${requested}" matches ${matches.length} signing identities. Use the full name:\n${list(matches)}`)
		}

		const developerIds = all.filter((i) => i.developerId)
		if (developerIds.length === 1) return developerIds[0]!
		if (developerIds.length === 0) {
			throw new Error(
				'No "Developer ID Application" certificate found in your keychain.\n' +
				'Signing for distribution needs a paid Apple Developer account. Create the certificate at\n' +
				'https://developer.apple.com/account/resources/certificates and install it in Keychain Access.',
			)
		}
		throw new Error(`Found ${developerIds.length} Developer ID certificates. Choose one with --identity:\n${list(developerIds)}`)
	}

	/**
	 * Works out notary credentials from an explicit profile or the environment.
	 *
	 * Order: the given profile, then `LUCA_NOTARY_PROFILE`, then the
	 * `APPLE_ID` / `APPLE_APP_PASSWORD` / `APPLE_TEAM_ID` trio that CI uses.
	 *
	 * @param {string} [profile] - A `notarytool store-credentials` profile name
	 * @param {Record<string, string | undefined>} [env] - Environment to read, defaults to process.env
	 * @returns {NotaryCredentials} Credentials ready to pass to `notarize()`
	 */
	resolveNotaryCredentials(profile?: string, env: Record<string, string | undefined> = process.env): NotaryCredentials {
		const named = profile || env.LUCA_NOTARY_PROFILE
		if (named) return { kind: 'profile', profile: named }

		const { APPLE_ID, APPLE_APP_PASSWORD, APPLE_TEAM_ID } = env
		if (APPLE_ID && APPLE_APP_PASSWORD && APPLE_TEAM_ID) {
			return { kind: 'appleId', appleId: APPLE_ID, password: APPLE_APP_PASSWORD, teamId: APPLE_TEAM_ID }
		}

		throw new Error(
			'No notarization credentials. Store them in your keychain once:\n' +
			'  xcrun notarytool store-credentials <profile> --apple-id <you@example.com> --team-id <TEAMID>\n' +
			'then pass --notaryProfile <profile> (or set LUCA_NOTARY_PROFILE).\n' +
			'In CI, set APPLE_ID, APPLE_APP_PASSWORD and APPLE_TEAM_ID instead.',
		)
	}

	/**
	 * Fails early on credentials that Apple would reject after the build.
	 *
	 * The certificate and the notary account must belong to the same Apple team,
	 * or codesign succeeds and notarytool then rejects the upload. With env
	 * credentials the team ids are compared directly. Either way the credentials
	 * are proven with a cheap `notarytool history` call.
	 *
	 * @param {NotaryCredentials} credentials - From `resolveNotaryCredentials()`
	 * @param {SigningIdentity} identity - The identity the binary will be signed with
	 * @returns {Promise<void>}
	 */
	async checkNotaryCredentials(credentials: NotaryCredentials, identity: SigningIdentity): Promise<void> {
		if (!identity.developerId) {
			throw new Error(`Apple only notarizes binaries signed with a "Developer ID Application" certificate, not "${identity.name}".`)
		}
		if (credentials.kind === 'appleId' && identity.teamId && credentials.teamId !== identity.teamId) {
			throw new Error(
				`Team mismatch: the certificate belongs to team ${identity.teamId} but APPLE_TEAM_ID is ${credentials.teamId}. ` +
				'Apple rejects a notarization unless both are the same team.',
			)
		}
		const result = await this.run('xcrun', ['notarytool', 'history', ...this.notaryAuthArgs(credentials)])
		if (result.exitCode !== 0) {
			throw new Error(`The Apple notary service rejected these credentials:\n${(result.stderr || result.stdout).trim()}`)
		}
	}

	/**
	 * Signs a binary with the hardened runtime, a secure timestamp and
	 * entitlements, then verifies the signature.
	 *
	 * A bun-compiled binary never arrives clean: arm64 builds carry bun's ad-hoc
	 * signature, and x64 builds carry the bun runtime's own Developer ID
	 * signature, already invalid because the payload was appended after it. The
	 * old signature is always removed first.
	 *
	 * @param {string} file - Absolute path to the binary
	 * @param {object} options - Signing options
	 * @param {string} options.identity - Certificate SHA or name ("-" signs ad-hoc)
	 * @param {string} options.entitlements - Absolute path to an entitlements plist
	 * @returns {Promise<void>}
	 */
	async sign(file: string, options: { identity: string; entitlements: string }): Promise<void> {
		// Exits non-zero on a binary with no signature at all; that is fine.
		await this.run('codesign', ['--remove-signature', file])

		const args = ['--sign', options.identity, '--force', '--options', 'runtime', '--entitlements', options.entitlements]
		// Apple's timestamp server refuses ad-hoc signatures.
		if (options.identity !== '-') args.push('--timestamp')
		const signed = await this.run('codesign', [...args, file])
		if (signed.exitCode !== 0) {
			throw new Error(`codesign failed for ${file}:\n${(signed.stderr || signed.stdout).trim()}`)
		}

		const verified = await this.run('codesign', ['--verify', '--strict', '--verbose=2', file])
		if (verified.exitCode !== 0) {
			throw new Error(`Signature did not verify for ${file}:\n${(verified.stderr || verified.stdout).trim()}`)
		}
	}

	/**
	 * Writes the default entitlements plist into a directory and returns its path.
	 *
	 * @param {string} dir - Absolute directory to write into
	 * @returns {string} Absolute path of the written plist
	 */
	writeDefaultEntitlements(dir: string): string {
		const fs = this.container.feature('fs') as any
		const path = this.container.paths.resolve(dir, 'entitlements.plist')
		fs.writeFile(path, DEFAULT_ENTITLEMENTS)
		return path
	}

	/**
	 * Submits a signed binary to the Apple notary service and waits for the verdict.
	 *
	 * The binary is zipped only as a submission vehicle; the zip is removed
	 * afterwards. A bare executable cannot carry a stapled ticket (only .app,
	 * .dmg and .pkg can), so Gatekeeper looks the ticket up online on first run.
	 *
	 * @param {string} file - Absolute path to the signed binary
	 * @param {NotaryCredentials} credentials - From `resolveNotaryCredentials()`
	 * @returns {Promise<NotarizeResult>} The accepted submission
	 */
	async notarize(file: string, credentials: NotaryCredentials): Promise<NotarizeResult> {
		const fs = this.container.feature('fs') as any
		const zip = `${file}.notarize.zip`

		try {
			const zipped = await this.run('ditto', ['-c', '-k', '--keepParent', file, zip])
			if (zipped.exitCode !== 0) {
				throw new Error(`Could not zip ${file} for notarization:\n${zipped.stderr.trim()}`)
			}

			const auth = this.notaryAuthArgs(credentials)
			const submitted = await this.run('xcrun', ['notarytool', 'submit', zip, ...auth, '--wait', '--output-format', 'json'])

			let id = ''
			let status = ''
			try {
				const parsed = JSON.parse(submitted.stdout)
				id = String(parsed.id ?? '')
				status = String(parsed.status ?? '')
			} catch {
				// notarytool prints plain text when it fails before reaching Apple
			}

			if (status === 'Accepted') return { id, status }

			let detail = (submitted.stderr || submitted.stdout).trim()
			if (id) {
				// The log names the exact reason (unsigned nested code, no hardened runtime, ...).
				const log = await this.run('xcrun', ['notarytool', 'log', id, ...auth])
				if (log.exitCode === 0 && log.stdout.trim()) detail = log.stdout.trim()
			}
			throw new Error(`Notarization ${status ? `ended as "${status}"` : 'failed'} for ${file}:\n${detail}`)
		} finally {
			if (fs.existsSync(zip)) fs.rmSync(zip, { force: true })
		}
	}

	/**
	 * Builds the notarytool authentication arguments.
	 *
	 * notarytool only takes the app-specific password as an argument, so the env
	 * path exposes it to `ps` for the length of the call. Prefer a keychain
	 * profile on a shared machine.
	 */
	private notaryAuthArgs(credentials: NotaryCredentials): string[] {
		if (credentials.kind === 'profile') return ['--keychain-profile', credentials.profile]
		return ['--apple-id', credentials.appleId, '--password', credentials.password, '--team-id', credentials.teamId]
	}
}

export default CodeSign
