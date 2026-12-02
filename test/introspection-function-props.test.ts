import { describe, it, expect } from 'bun:test'
import { NodeContainer } from '../src/node/container'
import '../src/introspection/scan'
import { tmpdir } from 'os'
import { join } from 'path'
import { writeFileSync, mkdirSync, rmSync } from 'fs'

/**
 * Regression tests for introspection of function-valued properties.
 *
 * `ui.print` is a class property holding a function (with color methods
 * attached via Object.assign) rather than a prototype method. The scanner
 * only looked at MethodDeclarations and GetAccessorDeclarations, so `print`
 * never appeared in `luca describe ui` and `luca describe ui.print` threw
 * claiming the member did not exist.
 */
describe('introspection scanner: function-valued properties', () => {
  const container = new NodeContainer()

  it('surfaces ui.print as a method in the ui feature introspection output', async () => {
    const scanner = container.feature('introspectionScanner', {
      src: ['src/node/features/ui.ts'],
    })

    const results = await scanner.scan()
    const ui = results.find((r: any) => r.id === 'features.ui')

    expect(ui).toBeDefined()
    expect(ui!.methods).toHaveProperty('print')
    expect(ui!.methods.print.description).toContain('print function')
    // ...while regular methods are still extracted alongside it
    expect(ui!.methods).toHaveProperty('markdown')
  })

  it('extracts arrow-function and Object.assign properties, skipping private/internal ones', async () => {
    const dir = join(tmpdir(), `luca-scan-fnprops-${process.pid}-${Date.now()}`)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'fn-props.ts')

    writeFileSync(file, `
      import { Feature } from '../feature.js'

      /** A fixture feature with function-valued properties */
      export class FnProps extends Feature {
        static override shortcut = "features.fnProps" as const

        /** A plain arrow-function property */
        greet = (name: string, excited?: boolean): string => 'hi ' + name

        /** A function with members attached via Object.assign */
        log = Object.assign((msg: string) => console.log(msg), {
          loud: (msg: string) => console.log(msg.toUpperCase()),
        }) as unknown as ((msg: string) => void) & { loud: (msg: string) => void }

        /** @internal not for public docs */
        hidden = () => 'secret'

        _alsoHidden = () => 'underscore-prefixed'

        /** A non-function property should not become a method */
        label: string = 'just data'
      }
    `)

    try {
      const scanner = container.feature('introspectionScanner', { src: [file] })
      const results = await scanner.scan()
      const fixture = results.find((r: any) => r.id === 'features.fnProps')

      expect(fixture).toBeDefined()
      expect(fixture!.methods).toHaveProperty('greet')
      expect(fixture!.methods.greet.description).toContain('arrow-function property')
      expect(fixture!.methods.greet.parameters).toHaveProperty('name')
      expect(fixture!.methods.greet.required).toEqual(['name'])
      expect(fixture!.methods.greet.returns).toBe('string')

      expect(fixture!.methods).toHaveProperty('log')
      expect(fixture!.methods.log.parameters).toHaveProperty('msg')

      expect(fixture!.methods).not.toHaveProperty('hidden')
      expect(fixture!.methods).not.toHaveProperty('_alsoHidden')
      expect(fixture!.methods).not.toHaveProperty('label')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads @param tags for arrow-function properties and names destructured parameters', async () => {
    const dir = join(tmpdir(), `luca-scan-params-${process.pid}-${Date.now()}`)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'param-docs.ts')

    writeFileSync(file, `
      import { Feature } from '../feature.js'

      type SearchOpts = { query: string; limit?: number }
      type Runner = (task: string, retries?: number) => Promise<void>

      /** A fixture feature for parameter documentation */
      export class ParamDocs extends Feature {
        static override shortcut = "features.paramDocs" as const

        /**
         * Search with a destructured parameter
         * @param options - The search options
         * @param options.query - The text to search for
         */
        search({ query, limit }: SearchOpts) { return [query, limit] }

        /**
         * Same, documented with the opts alias
         * @param opts - The lookup options
         * @param {number} extra - A normal parameter
         */
        lookup({ query }: SearchOpts, extra: number) { return [query, extra] }

        /** Destructured parameter without a @param tag */
        bare({ query }: SearchOpts) { return query }

        /** Two destructured parameters next to one named options */
        merge(options: SearchOpts, { query }: SearchOpts, [first]: string[] = []) { return [options, query, first] }

        /**
         * Run a task
         * @param task - The task to run
         * @param {number} [retries=0] - How many times to retry
         */
        run: Runner = async (task, retries = 0) => {}

        /**
         * Arrow property with a destructured parameter
         * @param options - The find options
         */
        find = ({ query }: SearchOpts) => query

        /** Arrow property without @param tags */
        plain = (name: string) => name
      }
    `)

    try {
      const scanner = container.feature('introspectionScanner', { src: [file] })
      const results = await scanner.scan()
      const methods = results.find((r: any) => r.id === 'features.paramDocs')!.methods

      // Destructured parameter: named `options`, matched by @param options
      expect(Object.keys(methods.search.parameters)).toEqual(['options'])
      expect(methods.search.parameters.options.type).toBe('SearchOpts')
      expect(methods.search.parameters.options.description).toBe('The search options')
      expect(methods.search.parameters.options.properties.query.description).toBe('The text to search for')
      expect(methods.search.required).toEqual(['options'])

      // ...or by @param opts; normal named parameters are unchanged
      expect(Object.keys(methods.lookup.parameters)).toEqual(['options', 'extra'])
      expect(methods.lookup.parameters.options.description).toBe('The lookup options')
      expect(methods.lookup.parameters.extra).toEqual({ type: 'number', description: 'A normal parameter' })
      expect(methods.lookup.required).toEqual(['options', 'extra'])

      // No tag: generic fallback under the stable name
      expect(methods.bare.parameters.options.description).toBe('Parameter options')

      // Name collisions fall back to the 1-based position
      expect(Object.keys(methods.merge.parameters)).toEqual(['options', 'options2', 'options3'])
      expect(methods.merge.required).toEqual(['options', 'options2'])

      // Arrow-function properties read @param tags from the property's JSDoc
      expect(methods.run.parameters.task.description).toBe('The task to run')
      expect(methods.run.parameters.retries.description).toBe('How many times to retry')
      expect(methods.run.required).toEqual(['task'])
      expect(methods.find.parameters.options.description).toBe('The find options')
      expect(methods.find.required).toEqual(['options'])
      expect(methods.plain.parameters.name).toEqual({ type: 'string', description: 'Parameter name' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
