/**
 * internet-archive — The Wayback Machine and archive.org from the shell.
 * Run with: luca internet-archive <captures|size|closest|read|links|save|download|runs|stop|items|item|file|pacing|run> ...
 *
 *   luca internet-archive captures example.com --match domain --from 2016 --to 2018 --types application/pdf --collapse url
 *   luca internet-archive size example.com --match domain --from 2016 --to 2018
 *   luca internet-archive closest example.com/about --date 2016-06
 *   luca internet-archive read https://web.archive.org/web/20160315000000/http://example.com/
 *   luca internet-archive links https://web.archive.org/web/20160315000000/http://example.com/ --kinds file,image
 *   luca internet-archive save https://web.archive.org/web/20160315000000/http://example.com/a.pdf
 *   luca internet-archive download example.com --match domain --from 2016 --to 2018 --types application/pdf,image/*
 *   luca internet-archive runs [name]        luca internet-archive stop <name>
 *   luca internet-archive items "grateful dead 1977" --mediatype etree
 *   luca internet-archive item <identifier>  luca internet-archive file <identifier> <name>
 *
 * A thin adapter over the `internetArchive` feature (`features/internetArchive.ts`), which the
 * internetArchiveSearcher assistant uses too. Every call is paced to the archive's limits and
 * shares one rate with every other process on this machine. `run <name>` is the background
 * worker `download` starts; it is not for typing.
 */
import { z } from 'zod'
import type { ContainerContext } from 'luca'

export const description = 'The Wayback Machine and archive.org: list captures of a URL or domain over a period, read, save, bulk download, items'

export const positionals = ['action', 'target', 'extra']

export const argsSchema = z.object({
  action: z.string().optional().describe('captures, size, closest, read, links, save, download, runs, stop, items, item, file, pacing'),
  target: z.string().optional().describe('The URL, domain, Wayback link, run name, search words or item identifier'),
  extra: z.string().optional().describe('The file name, for `file`'),
  match: z.enum(['exact', 'prefix', 'host', 'domain']).optional().describe('Match type for captures, size and download'),
  from: z.string().optional().describe('Start of the period: 2016, 2016-03, 2016-03-15'),
  to: z.string().optional().describe('End of the period'),
  types: z.string().optional().describe('Mimetypes, comma separated: application/pdf,image/*,!text/html'),
  status: z.string().optional().describe('Statuses, comma separated: 200 or 2xx,!3xx'),
  urlMatches: z.string().optional().describe('A regex the captured URL must match'),
  collapse: z.enum(['none', 'url', 'digest', 'day', 'month', 'year']).optional().describe('One per URL, per change, per day/month/year'),
  limit: z.number().optional().describe('Rows for captures (default 200)'),
  resumeKey: z.string().optional().describe('The next page of captures'),
  date: z.string().optional().describe('For closest'),
  timestamp: z.string().optional().describe('For read/links/save given a plain URL'),
  kinds: z.string().optional().describe('For links: page,file,image,script,style,media'),
  sameSite: z.boolean().default(false).describe('For links: only the page\'s own site'),
  every: z.boolean().default(false).describe('For download: every changed capture of each URL, not just the first'),
  max: z.number().optional().describe('For download: stop after this many files'),
  name: z.string().optional().describe('For download: the run name'),
  mediatype: z.string().optional().describe('For items'),
  collection: z.string().optional().describe('For items'),
  sort: z.string().optional().describe('For items'),
  json: z.boolean().default(false).describe('Print the raw result as JSON'),
})

type Options = z.infer<typeof argsSchema>

const list = (s?: string) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined)

async function run(options: Options, context: ContainerContext): Promise<void> {
  const container: any = context.container
  const ui = container.feature('ui')
  const ia = container.feature('internetArchive')
  const print = (x: any) => ui.print(typeof x === 'string' ? x : JSON.stringify(x, null, 2))
  const need = (what: string) => {
    if (!options.target) throw new Error(`luca internet-archive ${options.action} needs ${what}`)
    return options.target
  }
  const query = () => ({
    url: need('a URL or domain'), matchType: options.match, from: options.from, to: options.to,
    mimetypes: list(options.types), status: list(options.status), urlMatches: options.urlMatches,
  })

  try {
    switch (options.action) {
      case 'captures': {
        const r = await ia.waybackCaptures({ ...query(), collapse: options.collapse, limit: options.limit, resumeKey: options.resumeKey })
        if (options.json) return print(r)
        print(r.summary)
        for (const c of r.captures) ui.print(`  ${c.timestamp}  ${String(c.status ?? 'rev').padEnd(3)}  ${(c.mimetype || '').padEnd(24).slice(0, 24)}  ${c.url}`)
        if (r.resumeKey) ui.print.yellow(`\n  more: --resume-key ${r.resumeKey}\n`)
        return
      }
      case 'size': return print(await ia.waybackSize({ url: need('a URL or domain'), matchType: options.match, from: options.from, to: options.to }))
      case 'closest': return print(await ia.waybackClosest({ url: need('a URL'), date: options.date }))
      case 'read': {
        const r = await ia.waybackRead({ capture: need('a Wayback link or URL'), timestamp: options.timestamp })
        if (options.json) return print(r)
        const { text, links, ...rest } = r as any
        print(rest)
        if (text) ui.print(`\n${text}\n`)
        if (links) print(links.counts)
        return
      }
      case 'links': return print(await ia.waybackLinks({ capture: need('a Wayback link or URL'), timestamp: options.timestamp, kinds: list(options.kinds), sameSite: options.sameSite }))
      case 'save': return print(await ia.waybackSave({ capture: need('a Wayback link or URL'), timestamp: options.timestamp }))
      case 'download': {
        const q = query()
        return print(await ia.waybackDownload({ ...q, status: q.status, everyCapture: options.every, maxFiles: options.max, name: options.name }))
      }
      case 'runs': return print(await ia.waybackRuns({ run: options.target }))
      case 'stop': return print(await ia.waybackRuns({ run: need('a run name'), stop: true }))
      case 'items': return print(await ia.searchArchiveItems({ query: need('search words'), mediatype: options.mediatype, collection: options.collection, sort: options.sort, rows: options.limit }))
      case 'item': return print(await ia.getArchiveItem({ identifier: need('an identifier'), files: options.limit }))
      case 'file': {
        if (!options.extra) throw new Error('luca internet-archive file <identifier> <file name>')
        return print(await ia.downloadArchiveFile({ identifier: need('an identifier'), name: options.extra }))
      }
      case 'pacing': return print(await ia.archivePacing())
      case 'run': {
        const p = await ia.runDownload(need('a run name'), (line: string) => ui.print(`${new Date().toISOString()} ${line}`))
        if (p.state === 'failed') process.exitCode = 1
        return
      }
      default:
        ui.print.cyan('\n  luca internet-archive — the Wayback Machine and archive.org\n')
        ui.print('  captures <url> [--match domain] [--from 2016 --to 2018] [--types application/pdf] [--collapse url]')
        ui.print('  size <url> [--match domain] ...      closest <url> [--date 2016-06]')
        ui.print('  read <wayback link>   links <wayback link> [--kinds file,image]   save <wayback link>')
        ui.print('  download <url> [--match domain] [--from --to] [--types ...] [--every] [--max N] [--name x]')
        ui.print('  runs [name]   stop <name>   pacing')
        ui.print('  items "<words>" [--mediatype texts]   item <identifier>   file <identifier> <name>\n')
    }
  } catch (err: any) {
    ui.print.red(`\n  ${err?.message || err}\n`)
    process.exitCode = 1
  }
}

export default run
