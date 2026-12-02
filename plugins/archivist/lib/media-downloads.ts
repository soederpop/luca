// The rules of the mediaDownloads feature, pure: the command lines for yt-dlp and gallery-dl, what
// their JSON answers mean, and the state of a background run. No network and no process here.

export const TOOLS = ['yt-dlp', 'gallery-dl'] as const
export type Tool = (typeof TOOLS)[number]

export type DownloadOptions = {
  url: string
  /** The run's folder, absolute. Files go into `files/` under it. */
  dir: string
  maxFiles?: number
  audioOnly?: boolean
  maxHeight?: number
  subtitles?: string[]
}

/** A URL without a scheme gets https. */
export function mediaUrl(input: string): string {
  const s = input.trim()
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`
}

/** A run's default name: the host and what follows it, safe as a folder name. */
export function runName(url: string): string {
  let host = '', rest = ''
  try {
    const u = new URL(mediaUrl(url))
    host = u.hostname.replace(/^www\./, '')
    rest = `${u.pathname}${u.search}`
  } catch { rest = url }
  const slug = `${host}-${rest}`.replace(/[^a-z0-9._]+/gi, '-').replace(/^-+|-+$/g, '')
  return slug.slice(0, 80).replace(/-+$/, '') || 'download'
}

// ─── yt-dlp ────────────────────────────────────────────────────────────────

/** Metadata only. `--flat-playlist` lists a channel or playlist without opening each video. */
export function ytDlpProbeArgs(url: string, limit: number): string[] {
  return ['-J', '--flat-playlist', '--no-warnings', '--socket-timeout', '20', '--playlist-end', String(limit), mediaUrl(url)]
}

export function ytDlpDownloadArgs(o: DownloadOptions): string[] {
  const args = [
    '--no-colors', '--newline', '--progress-delta', '5',
    '-P', `${o.dir}/files`,
    '-o', '%(extractor)s/%(uploader,channel|unknown)s/%(title).150B [%(id)s].%(ext)s',
    // What makes a second start a resume: an id in here is never fetched again.
    '--download-archive', `${o.dir}/archive.txt`,
    '--write-info-json',
    // One line per finished file, after the merge, so the manifest never names a part file.
    '--print-to-file', 'after_move:%(.{id,title,webpage_url,duration,filepath})j', `${o.dir}/manifest.jsonl`,
  ]
  if (o.audioOnly) args.push('-x')
  else if (o.maxHeight) args.push('-S', `res:${o.maxHeight}`)
  if (o.subtitles?.length) args.push('--write-subs', '--write-auto-subs', '--sub-langs', o.subtitles.join(','))
  if (o.maxFiles) args.push('--playlist-end', String(o.maxFiles))
  args.push(mediaUrl(o.url))
  return args
}

const cut = (s: unknown, n: number) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s)

/** `-J` output as what a model needs: one video with its sizes on offer, or a list with its first entries. */
export function summarizeYtDlp(d: any, limit: number): Record<string, any> {
  if (!d || typeof d !== 'object') return { kind: 'nothing' }
  if (d._type === 'playlist') {
    const entries = (d.entries || []).filter(Boolean)
    return {
      kind: 'list', title: d.title, uploader: d.uploader || d.channel, site: d.extractor_key || d.extractor, url: d.webpage_url,
      // A flat listing cut by --playlist-end does not always know the full count.
      count: d.playlist_count ?? entries.length, shown: Math.min(entries.length, limit),
      entries: entries.slice(0, limit).map((e: any) => ({ id: e.id, title: e.title, url: e.url || e.webpage_url, seconds: e.duration ?? undefined })),
    }
  }
  const formats: any[] = d.formats || []
  const video = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.height)
  const heights = [...new Set(video.map((f) => f.height as number))].sort((a, b) => b - a)
  const size = (f: any) => f?.filesize || f?.filesize_approx || 0
  const biggest = (fs: any[]) => fs.reduce((m, f) => Math.max(m, size(f)), 0)
  const megabytes = Math.round((biggest(video.filter((f) => f.height === heights[0])) + biggest(formats.filter((f) => f.vcodec === 'none'))) / 1e5) / 10
  return {
    kind: 'video', id: d.id, title: d.title, uploader: d.uploader || d.channel, site: d.extractor_key || d.extractor, url: d.webpage_url,
    seconds: d.duration, uploaded: d.upload_date ? `${d.upload_date.slice(0, 4)}-${d.upload_date.slice(4, 6)}-${d.upload_date.slice(6, 8)}` : undefined,
    views: d.view_count, live: d.is_live || undefined,
    description: cut(d.description, 600),
    heights, audioOnly: formats.some((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none'),
    ...(megabytes ? { megabytes } : {}),
    subtitles: Object.keys(d.subtitles || {}).slice(0, 30), autoCaptions: Object.keys(d.automatic_captions || {}).length,
  }
}

// ─── gallery-dl ────────────────────────────────────────────────────────────

/** Metadata only: `-j` prints the messages a download would act on, as one JSON array. */
export function galleryDlProbeArgs(url: string, limit: number): string[] {
  return ['-j', '--range', `1-${limit}`, mediaUrl(url)]
}

export function galleryDlDownloadArgs(o: DownloadOptions): string[] {
  const args = ['-d', `${o.dir}/files`, '--download-archive', `${o.dir}/archive.sqlite3`, '--write-metadata']
  if (o.maxFiles) args.push('--range', `1-${o.maxFiles}`)
  args.push(mediaUrl(o.url))
  return args
}

/** gallery-dl's `-j` messages: 2 is a folder, 3 a file, 6 another URL it would follow, -1 an error. */
export function summarizeGalleryDl(messages: any, limit: number): Record<string, any> {
  const list: any[] = Array.isArray(messages) ? messages.filter(Array.isArray) : []
  const files = list.filter((m) => m[0] === 3)
  const queued = list.filter((m) => m[0] === 6)
  const errors = list.filter((m) => m[0] === -1).map((m) => m[1]?.message || m[1]?.error || String(m[1]))
  const meta = files[0]?.[2] || list.find((m) => m[0] === 2)?.[1] || queued[0]?.[2] || {}
  if (!files.length && !queued.length) return { kind: 'nothing', ...(errors.length ? { errors } : {}) }
  return {
    kind: 'gallery', site: meta.category, type: meta.subcategory,
    // --range cuts the listing, so this is how many were looked at, not how many exist.
    shown: files.length,
    files: files.slice(0, limit).map((m) => {
      const k = m[2] || {}
      const name = k.filename && k.extension ? `${k.filename}.${k.extension}` : undefined
      return { url: m[1], ...(name ? { name } : {}), ...(k.width && k.height ? { size: `${k.width}x${k.height}` } : {}), ...(k.date ? { date: k.date } : {}) }
    }),
    ...(queued.length ? { follows: queued.slice(0, limit).map((m) => m[1]) } : {}),
    ...(errors.length ? { errors } : {}),
  }
}

// ─── Both ──────────────────────────────────────────────────────────────────

/** The line of a tool's stderr that says why it failed. */
export function lastError(stderr: string): string {
  const lines = String(stderr || '').split('\n').map((l) => l.trim()).filter(Boolean)
  const err = lines.reverse().find((l) => /^ERROR:|\[error\]/i.test(l)) || lines[0] || ''
  return err.replace(/^ERROR:\s*/, '').slice(0, 400)
}

export type RunState = 'downloading' | 'done' | 'done with errors' | 'failed' | 'stopped' | 'ended early (start it again to resume)'

/** A run's state from what is on disk: the process, its exit code, a STOP file, and what it saved. */
export function runState(r: { alive: boolean; exitCode: number | null; stopped: boolean; saved: number }): RunState {
  if (r.alive) return 'downloading'
  if (r.exitCode === 0) return 'done'
  if (r.exitCode == null) return r.stopped ? 'stopped' : 'ended early (start it again to resume)'
  // Both tools exit non-zero when any one item failed, so files on disk decide which it was.
  return r.saved ? 'done with errors' : 'failed'
}
