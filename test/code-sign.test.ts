import { describe, expect, it, spyOn } from 'bun:test'
import { readFileSync, mkdtempSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import container from '../src/agi'
import { CodeSign, DEFAULT_ENTITLEMENTS, parseIdentities } from '../src/commands/lib/code-sign'

const REPO = join(import.meta.dir, '..')

const KEYCHAIN = `
  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Jane Doe (ABCDE12345)"
  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Apple Development: jane@example.com (ZZZZZ99999)"
  3) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Jane Doe (ABCDE12345)"
     3 valid identities found
`

const TWO_DEVELOPER_IDS = `
  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Jane Doe (ABCDE12345)"
  2) CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC "Developer ID Application: John Roe (FGHIJ67890)"
     2 valid identities found
`

type Call = { command: string; args: string[] }

/** A codeSign instance whose Apple tools are replaced by a scripted responder. */
function fakeCodeSign(respond: (call: Call) => { exitCode?: number; stdout?: string; stderr?: string } | void) {
	const codeSign = container.feature('codeSign' as any, { cached: false } as any) as unknown as CodeSign
	const calls: Call[] = []
	spyOn(codeSign, 'run').mockImplementation(async (command: string, args: string[]) => {
		calls.push({ command, args })
		const result = respond({ command, args }) ?? {}
		return { exitCode: result.exitCode ?? 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
	})
	return { codeSign, calls }
}

describe('codeSign feature', () => {
	it('is not part of the container until luca bundle loads it', () => {
		// A fresh process that loads every built-in command but never imports
		// code-sign.ts must not know the feature.
		const probe = Bun.spawnSync({
			cmd: ['bun', '-e', `
				import container from './src/agi'
				import './src/commands/index'
				console.log(JSON.stringify(container.features.has('codeSign')))
			`],
			cwd: REPO,
			stdout: 'pipe',
			stderr: 'pipe',
		})
		expect(probe.stdout.toString().trim().split('\n').pop()).toBe('false')

		const barrel = readFileSync(join(REPO, 'src/node/features.generated.ts'), 'utf8')
		expect(barrel).not.toContain('code-sign')
	})

	it('ships the same entitlements the release workflow signs luca with', () => {
		expect(DEFAULT_ENTITLEMENTS).toBe(readFileSync(join(REPO, 'scripts/luca.entitlements'), 'utf8'))
	})

	it('parses keychain identities and de-duplicates by SHA', () => {
		const identities = parseIdentities(KEYCHAIN)
		expect(identities).toHaveLength(2)
		expect(identities[0]).toEqual({
			sha: 'A'.repeat(40),
			name: 'Developer ID Application: Jane Doe (ABCDE12345)',
			teamId: 'ABCDE12345',
			developerId: true,
		})
		expect(identities[1]!.developerId).toBe(false)
	})

	it('defaults to the only Developer ID certificate', async () => {
		const { codeSign } = fakeCodeSign(() => ({ stdout: KEYCHAIN }))
		const identity = await codeSign.resolveIdentity()
		expect(identity.name).toBe('Developer ID Application: Jane Doe (ABCDE12345)')
	})

	it('refuses to guess between several Developer ID certificates', async () => {
		const { codeSign } = fakeCodeSign(() => ({ stdout: TWO_DEVELOPER_IDS }))
		let message = ''
		try { await codeSign.resolveIdentity() } catch (err: any) { message = err.message }
		expect(message).toContain('Choose one with --identity')
		expect(message).toContain('Jane Doe')
		expect(message).toContain('John Roe')
	})

	it('matches a requested identity by SHA or by part of the name', async () => {
		const { codeSign } = fakeCodeSign(() => ({ stdout: TWO_DEVELOPER_IDS }))
		expect((await codeSign.resolveIdentity('john roe')).teamId).toBe('FGHIJ67890')
		expect((await codeSign.resolveIdentity('c'.repeat(40))).teamId).toBe('FGHIJ67890')

		let message = ''
		try { await codeSign.resolveIdentity('Developer ID') } catch (err: any) { message = err.message }
		expect(message).toContain('matches 2 signing identities')

		message = ''
		try { await codeSign.resolveIdentity('nobody') } catch (err: any) { message = err.message }
		expect(message).toContain('No signing identity matches "nobody"')
	})

	it('explains how to get a certificate when the keychain has none', async () => {
		const { codeSign } = fakeCodeSign(() => ({ stdout: '     0 valid identities found\n' }))
		let message = ''
		try { await codeSign.resolveIdentity() } catch (err: any) { message = err.message }
		expect(message).toContain('No "Developer ID Application" certificate')
	})

	it('resolves notary credentials: profile, then env profile, then the CI trio', () => {
		const { codeSign } = fakeCodeSign(() => {})
		expect(codeSign.resolveNotaryCredentials('mine', {})).toEqual({ kind: 'profile', profile: 'mine' })
		expect(codeSign.resolveNotaryCredentials('', { LUCA_NOTARY_PROFILE: 'env' })).toEqual({ kind: 'profile', profile: 'env' })
		expect(codeSign.resolveNotaryCredentials('', { APPLE_ID: 'a@b.c', APPLE_APP_PASSWORD: 'pw', APPLE_TEAM_ID: 'ABCDE12345' }))
			.toEqual({ kind: 'appleId', appleId: 'a@b.c', password: 'pw', teamId: 'ABCDE12345' })
		expect(() => codeSign.resolveNotaryCredentials('', { APPLE_ID: 'a@b.c' })).toThrow('store-credentials')
	})

	it('catches a certificate / notary team mismatch before any upload', async () => {
		const { codeSign, calls } = fakeCodeSign(() => {})
		const identity = parseIdentities(KEYCHAIN)[0]!
		let message = ''
		try {
			await codeSign.checkNotaryCredentials({ kind: 'appleId', appleId: 'a@b.c', password: 'pw', teamId: 'OTHER00000' }, identity)
		} catch (err: any) { message = err.message }
		expect(message).toContain('Team mismatch')
		expect(calls).toHaveLength(0)
	})

	it('will not notarize with a non Developer ID certificate', async () => {
		const { codeSign } = fakeCodeSign(() => {})
		const development = parseIdentities(KEYCHAIN)[1]!
		let message = ''
		try { await codeSign.checkNotaryCredentials({ kind: 'profile', profile: 'mine' }, development) } catch (err: any) { message = err.message }
		expect(message).toContain('only notarizes binaries signed with a "Developer ID Application"')
	})

	it('proves notary credentials with notarytool history', async () => {
		const identity = parseIdentities(KEYCHAIN)[0]!
		const ok = fakeCodeSign(() => {})
		await ok.codeSign.checkNotaryCredentials({ kind: 'profile', profile: 'mine' }, identity)
		expect(ok.calls[0]).toEqual({ command: 'xcrun', args: ['notarytool', 'history', '--keychain-profile', 'mine'] })

		const bad = fakeCodeSign(() => ({ exitCode: 1, stderr: 'Error: HTTP status code: 401. Invalid credentials.' }))
		let message = ''
		try { await bad.codeSign.checkNotaryCredentials({ kind: 'profile', profile: 'mine' }, identity) } catch (err: any) { message = err.message }
		expect(message).toContain('rejected these credentials')
		expect(message).toContain('401')
	})

	it('signs with the hardened runtime, a timestamp and entitlements, then verifies', async () => {
		const { codeSign, calls } = fakeCodeSign(({ args }) => (args[0] === '--remove-signature' ? { exitCode: 1 } : {}))
		await codeSign.sign('/tmp/app', { identity: 'A'.repeat(40), entitlements: '/tmp/e.plist' })

		expect(calls.map((c) => c.args[0])).toEqual(['--remove-signature', '--sign', '--verify'])
		expect(calls[1]!.args).toEqual([
			'--sign', 'A'.repeat(40), '--force', '--options', 'runtime', '--entitlements', '/tmp/e.plist', '--timestamp', '/tmp/app',
		])
	})

	it('reports a codesign failure with its output', async () => {
		const { codeSign } = fakeCodeSign(({ args }) => (args[0] === '--sign' ? { exitCode: 1, stderr: 'errSecInternalComponent' } : {}))
		let message = ''
		try { await codeSign.sign('/tmp/app', { identity: 'x', entitlements: '/tmp/e.plist' }) } catch (err: any) { message = err.message }
		expect(message).toContain('codesign failed')
		expect(message).toContain('errSecInternalComponent')
	})

	it('writes the default entitlements plist', () => {
		const { codeSign } = fakeCodeSign(() => {})
		const dir = mkdtempSync(join(tmpdir(), 'luca-codesign-'))
		const path = codeSign.writeDefaultEntitlements(dir)
		expect(readFileSync(path, 'utf8')).toBe(DEFAULT_ENTITLEMENTS)
	})

	it('notarizes: zips, submits, waits, and cleans up the zip', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'luca-codesign-'))
		const file = join(dir, 'app')
		const { codeSign, calls } = fakeCodeSign(({ command, args }) => {
			if (command === 'ditto') { writeFileSync(args[args.length - 1]!, 'zip'); return {} }
			if (args[1] === 'submit') return { stdout: JSON.stringify({ id: 'sub-1', status: 'Accepted' }) }
		})

		const result = await codeSign.notarize(file, { kind: 'profile', profile: 'mine' })
		expect(result).toEqual({ id: 'sub-1', status: 'Accepted' })
		expect(calls[1]!.args).toEqual([
			'notarytool', 'submit', `${file}.notarize.zip`, '--keychain-profile', 'mine', '--wait', '--output-format', 'json',
		])
		expect(existsSync(`${file}.notarize.zip`)).toBe(false)
	})

	it('surfaces the notary log when Apple rejects the binary', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'luca-codesign-'))
		const file = join(dir, 'app')
		const { codeSign } = fakeCodeSign(({ command, args }) => {
			if (command === 'ditto') { writeFileSync(args[args.length - 1]!, 'zip'); return {} }
			if (args[1] === 'submit') return { stdout: JSON.stringify({ id: 'sub-2', status: 'Invalid' }) }
			if (args[1] === 'log') return { stdout: '{"issues":[{"message":"The executable does not have the hardened runtime enabled."}]}' }
		})

		let message = ''
		try { await codeSign.notarize(file, { kind: 'profile', profile: 'mine' }) } catch (err: any) { message = err.message }
		expect(message).toContain('ended as "Invalid"')
		expect(message).toContain('hardened runtime')
		expect(existsSync(`${file}.notarize.zip`)).toBe(false)
	})
})
