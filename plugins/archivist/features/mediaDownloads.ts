import { z } from 'zod'
import { Feature, FeatureStateSchema, FeatureOptionsSchema } from 'luca'
import {
  TOOLS, galleryDlDownloadArgs, galleryDlProbeArgs, lastError, mediaUrl, runName, runState, summarizeGalleryDl, summarizeYtDlp, ytDlpDownloadArgs, ytDlpProbeArgs,
  type DownloadOptions, type Tool,
} from '../lib/media-downloads.ts'

declare module 'luca' {
  interface AvailableFeatures {
    mediaDownloads: typeof MediaDownloads
  }
}

export const MediaDownloadsStateSchema = FeatureStateSchema.extend({})
export const MediaDownloadsOptionsSchema = FeatureOptionsSchema.extend({
  outDir: z.string().default('media/internet-archive/downloads').describe('Where runs save, relative to the project: one folder per run'),
  logDir: z.string().default('logs/media-downloads').describe('Where background runs log'),
  ytDlp: z.string().optional().describe('The yt-dlp binary. Default: YT_DLP_BIN, else yt-dlp on the PATH'),
  galleryDl: z.string().optional().describe('The gallery-dl binary. Default: GALLERY_DL_BIN, else gallery-dl on the PATH'),
})
export type MediaDownloadsOptions = z.infer<typeof MediaDownloadsOptionsSchema>

/** One background download: what it fetches, with which tool, where it writes, and the process doing it. */
export type MediaRun = {
  id: string
  /** The process group of the shell that runs the tool. */
  pid: number | null
  tool: Tool
  url: string
  folder: string
  log: string
  startedAt: string
}

const STORE = 'media-download-runs'

const url = z.string().min(1).describe('The page: a video, a playlist, a channel, a post, a gallery or a profile')
const tool = z.enum(['auto', ...TOOLS]).optional().describe('yt-dlp (video and audio), gallery-dl (pictures and posts), or auto: yt-dlp first, gallery-dl when it finds nothing. Default auto')

const BRIEF = `## Video, audio and galleries on the live web

- \`mediaProbe\` says what a URL holds without downloading: a video (title, uploader, length, sizes on offer, subtitles), a playlist or channel (count and first entries), or a gallery (its first files). Run it first.
- \`mediaDownload\` fetches it in the background into media/internet-archive/downloads/<run>/files, with each item's metadata beside it. \`mediaRuns\` follows or stops it. Starting the same run again resumes it: what is already saved is skipped.
- yt-dlp does video and audio (YouTube, Vimeo, most sites with a player). gallery-dl does pictures and posts (X, Instagram, Reddit, Tumblr, Flickr, Wikimedia). \`tool: "auto"\` tries yt-dlp, then gallery-dl.
- Neither is signed in. A private, age-gated or login-only page fails; say so and do not retry it.
- \`mediaTools\` shows which of the two are installed and their versions. Sites change often: when a site that worked fails with an extractor error, the tool is probably out of date.`

/**
 * Video, audio and picture galleries from the live web, for assistants: yt-dlp and gallery-dl
 * behind one set of tools. Probe a URL without downloading, download it in the background into
 * one folder per run, follow or stop the run, and resume it by starting it again. Both binaries
 * must be installed on the machine; `mediaTools` says which are. Rules are pure in
 * `lib/media-downloads.ts`. `luca media-downloads` is the same from the shell.
 *
 * @example
 * ```typescript
 * const media = container.feature('mediaDownloads')
 * const what = await media.mediaProbe({ url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' })
 * const run = await media.mediaDownload({ url: what.url, maxHeight: 720 })
 * await media.mediaRuns({ run: run.id })
 * ```
 */
export class MediaDownloads extends Feature<z.infer<typeof MediaDownloadsStateSchema>, MediaDownloadsOptions> {
  static override shortcut = 'features.mediaDownloads' as const
  static override stability = 'experimental' as const
  static override stateSchema = MediaDownloadsStateSchema
  static override optionsSchema = MediaDownloadsOptionsSchema
  static override description = 'Video, audio and galleries from the live web for assistants: yt-dlp and gallery-dl, probe a URL, download in the background, follow and resume runs'
  static { Feature.register(this, 'mediaDownloads') }

