/**
 * reverse-image — where a picture is on the web, from the picture itself.
 * Run with: luca reverse-image <search|status> ...
 *
 *   luca reverse-image search https://example.com/photo.jpg
 *   luca reverse-image search media/internet-archive/web/example.com/photo.jpg --engines tineye --sort oldest
 *   luca reverse-image status
 *
 * A thin adapter over the `reverseImage` feature (`features/reverseImage.ts`), which the
 * internetArchiveSearcher assistant uses too. Each engine asked is a paid search.
 */
import { z } from 'zod'
import type { ContainerContext } from 'luca'

export const description = 'Reverse image search (Google Cloud Vision, TinEye): find where a picture is on the web, and check keys and what is left'

export const positionals = ['action', 'target']

export const argsSchema = z.object({
  action: z.string().optional().describe('search, status'),
  target: z.string().optional().describe('For search: the picture, an http(s) URL or a file path inside the project'),
  engines: z.string().optional().describe('For search: vision, tineye or both, comma separated. Default both'),
  limit: z.number().optional().describe('For search: most pages and matches per engine (default 20)'),
  sort: z.enum(['best', 'oldest', 'newest', 'biggest']).optional().describe('For search, TinEye only: which copies come first. Default best'),
  json: z.boolean().default(false).describe('Print compact JSON only'),
})

export const examples = [
  'luca reverse-image search https://example.com/photo.jpg',
  { command: 'luca reverse-image search media/internet-archive/web/example.com/photo.jpg --engines tineye --sort oldest', description: 'The earliest copies of a saved file, TinEye only' },
  { command: 'luca reverse-image status --json', description: 'Which engines have a key and how many TinEye searches are left' },
]

type Options = z.infer<typeof argsSchema>

async function run(options: Options, context: ContainerContext): Promise<void> {
  const container: any = context.container
  const ui = container.feature('ui')
  const ri = container.feature('reverseImage')
  const print = (x: any) => (options.json ? console.log(JSON.stringify(x)) : ui.print(JSON.stringify(x, null, 2)))

  try {
    switch (options.action) {
      case 'search': {
        if (!options.target) throw new Error('luca reverse-image search needs a picture: a URL or a file path')
        const r = await ri.reverseImageSearch({
          image: options.target, limit: options.limit, sort: options.sort,
          engines: options.engines ? options.engines.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        })
        if (r.error) process.exitCode = 1
        return print(r)
      }
      case 'status': return print(await ri.reverseImageStatus())
      default:
        if (options.json) throw new Error('luca reverse-image <search|status>')
        ui.print.cyan('\n  luca reverse-image — Google Cloud Vision and TinEye\n')
        ui.print('  search <url or file> [--engines vision,tineye] [--limit 20] [--sort best|oldest|newest|biggest]')
        ui.print('  status\n')
    }
  } catch (err: any) {
    if (options.json) console.log(JSON.stringify({ error: err?.message || String(err) }))
    else ui.print.red(`\n  ${err?.message || err}\n`)
    process.exitCode = 1
  }
}

export default run
