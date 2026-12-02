/**
 * firecrawl — The Firecrawl that webPages renders with.
 * Run with: luca firecrawl <status|start|stop>
 *
 * A thin adapter over the `firecrawl` feature (`features/firecrawl.ts`). With FIRECRAWL_URL set it
 * only reports on that instance; start and stop touch nothing. webPages starts the stack by itself
 * the first time a render needs it, so `start` is only for warming it up ahead of time.
 */
import { z } from 'zod'
import type { ContainerContext } from 'luca'

export const description = 'Start, stop or check the Firecrawl docker compose stack webPages renders with (unless FIRECRAWL_URL names one)'

export const positionals = ['action']

export const argsSchema = z.object({
  action: z.enum(['status', 'start', 'stop']).default('status').describe('status (default), start or stop'),
  json: z.boolean().default(false).describe('Print the result as JSON'),
})

export const examples = [
  'luca firecrawl',
  { command: 'luca firecrawl start', description: 'Start the stack ahead of the first render' },
  { command: 'luca firecrawl stop --json', description: 'Take the stack down; the Postgres volume stays' },
]

type Options = z.infer<typeof argsSchema>

async function run(options: Options, context: ContainerContext): Promise<void> {
  const container: any = context.container
  const ui = container.feature('ui')
  const fc = container.feature('firecrawl')

  try {
    if (options.action === 'start') await fc.start()
    if (options.action === 'stop') {
      const r = await fc.stop()
      if (!options.json) ui.print(r.stopped ? `  took down ${fc.options.project}` : fc.managed ? `  no ${fc.options.project} stack` : '  FIRECRAWL_URL is set: nothing to stop here')
    }

    const s = await fc.status()
    if (options.json) return ui.print(JSON.stringify(s, null, 2))
    const stack = s.services ? s.services.map((x: any) => `${x.name} ${x.state}`).join(', ') : 'no stack'
    ui.print(`  ${s.url}  ${s.answers ? 'renders' : 'does not render'}  (${s.managed ? `managed: ${stack}` : 'FIRECRAWL_URL, not managed'})`)
  } catch (err: any) {
    ui.print.red(`\n  ${err?.message || err}\n`)
    process.exitCode = 1
  }
}

export default run
