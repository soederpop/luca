/**
 * searxng — The SearXNG that webSearch uses.
 * Run with: luca searxng <status|start|stop>
 *
 * A thin adapter over the `searxng` feature (`features/searxng.ts`). With SEARXNG_URL set it only
 * reports on that instance; start and stop touch nothing. webSearch starts the container by itself
 * the first time a search needs it, so `start` is only for warming it up ahead of time.
 */
import { z } from 'zod'
import type { ContainerContext } from 'luca'

export const description = 'Start, stop or check the SearXNG Docker container webSearch uses (unless SEARXNG_URL names one)'

export const positionals = ['action']

export const argsSchema = z.object({
  action: z.enum(['status', 'start', 'stop']).default('status').describe('status (default), start or stop'),
  json: z.boolean().default(false).describe('Print the result as JSON'),
})

type Options = z.infer<typeof argsSchema>

async function run(options: Options, context: ContainerContext): Promise<void> {
  const container: any = context.container
  const ui = container.feature('ui')
  const sx = container.feature('searxng')

  try {
    if (options.action === 'start') await sx.start()
    if (options.action === 'stop') {
      const r = await sx.stop()
      if (!options.json) ui.print(r.stopped ? `  stopped and removed ${sx.options.containerName}` : sx.managed ? `  no ${sx.options.containerName} container` : '  SEARXNG_URL is set: nothing to stop here')
    }

    const s = await sx.status()
    if (options.json) return ui.print(JSON.stringify(s, null, 2))
    ui.print(`  ${s.url}  ${s.answers ? 'answers' : 'does not answer'}  (${s.managed ? `managed: ${s.container ? `${s.container.name} ${s.container.status}` : 'no container'}` : 'SEARXNG_URL, not managed'})`)
  } catch (err: any) {
    ui.print.red(`\n  ${err?.message || err}\n`)
    process.exitCode = 1
  }
}

export default run
