// Builds the generated parts of the browser demos at luca-js.soederpop.com/local/:
//   luca.mjs            the browser bundle, copied from dist
//   describe-index.json the corpus the search demo embeds, from the same introspection data as `luca describe`
//
// The site's source is a separate project, so pass its local/ folder. Run from the repository root:
//   bun run scripts/build-local-demos.ts <site>/public/local
import container from '../src/node'
import '../src/introspection/generated.node.js'
import { __INTROSPECTION__ } from '../src/introspection/index.js'

const { fs, paths, proc } = container
const target = process.argv[2]
if (!target || !fs.existsSync(paths.resolve(target, 'index.html'))) {
  console.error('Usage: bun run scripts/build-local-demos.ts <site>/public/local (the folder must hold index.html)')
  process.exit(1)
}
const here = paths.resolve(target)

// 1. Browser bundle
console.log(proc.execSync('bun run build:web').trim())
fs.copy(paths.resolve('dist/browser.mjs'), paths.resolve(here, 'luca.mjs'), { overwrite: true })
console.log('luca.mjs copied from dist/browser.mjs')

// 2. Describe index: one entry per helper and one per documented method/getter.
const entries: Array<{ id: string; text: string }> = []
for (const [key, helper] of __INTROSPECTION__) {
  if (!key.startsWith('features.') && !key.startsWith('clients.') && !key.startsWith('servers.')) continue
  const id = key.replace(/^(features|clients|servers)\./, '')
  if (helper.description) entries.push({ id, text: helper.description.replace(/\s+/g, ' ').trim() })
  for (const [name, method] of Object.entries(helper.methods ?? {})) {
    const text = (method as any).description?.replace(/\s+/g, ' ').trim()
    if (text) entries.push({ id: `${id}.${name}`, text })
  }
  for (const [name, getter] of Object.entries((helper as any).getters ?? {})) {
    const text = (getter as any).description?.replace(/\s+/g, ' ').trim()
    if (text) entries.push({ id: `${id}.${name}`, text })
  }
}
fs.writeFile(paths.resolve(here, 'describe-index.json'), JSON.stringify(entries))
console.log(`describe-index.json: ${entries.length} entries`)