  static override tools = {
    mediaProbe: {
      description: 'What a URL holds, without downloading: a video (title, uploader, length, heights on offer, rough size, subtitles), a playlist or channel (count and first entries), or a gallery (its first files). Says which tool read it.',
      schema: z.object({
        url, tool,
        limit: z.number().int().min(1).max(200).optional().describe('Most entries of a list or files of a gallery to give back. Default 20'),
      }),
    },
    mediaDownload: {
      description: 'Download a video, a playlist, a channel or a gallery in the background into media/internet-archive/downloads/<run>/files, with metadata beside each file. Starting a run with the same name again resumes it. Follow it with mediaRuns. Not for one plain file with a direct link (saveWebFile does that).',
      schema: z.object({
        url, tool,
        name: z.string().optional().describe('The run\'s name (its folder). Default from the URL'),
        maxFiles: z.number().int().min(1).optional().describe('Only the first this many items of a playlist, channel or gallery. Default all'),
        audioOnly: z.boolean().optional().describe('yt-dlp: keep only the audio. Default false'),
        maxHeight: z.number().int().min(144).optional().describe('yt-dlp: the tallest video to take, e.g. 720. Default the best on offer'),
        subtitles: z.array(z.string()).optional().describe('yt-dlp: subtitle languages to save beside the video, e.g. ["en.*"] or ["all"]. Default none'),
      }),
    },
    mediaRuns: {
      description: 'Background media downloads: one run in full (state, files saved, the end of its log, the newest files) or every run. stop: true ends a running one; mediaDownload with the same name resumes it.',
      schema: z.object({
        run: z.string().optional().describe('The run\'s name. Without it, every run'),
        stop: z.boolean().optional().describe('Stop this run'),
      }),
    },
    mediaTools: {
      description: 'Which download tools this machine has (yt-dlp, gallery-dl, and ffmpeg, which yt-dlp needs to merge video with audio): installed or not, version, and how to install or update.',
      schema: z.object({}),
    },
  }

  private bin(t: Tool): string {
    return t === 'yt-dlp' ? this.options.ytDlp || process.env.YT_DLP_BIN || 'yt-dlp' : this.options.galleryDl || process.env.GALLERY_DL_BIN || 'gallery-dl'
  }

  private store() {
    return this.container.store(STORE, { initial: { runs: [] as MediaRun[] } })
  }

  private async version(command: string, args = ['--version']): Promise<string | null> {
    const r = await this.container.feature('proc').spawnAndCapture(command, args).catch(() => null)
    if (!r || r.exitCode !== 0) return null
    return String(r.stdout || '').trim().split('\n')[0] || null
  }

  /**
   * Which download tools this machine has: yt-dlp, gallery-dl and ffmpeg (yt-dlp needs it to merge
   * a video with its audio and to extract audio), each with its version and how to install or update it.
   *
   * @returns `{ 'yt-dlp': { installed, version?, bin, update | install }, 'gallery-dl': { ... }, ffmpeg: { installed, version? } }`.
   * @example
   * ```typescript
   * const tools = await container.feature('mediaDownloads').mediaTools()
   * if (!tools['gallery-dl'].installed) console.log(tools['gallery-dl'].install) // 'brew install gallery-dl, or pipx install gallery-dl'
   * ```
   */
  async mediaTools() {
    const [yt, gdl, ffmpeg] = await Promise.all([this.version(this.bin('yt-dlp')), this.version(this.bin('gallery-dl')), this.version('ffmpeg', ['-version'])])
    const entry = (t: Tool, version: string | null) => version
      ? { installed: true, version, bin: this.bin(t), update: `brew upgrade ${t}, or pipx upgrade ${t}` }
      : { installed: false, bin: this.bin(t), install: `brew install ${t}, or pipx install ${t}` }
    return {
      'yt-dlp': entry('yt-dlp', yt),
      'gallery-dl': entry('gallery-dl', gdl),
      ffmpeg: ffmpeg ? { installed: true, version: ffmpeg.replace(/^ffmpeg version (\S+).*/, '$1') } : { installed: false, install: 'brew install ffmpeg' },
    }
  }

