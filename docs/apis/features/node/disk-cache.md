# DiskCache (features.diskCache)

> Stability: `core`

File-backed key-value cache built on top of the cacache library (the same store that powers npm). Suitable for persisting arbitrary data including very large blobs when necessary, with optional encryption support. Values keep their kind: a string comes back as a string, and a `Buffer`, `Uint8Array` or `ArrayBuffer` is stored as its raw bytes and comes back as a `Buffer` with identical bytes, so images, audio and other binary data need no base64 step. Any other value is stored as JSON text; read it with `getJson()`. Supports time-to-live expiry: pass `ttl` (seconds) in the feature options as a default for every entry, or per entry via `meta.ttl` on `set()`. Expired entries are removed on access and behave exactly like cache misses. The cache directory (from the `path` option, or a default under the OS cache dir) is created automatically on first use — no setup step is required.

## Usage

```ts
container.feature('diskCache')
```

## Methods

### saveFile

Retrieve a file from the disk cache and save it to the local disk. An entry stored as bytes is written byte for byte. `isBase64` is only for entries that were stored as base64 text, which is how binary data had to be cached before `set()` accepted bytes.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to retrieve |
| `outputPath` | `string` | ✓ | The local path where the file should be saved |
| `isBase64` | `any` |  | Whether the cached content is base64 text to decode before writing |

**Returns:** `Promise<Buffer | string>`

```ts
await diskCache.set('myFile', 'file contents')
await diskCache.saveFile('myFile', './file.txt')

// Binary entries are written as their exact bytes
await diskCache.set('image', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
await diskCache.saveFile('image', './photo.jpg')

// Entries stored as base64 text are decoded before writing
await diskCache.set('encodedImage', Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'))
await diskCache.saveFile('encodedImage', './photo-from-base64.jpg', true)
```



### ensure

Ensure a key exists in the cache, setting it with the provided content if it doesn't exist

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to check/set |
| `content` | `string | Uint8Array | ArrayBuffer` | ✓ | The content to set if the key doesn't exist: a string or bytes, stored as in `set()` |

**Returns:** `Promise<string>`

```ts
const defaultConfig = { theme: 'dark', retries: 3 }
await diskCache.ensure('config', JSON.stringify(defaultConfig))
await diskCache.ensure('favicon', Buffer.from([0x00, 0x00, 0x01, 0x00]))
```



### copy

Copy a cached item from one key to another. The content keeps its kind: a binary entry is copied byte for byte and still reads as a Buffer.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `source` | `string` | ✓ | The source cache key |
| `destination` | `string` | ✓ | The destination cache key |
| `overwrite` | `boolean` |  | Whether to overwrite if destination exists (default: false) |

**Returns:** `Promise<string>`

```ts
await diskCache.set('original', 'important data')
await diskCache.set('file1', 'v1')
await diskCache.copy('original', 'backup')
await diskCache.copy('file1', 'file2', true) // force overwrite

await diskCache.set('logo', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
await diskCache.copy('logo', 'logo-backup')
const copy = await diskCache.get('logo-backup') // a Buffer with the same bytes
```



### move

Move a cached item from one key to another (copy then delete source). The content keeps its kind: a binary entry still reads as a Buffer at the new key.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `source` | `string` | ✓ | The source cache key |
| `destination` | `string` | ✓ | The destination cache key |
| `overwrite` | `boolean` |  | Whether to overwrite if destination exists (default: false) |

**Returns:** `Promise<string>`

```ts
await diskCache.set('temp', 'work in progress')
await diskCache.set('old_key', 'legacy value')
await diskCache.move('temp', 'permanent')
await diskCache.move('old_key', 'new_key', true) // force overwrite
```



### has

Check if a key exists in the cache

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to check |

**Returns:** `Promise<boolean>`

```ts
if (await diskCache.has('myKey')) {
 console.log('Key exists!')
}
```



### get

Retrieve a value from the cache. The result has the kind that was stored: an entry stored from a `Buffer`, `Uint8Array` or `ArrayBuffer` resolves to a `Buffer` with the same bytes. Every other entry resolves to a string, including entries written by older versions.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to retrieve |
| `json` | `any` |  | Whether to parse the value as JSON (default: false) |

**Returns:** `Promise<any>`

```ts
await diskCache.set('myText', 'Hello World')
await diskCache.set('myData', { count: 42 })
const text = await diskCache.get('myText')
const data = await diskCache.get('myData', true) // parse as JSON

await diskCache.set('myBytes', Buffer.from([0xff, 0xfe, 0x00, 0x80]))
const bytes = await diskCache.get('myBytes')     // Buffer <ff fe 00 80>
```



