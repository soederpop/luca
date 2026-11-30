import { describe, it, expect } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import os from 'os'
import vm from 'vm'
import { readFileSync } from 'fs'
import { join } from 'path'

const container = new NodeContainer()
const cachePath = join(os.tmpdir(), `luca-disk-cache-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
const cache = container.feature('diskCache', { path: cachePath })

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms))

describe('diskCache TTL', () => {
  it('stores and reads a value without ttl as before', async () => {
    await cache.set('plain', 'hello')
    expect(await cache.get('plain')).toBe('hello')
    expect(await cache.has('plain')).toBe(true)
  })

  it('preserves user meta alongside ttl', async () => {
    await cache.set('with-meta', 'v', { ttl: 60, kind: 'test' })
    const info = await cache.cache.get.info('with-meta')
    expect(info.metadata.kind).toBe('test')
    expect(typeof info.metadata.expiresAt).toBe('number')
    expect(info.metadata.ttl).toBeUndefined()
  })

  it('returns the value before the ttl elapses', async () => {
    await cache.set('fresh', 'still here', { ttl: 60 })
    expect(await cache.get('fresh')).toBe('still here')
  })

  it('treats an expired entry as a cache miss on get()', async () => {
    await cache.set('expiring', 'gone soon', { ttl: 0.05 })
    expect(await cache.get('expiring')).toBe('gone soon')
    await sleep(80)
    await expect(cache.get('expiring')).rejects.toThrow()
  })

  it('has() returns false for an expired entry', async () => {
    await cache.set('expiring-has', 'x', { ttl: 0.05 })
    expect(await cache.has('expiring-has')).toBe(true)
    await sleep(80)
    expect(await cache.has('expiring-has')).toBe(false)
  })

  it('applies the feature-level ttl default', async () => {
    const ttlCache = container.feature('diskCache', {
      path: join(cachePath, 'ttl-default'),
      ttl: 0.05,
    })
    await ttlCache.set('auto-expire', 'x')
    expect(await ttlCache.get('auto-expire')).toBe('x')
    await sleep(80)
    expect(await ttlCache.has('auto-expire')).toBe(false)
  })

  it('per-set ttl overrides the feature-level default', async () => {
    const ttlCache = container.feature('diskCache', {
      path: join(cachePath, 'ttl-override'),
      ttl: 0.05,
    })
    await ttlCache.set('long-lived', 'x', { ttl: 60 })
    await sleep(80)
    expect(await ttlCache.get('long-lived')).toBe('x')
  })
})

describe('diskCache JSON round-trip', () => {
  it('setJson/getJson round-trips an object', async () => {
    await cache.setJson('json-obj', { count: 42, nested: { ok: true } })
    expect(await cache.getJson('json-obj')).toEqual({ count: 42, nested: { ok: true } })
  })

  it('round-trips non-object JSON values', async () => {
    await cache.setJson('json-str', 'plain string')
    expect(await cache.getJson('json-str')).toBe('plain string')

    await cache.setJson('json-num', 7)
    expect(await cache.getJson('json-num')).toBe(7)

    await cache.setJson('json-null', null)
    expect(await cache.getJson('json-null')).toBeNull()

    await cache.setJson('json-arr', [1, 2, 3])
    expect(await cache.getJson('json-arr')).toEqual([1, 2, 3])
  })

  it('getJson rejects on a cache miss like get()', async () => {
    await expect(cache.getJson('json-missing')).rejects.toThrow()
  })

  it('getJson throws descriptively on non-JSON content', async () => {
    await cache.set('json-invalid', 'not json {')
    await expect(cache.getJson('json-invalid')).rejects.toThrow(/not valid JSON/)
  })

  it('setJson honors ttl meta', async () => {
    await cache.setJson('json-ttl', { a: 1 }, { ttl: 0.05 })
    expect(await cache.getJson('json-ttl')).toEqual({ a: 1 })
    await sleep(80)
    expect(await cache.has('json-ttl')).toBe(false)
  })

  it('ensureJson seeds only when the key is missing', async () => {
    await cache.ensureJson('json-ensure', { seeded: true })
    expect(await cache.getJson('json-ensure')).toEqual({ seeded: true })

    await cache.ensureJson('json-ensure', { seeded: false })
    expect(await cache.getJson('json-ensure')).toEqual({ seeded: true })
  })
})

describe('diskCache binary round-trip', () => {
  // Not valid UTF-8 anywhere: a lone continuation byte, an overlong lead, a
  // truncated sequence and a NUL. toString() would replace these with U+FFFD.
  const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x80, 0xc3, 0x28, 0x00, 0xe2, 0x82, 0xf8, 0x88])
  const everyByte = Buffer.from(Array.from({ length: 256 }, (_, i) => i))

  it('returns a Buffer with identical bytes for a Buffer', async () => {
    await cache.set('bin-buffer', everyByte)
    const out = await cache.get('bin-buffer')
    expect(Buffer.isBuffer(out)).toBe(true)
    expect(out.equals(everyByte)).toBe(true)
  })

  it('keeps bytes that are invalid UTF-8', async () => {
    // Guard the fixture: a string round trip really does damage these bytes.
    expect(Buffer.from(invalidUtf8.toString()).equals(invalidUtf8)).toBe(false)

    await cache.set('bin-invalid-utf8', invalidUtf8)
    const out = await cache.get('bin-invalid-utf8')
    expect(Buffer.isBuffer(out)).toBe(true)
    expect([...out]).toEqual([...invalidUtf8])
  })

  it('writes the raw bytes to disk, not JSON or base64', async () => {
    await cache.set('bin-raw', invalidUtf8)
    const entry = await cache.cache.get('bin-raw')
    expect(entry.data.equals(invalidUtf8)).toBe(true)
  })

  it('accepts a Uint8Array view and stores only the bytes it covers', async () => {
    const backing = new Uint8Array([9, 9, 0xff, 0x00, 0x80, 9, 9])
    const view = backing.subarray(2, 5)
    await cache.set('bin-u8', view)
    const out = await cache.get('bin-u8')
    expect(Buffer.isBuffer(out)).toBe(true)
    expect([...out]).toEqual([0xff, 0x00, 0x80])
  })

  it('accepts an ArrayBuffer', async () => {
    await cache.set('bin-arraybuffer', new Uint8Array([1, 0xff, 2]).buffer)
    expect([...(await cache.get('bin-arraybuffer'))]).toEqual([1, 0xff, 2])
  })

  it('accepts bytes made in another realm, as code under luca eval is', async () => {
    const foreign = vm.runInNewContext('new Uint8Array([0xde, 0xad, 0xbe, 0xef])')
    expect(foreign instanceof Uint8Array).toBe(false)
    await cache.set('bin-foreign', foreign)
    expect([...(await cache.get('bin-foreign'))]).toEqual([0xde, 0xad, 0xbe, 0xef])
  })

  it('round-trips an empty Buffer', async () => {
    await cache.set('bin-empty', Buffer.alloc(0))
    const out = await cache.get('bin-empty')
    expect(Buffer.isBuffer(out)).toBe(true)
    expect(out.length).toBe(0)
  })

  it('keeps user meta and ttl on a binary entry', async () => {
    await cache.set('bin-meta', everyByte, { ttl: 60, type: 'image' })
    const info = await cache.cache.get.info('bin-meta')
    expect(info.metadata.type).toBe('image')
    expect(typeof info.metadata.expiresAt).toBe('number')
    expect(info.metadata.ttl).toBeUndefined()
    expect((await cache.get('bin-meta')).equals(everyByte)).toBe(true)
  })

  it('expires a binary entry by meta.ttl like a string entry', async () => {
    await cache.set('bin-expiring', invalidUtf8, { ttl: 0.05 })
    expect((await cache.get('bin-expiring')).equals(invalidUtf8)).toBe(true)
    expect(await cache.has('bin-expiring')).toBe(true)
    await sleep(80)
    expect(await cache.has('bin-expiring')).toBe(false)
    await expect(cache.get('bin-expiring')).rejects.toThrow()
  })

  it('applies the feature-level ttl default to a binary entry', async () => {
    const ttlCache = container.feature('diskCache', {
      path: join(cachePath, 'ttl-default-binary'),
      ttl: 0.05,
    })
    await ttlCache.set('auto-expire', invalidUtf8)
    expect((await ttlCache.get('auto-expire')).equals(invalidUtf8)).toBe(true)
    await sleep(80)
    await expect(ttlCache.get('auto-expire')).rejects.toThrow()
  })

  it('overwriting a binary entry with a string reads as a string again', async () => {
    await cache.set('bin-then-string', everyByte)
    await cache.set('bin-then-string', 'now text')
    expect(await cache.get('bin-then-string')).toBe('now text')
  })

  it('copy, move and ensure keep binary entries binary', async () => {
    await cache.set('bin-source', invalidUtf8)

    await cache.copy('bin-source', 'bin-copy')
    expect((await cache.get('bin-copy')).equals(invalidUtf8)).toBe(true)

    await cache.move('bin-copy', 'bin-moved')
    expect(await cache.has('bin-copy')).toBe(false)
    expect((await cache.get('bin-moved')).equals(invalidUtf8)).toBe(true)

    await cache.ensure('bin-ensured', invalidUtf8)
    await cache.ensure('bin-ensured', Buffer.from('ignored'))
    expect((await cache.get('bin-ensured')).equals(invalidUtf8)).toBe(true)
  })

  it('saveFile writes a binary entry byte for byte', async () => {
    const out = join(cachePath, 'saved.bin')
    await cache.set('bin-file', invalidUtf8)
    const returned = await cache.saveFile('bin-file', out)
    expect(Buffer.isBuffer(returned)).toBe(true)
    expect(readFileSync(out).equals(invalidUtf8)).toBe(true)
  })
})

describe('diskCache string and JSON behavior is unchanged', () => {
  it('get() returns strings as strings, including base64 text', async () => {
    const b64 = Buffer.from([0xff, 0xfe, 0x00]).toString('base64')
    await cache.set('str-base64', b64, { type: 'image' })
    const out = await cache.get('str-base64')
    expect(typeof out).toBe('string')
    expect(out).toBe(b64)
    expect(Buffer.from(out, 'base64')).toEqual(Buffer.from([0xff, 0xfe, 0x00]))
  })

  it('saveFile still decodes a base64 string entry', async () => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
    const out = join(cachePath, 'saved-from-base64.bin')
    await cache.set('str-base64-file', bytes.toString('base64'))
    await cache.saveFile('str-base64-file', out, true)
    expect(readFileSync(out).equals(bytes)).toBe(true)
  })

  it('set() of an object still stores JSON text', async () => {
    await cache.set('obj', { name: 'John', age: 30 })
    expect(await cache.get('obj')).toBe('{"name":"John","age":30}')
    expect(await cache.get('obj', true)).toEqual({ name: 'John', age: 30 })
    expect(await cache.getJson('obj')).toEqual({ name: 'John', age: 30 })
    expect((await cache.cache.get.info('obj')).metadata).toBeUndefined()
  })

  it('get(key, true) still reports a parse error for non-JSON text', async () => {
    await cache.set('not-json', 'plain text')
    expect(await cache.get('not-json', true)).toEqual({ error: 'parse error ' })
  })

  it('reads entries written before binary support as strings', async () => {
    // Older versions wrote plain content with no marker, and saved a Buffer as
    // its JSON form. Both must read exactly as they did.
    await cache.cache.put('legacy-string', Buffer.from('written by an older version'))
    expect(await cache.get('legacy-string')).toBe('written by an older version')

    const legacyBuffer = JSON.stringify(Buffer.from([1, 2, 3]))
    await cache.cache.put('legacy-buffer-json', Buffer.from(legacyBuffer), { metadata: { expiresAt: Date.now() + 60_000 } })
    expect(await cache.get('legacy-buffer-json')).toBe(legacyBuffer)
    expect(await cache.get('legacy-buffer-json', true)).toEqual({ type: 'Buffer', data: [1, 2, 3] })
  })

  it('a string entry cannot be marked binary through meta', async () => {
    await cache.set('bin-for-meta', Buffer.from([1, 2, 3]))
    const { metadata } = await cache.cache.get.info('bin-for-meta')
    await cache.set('str-with-copied-meta', 'still text', metadata)
    expect(await cache.get('str-with-copied-meta')).toBe('still text')
  })

  it('JSON text stored as bytes still parses', async () => {
    await cache.set('bin-json', Buffer.from('{"a":1}'))
    expect(await cache.getJson('bin-json')).toEqual({ a: 1 })
    expect(await cache.get('bin-json', true)).toEqual({ a: 1 })
  })
})

describe('diskCache encrypted mode', () => {
  const secure = container.feature('diskCache', {
    path: join(cachePath, 'encrypted'),
    encrypt: true,
    secret: Buffer.alloc(32, 7),
  })
  const bytes = Buffer.from([0xff, 0xfe, 0x80, 0x00, 0xc3, 0x28, 0x4c, 0x55, 0x43, 0x41])

  it('round-trips binary data through set()/get()', async () => {
    await secure.set('enc-bin', bytes)
    const out = await secure.get('enc-bin')
    expect(Buffer.isBuffer(out)).toBe(true)
    expect(out.equals(bytes)).toBe(true)
  })

  it('round-trips binary data through securely.set()/get()', async () => {
    await secure.securely.set('enc-bin-direct', new Uint8Array(bytes))
    const out = await secure.securely.get('enc-bin-direct')
    expect(Buffer.isBuffer(out)).toBe(true)
    expect(out.equals(bytes)).toBe(true)
  })

  it('does not write the bytes, or their base64, in the clear', async () => {
    await secure.set('enc-bin-at-rest', bytes)
    const stored = (await secure.cache.get('enc-bin-at-rest')).data as Buffer
    expect(stored.includes(bytes)).toBe(false)
    expect(stored.toString().includes(bytes.toString('base64'))).toBe(false)
  })

  it('expires an encrypted binary entry', async () => {
    await secure.set('enc-bin-ttl', bytes, { ttl: 0.05 })
    expect((await secure.get('enc-bin-ttl')).equals(bytes)).toBe(true)
    await sleep(80)
    expect(await secure.has('enc-bin-ttl')).toBe(false)
  })

  it('keeps strings as strings', async () => {
    await secure.set('enc-str', 'secret text')
    expect(await secure.get('enc-str')).toBe('secret text')
  })

  it('stores other values as JSON text, like the plain mode', async () => {
    await secure.set('enc-obj', { token: 'abc' })
    expect(await secure.get('enc-obj', true)).toEqual({ token: 'abc' })
    await secure.setJson('enc-json', [1, 2, 3])
    expect(await secure.getJson('enc-json')).toEqual([1, 2, 3])
  })
})