  private async probeWith(t: Tool, target: string, limit: number): Promise<Record<string, any>> {
    const proc = this.container.feature('proc')
    const args = t === 'yt-dlp' ? ytDlpProbeArgs(target, limit) : galleryDlProbeArgs(target, limit)
    const r = await proc.spawnAndCapture(this.bin(t), args).catch((err: any) => ({ exitCode: 127, stdout: '', stderr: '', error: err }))
    // Not installed looks like a failed spawn, never like an answer.
    if (r.error && !String(r.stdout || '').trim()) {
      if ((await this.version(this.bin(t))) == null) return { kind: 'nothing', error: `${t} is not installed (${this.bin(t)}). mediaTools says how to install it.` }
    }
    let json: any = null
    try { json = JSON.parse(String(r.stdout || 'null')) } catch { /* an error message, not JSON */ }
    const out = t === 'yt-dlp' ? summarizeYtDlp(json, limit) : summarizeGalleryDl(json, limit)
    if (out.kind === 'nothing') out.error = out.errors?.[0] || lastError(String(r.stderr || '')) || `${t} found nothing to download`
    return out
  }

  /**
   * What a URL holds, without downloading anything: a video, a playlist or channel, or a gallery.
   * With `tool: 'auto'` yt-dlp reads it first and gallery-dl only when yt-dlp finds nothing.
   *
   * @param args `url`, `tool` (auto, yt-dlp, gallery-dl; default auto), `limit` (most entries or files to give back, default 20).
   * @returns `{ tool, kind: 'video', title, uploader, seconds, uploaded, heights, megabytes, subtitles, ... }`, `{ tool, kind: 'list', title, count, entries }`, `{ tool, kind: 'gallery', site, shown, files }`, or `{ kind: 'nothing', url, errors }` with each tool's reason.
   * @example
   * ```typescript
   * const media = container.feature('mediaDownloads')
   * const video = await media.mediaProbe({ url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' })
   * // { tool: 'yt-dlp', kind: 'video', title: 'Me at the zoo', seconds: 19, heights: [240, 144], ... }
   * const channel = await media.mediaProbe({ url: 'https://www.youtube.com/@jawed/videos', limit: 5 })
   * const gallery = await media.mediaProbe({ url: 'https://commons.wikimedia.org/wiki/Category:Apollo_11', tool: 'gallery-dl' })
   * ```
   */
  async mediaProbe(args: { url: string; tool?: Tool | 'auto'; limit?: number }): Promise<Record<string, any>> {
    const target = mediaUrl(args.url)
    const limit = args.limit ?? 20
    const order: Tool[] = !args.tool || args.tool === 'auto' ? [...TOOLS] : [args.tool]
    const errors: Record<string, string> = {}
    for (const t of order) {
      const r = await this.probeWith(t, target, limit)
      if (r.kind !== 'nothing') return { tool: t, ...r }
      errors[t] = r.error
    }
    return { kind: 'nothing', url: target, errors }
  }

  private running(pid: number | null): boolean {
    if (!pid) return false
    try { process.kill(pid, 0); return true } catch { return false }
  }