### getJson

Retrieve a JSON value from the cache and return it parsed. The symmetric partner of `setJson()` — you get back the same value you stored, no `json` flag to remember. Prefer this pair over `set()`/`get()` whenever the value is structured data.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to retrieve |

**Returns:** `Promise<any>`

```ts
await diskCache.setJson('config', { theme: 'dark', retries: 3 })
const config = await diskCache.getJson('config')
console.log(config.retries) // 3
```



### setJson

Store a JSON-serializable value in the cache. The symmetric partner of `getJson()` — the value is serialized for you, so callers never juggle `JSON.stringify` or the `json` flag on `get()`.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to store under |
| `value` | `any` | ✓ | Any JSON-serializable value (object, array, string, number, boolean, or null) |
| `meta` | `any` |  | Optional metadata to associate with the cached item. `meta.ttl` |

**Returns:** `Promise<any>`

```ts
await diskCache.setJson('quote', { symbol: 'LUCA', price: 42 }, { ttl: 60 })
const quote = await diskCache.getJson('quote')
console.log(quote.price) // 42
```



### ensureJson

Ensure a key exists in the cache, storing the JSON-serialized value if it doesn't. Like `ensure()` but takes any JSON-serializable value directly — no manual `JSON.stringify`. Read the value back with `getJson()`.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to check/set |
| `value` | `any` | ✓ | The JSON-serializable value to store if the key doesn't exist |

**Returns:** `Promise<string>`

```ts
await diskCache.ensureJson('config', { theme: 'dark', retries: 3 })
const config = await diskCache.getJson('config')
console.log(config.theme) // 'dark'
```



### set

Store a value in the cache. A string is stored as is. A `Buffer`, `Uint8Array` or `ArrayBuffer` is stored as its raw bytes, and `get()` returns it as a `Buffer`. Any other value is stored as JSON text; read it back with `getJson()` or `get(key, true)`.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to store under |
| `value` | `any` | ✓ | The value to store: a string, bytes, or any JSON-serializable value |
| `meta` | `any` |  | Optional metadata to associate with the cached item. `meta.ttl` |

**Returns:** `Promise<any>`

```ts
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const jwt = 'header.payload.signature'
await diskCache.set('myKey', 'Hello World')
await diskCache.set('userData', { name: 'John', age: 30 })
await diskCache.set('file', png, { size: png.length, type: 'image' }) // raw bytes, no base64
await diskCache.set('token', jwt, { ttl: 900 }) // expires in 15 minutes
```



### rm

Remove a cached item

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `key` | `string` | ✓ | The cache key to remove |

**Returns:** `Promise<any>`

```ts
await diskCache.rm('obsoleteKey')
```



### clearAll

Clear all cached items

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `confirm` | `any` |  | Must be set to true to confirm the operation |

**Returns:** `Promise<this>`

```ts
await diskCache.clearAll(true) // Must explicitly confirm
```



### keys

Get all cache keys

**Returns:** `Promise<string[]>`

```ts
const allKeys = await diskCache.keys()
console.log(`Cache contains ${allKeys.length} items`)
```



### listKeys

List all cache keys (alias for keys())

**Returns:** `Promise<string[]>`

```ts
const keyList = await diskCache.listKeys()
```



### create

Create a cacache instance with the specified path

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `path` | `string` |  | Optional cache directory path (defaults to options.path or ~/.cache/luca/disk-cache-{cwdHash}) |

**Returns:** `void`

```ts
const cachePath = container.paths.resolve(container.feature('os').tmpdir, 'my-cache')
const customCache = diskCache.create(cachePath)
```



## Getters

| Property | Type | Description |
|----------|------|-------------|
| `cache` | `ReturnType<typeof this.create>` | Returns the underlying cacache instance configured with the cache directory path. |
| `securely` | `{ set(name: string, payload: any, meta?: any, expiresAt?: number): Promise<any>; get(name: string): Promise<any> }` | Get encrypted cache operations interface Requires encryption to be enabled and a secret to be provided. Values keep their kind here too: bytes (`Buffer`, `Uint8Array`, `ArrayBuffer`) are encrypted and come back as a `Buffer` with the same bytes, strings come back as strings, and any other value is encrypted as JSON text. With `encrypt: true`, the plain `set()` and `get()` use these operations. |

## State (Zod v4 schema)

| Property | Type | Description |
|----------|------|-------------|
| `enabled` | `boolean` | Whether this feature is currently enabled |

## Examples

**features.diskCache**

```ts
const diskCache = container.feature('diskCache', { path: '/tmp/cache' })
await diskCache.set('greeting', 'Hello World')
const value = await diskCache.get('greeting')
```

