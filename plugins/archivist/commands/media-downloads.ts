/**
 * media-downloads — yt-dlp and gallery-dl from the shell.
 * Run with: luca media-downloads <probe|download|runs|stop|tools> ...
 *
 *   luca media-downloads probe https://www.youtube.com/watch?v=jNQXAC9IVRw
 *   luca media-downloads download https://www.youtube.com/@jawed/videos --max 5 --height 720 --subs "en.*"
 *   luca media-downloads download https://commons.wikimedia.org/wiki/Category:Apollo_11 --tool gallery-dl --max 25 --name apollo-11
 *   luca media-downloads runs [name]        luca media-downloads stop <name>
 *   luca media-downloads tools
 *
 * A thin adapter over the `mediaDownloads` feature (`features/mediaDownloads.ts`), which the
 * internetArchiveSearcher assistant uses too.
 */
import { z } from 'zod'
import type { ContainerContext } from 'luca'

export const description = 'Video, audio and galleries from the live web (yt-dlp, gallery-dl): probe a URL, download in the background, follow and stop runs'

export const positionals = ['action', 'target']

export const argsSchema = z.object({
  action: z.string().optional().describe('probe, download, runs, stop, tools'),
  target: z.string().optional().describe('The URL, or the run name for runs and stop'),
  tool: z.enum(['auto', 'yt-dlp', 'gallery-dl']).optional().describe('Which tool reads the URL. Default auto: yt-dlp, then gallery-dl'),
  limit: z.number().optional().describe('For probe: most entries or files to list (default 20)'),
  name: z.string().optional().describe('For download: the run name (default from the URL)'),
  max: z.number().optional().describe('For download: only the first this many items'),
  audio: z.boolean().default(false).describe('For download with yt-dlp: keep only the audio'),
  height: z.number().optional().describe('For download with yt-dlp: the tallest video to take, e.g. 720'),
  subs: z.string().optional().describe('For download with yt-dlp: subtitle languages, comma separated, e.g. "en.*" or all'),
  json: z.boolean().default(false).describe('Print compact JSON only'),
})

export const examples = [
  'luca media-downloads probe https://www.youtube.com/watch?v=jNQXAC9IVRw',
  { command: 'luca media-downloads download https://www.youtube.com/@jawed/videos --max 5 --height 720', description: 'The first 5 videos of a channel, 720p at most, in the background' },
  { command: 'luca media-downloads runs', description: 'Every run and its state' },
  { command: 'luca media-downloads tools --json', description: 'Which tools are installed, as JSON' },
]

type Options = z.infer<typeof argsSchema>

async function run(options: Options, context: ContainerContext): Promise<void> {
  const container: any = context.container
  const ui = container.feature('ui')
  const media = container.feature('mediaDownloads')
  const print = (x: any) => (options.json ? console.log(JSON.stringify(x)) : ui.print(JSON.stringify(x, null, 2)))
  const need = (what: string) => {
    if (!options.target) throw new Error(`luca media-downloads ${options.action} needs ${what}`)
    return options.target
  }

  try {
    switch (options.action) {
      case 'probe': return print(await media.mediaProbe({ url: need('a URL'), tool: options.tool, limit: options.limit }))
      case 'download': return print(await media.mediaDownload({
        url: need('a URL'), tool: options.tool, name: options.name, maxFiles: options.max, audioOnly: options.audio || undefined, maxHeight: options.height,
        subtitles: options.subs ? options.subs.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      }))
      case 'runs': return print(await media.mediaRuns({ run: options.target }))
      case 'stop': return print(await media.mediaRuns({ run: need('a run name'), stop: true }))
      case 'tools': return print(await media.mediaTools())
      default:
        if (options.json) throw new Error('luca media-downloads <probe|download|runs|stop|tools>')
        ui.print.cyan('\n  luca media-downloads — yt-dlp and gallery-dl\n')
        ui.print('  probe <url> [--tool yt-dlp|gallery-dl] [--limit 20]')
        ui.print('  download <url> [--tool ...] [--name x] [--max N] [--audio] [--height 720] [--subs "en.*"]')
        ui.print('  runs [name]   stop <name>   tools\n')
    }
  } catch (err: any) {
    if (options.json) console.log(JSON.stringify({ error: err?.message || String(err) }))
    else ui.print.red(`\n  ${err?.message || err}\n`)
    process.exitCode = 1
  }
}

export default run