  /**
   * Download a video, a playlist, a channel or a gallery in the background, into
   * `<outDir>/<name>/files` with each item's metadata beside it. The tool runs detached and outlives
   * this process. Starting the same name again resumes it (the run's download archive skips what is
   * saved); a run already working is left alone. With `tool: 'auto'` the URL is probed first to pick the tool.
   *
   * @param args `url`, `tool` (default auto), `name` (default from the URL), `maxFiles`, and for yt-dlp `audioOnly`, `maxHeight`, `subtitles`.
   * @returns `{ id, started, resumed, tool, folder, log, note }`, `{ id, already: true }` when that run is working, or `{ started: false, error }` when no tool can read the URL.
   * @example
   * ```typescript
   * const media = container.feature('mediaDownloads')
   * const run = await media.mediaDownload({ url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', maxHeight: 720, subtitles: ['en.*'] })
   * // { id: 'youtube.com-watch-v-jNQXAC9IVRw', started: true, tool: 'yt-dlp', folder: 'media/internet-archive/downloads/youtube.com-watch-v-jNQXAC9IVRw/files', ... }
   *
   * // The newest 25 pictures of a gallery
   * await media.mediaDownload({ url: 'https://commons.wikimedia.org/wiki/Category:Apollo_11', tool: 'gallery-dl', maxFiles: 25, name: 'apollo-11' })
   * ```
   */
  async mediaDownload(args: { url: string; tool?: Tool | 'auto'; name?: string; maxFiles?: number; audioOnly?: boolean; maxHeight?: number; subtitles?: string[] }) {
    const target = mediaUrl(args.url)
    const name = (args.name || runName(target)).replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80)
    const { runs = [] } = (await this.store().read()) as any
    const old = (runs as MediaRun[]).find((r) => r.id === name)
    if (old && this.running(old.pid)) return { id: name, already: true, note: 'That run is working. Follow it with mediaRuns.' }

    // A resumed run keeps its tool: the two keep different archives of what is saved.
    let t: Tool
    if (args.tool && args.tool !== 'auto') t = args.tool
    else if (old && old.url === target) t = old.tool
    else {
      const probe = await this.mediaProbe({ url: target, limit: 1 })
      if (probe.kind === 'nothing') return { started: false, url: target, error: 'Neither tool can read this URL.', errors: probe.errors }
      t = probe.tool
    }
    if ((await this.version(this.bin(t))) == null) return { started: false, url: target, error: `${t} is not installed (${this.bin(t)}). mediaTools says how to install it.` }

    const fs = this.container.feature('fs')
    const proc = this.container.feature('proc')
    const folder = [this.options.outDir.replace(/\/+$/, ''), name].join('/')
    const dir = this.container.paths.resolve(folder)
    fs.mkdirp(dir)
    const logDir = this.options.logDir.replace(/\/+$/, '')
    fs.mkdirp(this.container.paths.resolve(logDir))
    const log = `${logDir}/${name}.log`
    const logPath = this.container.paths.resolve(log)
    for (const f of ['STOP', 'exit']) if (fs.exists(`${dir}/${f}`)) await fs.rm(`${dir}/${f}`)

