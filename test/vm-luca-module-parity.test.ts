import { describe, it, expect } from 'bun:test'
import * as real from '../src/node'

// The VM's 'luca' module is built by hand in helpers.seedVirtualModules(),
// so a new export in src/node.ts does not reach VM-loaded project code
// (endpoints, commands, features) unless it is added there too.
describe("VM 'luca' virtual module", () => {
  const container: any = real.default
  container.feature('helpers').seedVirtualModules()
  const virtual = container.feature('vm').modules.get('luca')

  it('has every runtime export of src/node.ts', () => {
    const missing = Object.keys(real).filter((key) => !(key in virtual)).sort()
    expect(missing).toEqual([])
  })

  it('gives the same classes as the real module', () => {
    for (const name of ['Container', 'NodeContainer', 'HttpError', 'Endpoint', 'Bus', 'State'] as const) {
      expect(virtual[name]).toBe((real as any)[name])
    }
  })

  it('lets a VM-loaded endpoint module throw HttpError', () => {
    const fs = container.feature('fs')
    const file = container.paths.resolve(container.feature('os').tmpdir, `luca-parity-${container.utils.uuid()}.ts`)
    fs.writeFile(file, `import { HttpError } from 'luca'\nexport const path = '/x'\nexport function get() { throw new HttpError(404, 'nope') }\n`)
    try {
      const mod = container.feature('vm').loadModule(file, { container })
      let err: any
      try { mod.get() } catch (e) { err = e }
      expect(err).toBeInstanceOf(real.HttpError)
      expect(err.statusCode).toBe(404)
    } finally {
      fs.rm(file)
    }
  })
})