```ts
// TTL: entries expire and read as cache misses afterwards
const cache = container.feature('diskCache', { ttl: 3600 }) // default: 1 hour
const token = 'abc123'
const data = { symbol: 'LUCA', price: 42 }
await cache.set('session', token)                  // expires in 1 hour
await cache.set('quote', data, { ttl: 60 })        // per-entry override: 60 seconds
```

```ts
// Binary: bytes in, the same bytes out
const cache = container.feature('diskCache', { path: '/tmp/cache' })
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
await cache.set('tile', png, { ttl: 86400 })
const tile = await cache.get('tile')               // a Buffer
console.log(tile.equals(png))                      // true
```



**saveFile**

```ts
await diskCache.set('myFile', 'file contents')
await diskCache.saveFile('myFile', './file.txt')

// Binary entries are written as their exact bytes
await diskCache.set('image', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
await diskCache.saveFile('image', './photo.jpg')

// Entries stored as base64 text are decoded before writing
await diskCache.set('encodedImage', Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'))
await diskCache.saveFile('encodedImage', './photo-from-base64.jpg', true)
```



**ensure**

```ts
const defaultConfig = { theme: 'dark', retries: 3 }
await diskCache.ensure('config', JSON.stringify(defaultConfig))
await diskCache.ensure('favicon', Buffer.from([0x00, 0x00, 0x01, 0x00]))
```



**copy**

```ts
await diskCache.set('original', 'important data')
await diskCache.set('file1', 'v1')
await diskCache.copy('original', 'backup')
await diskCache.copy('file1', 'file2', true) // force overwrite

await diskCache.set('logo', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
await diskCache.copy('logo', 'logo-backup')
const copy = await diskCache.get('logo-backup') // a Buffer with the same bytes
```



**move**

```ts
await diskCache.set('temp', 'work in progress')
await diskCache.set('old_key', 'legacy value')
await diskCache.move('temp', 'permanent')
await diskCache.move('old_key', 'new_key', true) // force overwrite
```



**has**

```ts
if (await diskCache.has('myKey')) {
 console.log('Key exists!')
}
```



**get**

```ts
await diskCache.set('myText', 'Hello World')
await diskCache.set('myData', { count: 42 })
const text = await diskCache.get('myText')
const data = await diskCache.get('myData', true) // parse as JSON

await diskCache.set('myBytes', Buffer.from([0xff, 0xfe, 0x00, 0x80]))
const bytes = await diskCache.get('myBytes')     // Buffer <ff fe 00 80>
```



**getJson**

```ts
await diskCache.setJson('config', { theme: 'dark', retries: 3 })
const config = await diskCache.getJson('config')
console.log(config.retries) // 3
```



**setJson**

```ts
await diskCache.setJson('quote', { symbol: 'LUCA', price: 42 }, { ttl: 60 })
const quote = await diskCache.getJson('quote')
console.log(quote.price) // 42
```



**ensureJson**

```ts
await diskCache.ensureJson('config', { theme: 'dark', retries: 3 })
const config = await diskCache.getJson('config')
console.log(config.theme) // 'dark'
```



**set**

```ts
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const jwt = 'header.payload.signature'
await diskCache.set('myKey', 'Hello World')
await diskCache.set('userData', { name: 'John', age: 30 })
await diskCache.set('file', png, { size: png.length, type: 'image' }) // raw bytes, no base64
await diskCache.set('token', jwt, { ttl: 900 }) // expires in 15 minutes
```



**rm**

```ts
await diskCache.rm('obsoleteKey')
```



**clearAll**

```ts
await diskCache.clearAll(true) // Must explicitly confirm
```



**keys**

```ts
const allKeys = await diskCache.keys()
console.log(`Cache contains ${allKeys.length} items`)
```



**listKeys**

```ts
const keyList = await diskCache.listKeys()
```



**create**

```ts
const cachePath = container.paths.resolve(container.feature('os').tmpdir, 'my-cache')
const customCache = diskCache.create(cachePath)
```



**securely**

```ts
// Initialize with encryption (secret must be a 32-byte key for AES-256)
const cache = container.feature('diskCache', {
 encrypt: true,
 secret: Buffer.alloc(32, 'my-secret-key')
})

// Use encrypted operations
await cache.securely.set('sensitive', 'secret data')
const decrypted = await cache.securely.get('sensitive')

// Binary data is encrypted on disk and returned as a Buffer
await cache.securely.set('privateKey', Buffer.from([0x30, 0x82, 0x04, 0xa4]))
const keyBytes = await cache.securely.get('privateKey')
```