    const opts: DownloadOptions = { url: target, dir, maxFiles: args.maxFiles, audioOnly: args.audioOnly, maxHeight: args.maxHeight, subtitles: args.subtitles }
    const toolArgs = t === 'yt-dlp' ? ytDlpDownloadArgs(opts) : galleryDlDownloadArgs(opts)
    // gallery-dl prints one saved path a line on stdout: that is its manifest. yt-dlp writes its own, so its stdout is the log.
    const out = t === 'gallery-dl' ? `${dir}/files.txt` : logPath
    // The shell is not replaced by the tool (no exec): it stays to write the exit code, which is how a finished run is told from a killed one.
    const script = 'log="$1"; out="$2"; code="$3"; shift 3; "$@" >> "$out" 2>> "$log"; echo $? > "$code"'
    const child = proc.spawn('sh', ['-c', script, 'sh', logPath, out, `${dir}/exit`, this.bin(t), ...toolArgs], { cwd: this.container.cwd, detached: true, stdout: 'ignore', stderr: 'ignore' })
    child.unref?.()
    const record: MediaRun = { id: name, pid: child.pid ?? null, tool: t, url: target, folder, log, startedAt: new Date().toISOString() }
    await this.store().update((s: any) => { s.runs = [record, ...(s.runs || []).filter((r: MediaRun) => r.id !== name)].slice(0, 200) })
    return {
      id: name, started: true, resumed: !!old, tool: t, folder: `${folder}/files`, log,
      note: 'Follow it with mediaRuns({ run }). A long video or a whole channel takes a while; what is saved is skipped when the run is started again.',
    }
  }

  /** The paths a run saved, oldest first, relative to the project. */
  private saved(r: MediaRun): string[] {
    const fs = this.container.feature('fs')
    const dir = this.container.paths.resolve(r.folder)
    const lines = (file: string) => (fs.exists(file) ? String(fs.readFile(file)).split('\n').filter((l) => l.trim()) : [])
    const rel = (p: string) => (p.startsWith(`${dir}/`) ? `${r.folder}/${p.slice(dir.length + 1)}` : p)
    if (r.tool === 'gallery-dl') return lines(`${dir}/files.txt`).filter((l) => !l.startsWith('#')).map((l) => rel(l.trim()))
    return lines(`${dir}/manifest.jsonl`).map((l) => { try { return rel(JSON.parse(l).filepath) } catch { return null } }).filter(Boolean) as string[]
  }

  private view(r: MediaRun, full: boolean) {
    const fs = this.container.feature('fs')
    const dir = this.container.paths.resolve(r.folder)
    const exit = fs.exists(`${dir}/exit`) ? Number(String(fs.readFile(`${dir}/exit`)).trim()) : null
    const saved = this.saved(r)
    const out: Record<string, any> = {
      id: r.id, tool: r.tool, url: r.url, folder: `${r.folder}/files`, startedAt: r.startedAt,
      state: runState({ alive: this.running(r.pid), exitCode: Number.isNaN(exit) ? null : exit, stopped: fs.exists(`${dir}/STOP`), saved: saved.length }),
      saved: saved.length,
    }
    if (full) {
      const logPath = this.container.paths.resolve(r.log)
      out.log = fs.exists(logPath) ? String(fs.readFile(logPath)).split('\n').filter((l) => l.trim()).slice(-15).join('\n') : ''
      out.newest = saved.slice(-10)
    }
    return out
  }

  /**
   * Background media downloads: one run in full (state, files saved, the end of its log, the newest
   * files) or the 30 newest runs. `stop: true` ends the run's processes; `mediaDownload` with the
   * same name resumes it.
   *
   * @param args `run` (a name; without it, every run) and `stop`.
   * @returns `{ runs: [...] }`, or one run's view `{ id, tool, url, folder, state, saved, log, newest }`. `state` is downloading, done, done with errors, failed, stopped, or ended early.
   * @example
   * ```typescript
   * const media = container.feature('mediaDownloads')
   * const { runs } = await media.mediaRuns()
   * const one = await media.mediaRuns({ run: 'youtube.com-watch-v-jNQXAC9IVRw' })
   * console.log(one.state, one.saved, one.newest)
   * await media.mediaRuns({ run: 'apollo-11', stop: true })
   * ```
   */
  async mediaRuns(args: { run?: string; stop?: boolean } = {}) {
    const { runs = [] } = (await this.store().read()) as any
    if (!args.run) return { runs: (runs as MediaRun[]).slice(0, 30).map((r) => this.view(r, false)) }
    const r = (runs as MediaRun[]).find((x) => x.id === args.run)
    if (!r) throw new Error(`No media download run ${args.run}`)
    if (args.stop) {
      const fs = this.container.feature('fs')
      if (!this.running(r.pid)) return { ...this.view(r, false), note: 'It was not running.' }
      fs.writeFileSync(this.container.paths.resolve(r.folder, 'STOP'), new Date().toISOString())
      // The run was started detached, so its pid is a process group: the shell and the tool end together.
      try { process.kill(-r.pid!, 'SIGTERM') } catch { try { process.kill(r.pid!, 'SIGTERM') } catch { /* gone already */ } }
      return { id: r.id, stopping: true, note: 'Stopped. A file cut off part way stays as a .part file and is finished when mediaDownload starts the same name again.' }
    }
    return this.view(r, true)
  }

  /**
   * Adds the media brief (what each tool is for, and that neither is signed in) to the system
   * prompt of an assistant that takes this feature's tools.
   *
   * @param consumer The assistant taking the tools.
   * @example
   * ```typescript
   * assistant.use(container.feature('mediaDownloads'))
   * ```
   */
  override setupToolsConsumer(consumer: any) {
    if (typeof consumer.addSystemPromptExtension === 'function') consumer.addSystemPromptExtension('mediaDownloads', BRIEF)
  }
}

export default MediaDownloads
