import { describe, expect, test } from 'bun:test'
import {
  galleryDlDownloadArgs, galleryDlProbeArgs, lastError, mediaUrl, runName, runState, summarizeGalleryDl, summarizeYtDlp, ytDlpDownloadArgs, ytDlpProbeArgs,
} from '../lib/media-downloads.ts'

describe('media downloads', () => {
  test('a URL without a scheme gets https', () => {
    expect(mediaUrl(' youtu.be/abc ')).toBe('https://youtu.be/abc')
    expect(mediaUrl('http://example.com/v')).toBe('http://example.com/v')
  })

  test('a run is named after the host and what follows it', () => {
    expect(runName('https://www.youtube.com/watch?v=jNQXAC9IVRw')).toBe('youtube.com-watch-v-jNQXAC9IVRw')
    expect(runName('https://example.com/')).toBe('example.com')
    expect(runName(`https://example.com/${'a'.repeat(200)}`).length).toBeLessThanOrEqual(80)
  })

  test('a probe never downloads and is cut to the limit', () => {
    const yt = ytDlpProbeArgs('youtube.com/@x/videos', 5)
    expect(yt).toContain('-J')
    expect(yt).toContain('--flat-playlist')
    expect(yt.slice(-3)).toEqual(['--playlist-end', '5', 'https://youtube.com/@x/videos'])
    expect(galleryDlProbeArgs('https://x.org/g', 5)).toEqual(['-j', '--range', '1-5', 'https://x.org/g'])
  })

  test('a yt-dlp download writes into the run folder and keeps an archive to resume from', () => {
    const args = ytDlpDownloadArgs({ url: 'https://x.org/v', dir: '/p/run' })
    expect(args[args.indexOf('-P') + 1]).toBe('/p/run/files')
    expect(args[args.indexOf('--download-archive') + 1]).toBe('/p/run/archive.txt')
    expect(args).toContain('/p/run/manifest.jsonl')
    expect(args.at(-1)).toBe('https://x.org/v')
    for (const flag of ['-x', '-S', '--write-subs', '--playlist-end']) expect(args).not.toContain(flag)
  })

  test('yt-dlp options become flags; audio only wins over a height', () => {
    const args = ytDlpDownloadArgs({ url: 'https://x.org/v', dir: '/p/run', maxHeight: 720, subtitles: ['en.*', 'de'], maxFiles: 3 })
    expect(args[args.indexOf('-S') + 1]).toBe('res:720')
    expect(args[args.indexOf('--sub-langs') + 1]).toBe('en.*,de')
    expect(args[args.indexOf('--playlist-end') + 1]).toBe('3')
    const audio = ytDlpDownloadArgs({ url: 'https://x.org/v', dir: '/p/run', audioOnly: true, maxHeight: 720 })
    expect(audio).toContain('-x')
    expect(audio).not.toContain('-S')
  })

  test('a gallery-dl download keeps its own archive and takes a range', () => {
    expect(galleryDlDownloadArgs({ url: 'https://x.org/g', dir: '/p/run', maxFiles: 25 })).toEqual([
      '-d', '/p/run/files', '--download-archive', '/p/run/archive.sqlite3', '--write-metadata', '--range', '1-25', 'https://x.org/g',
    ])
  })

  test('a video is summarized with the heights on offer and a rough size', () => {
    const v = summarizeYtDlp({
      _type: 'video', id: 'a1', title: 'T', uploader: 'U', extractor_key: 'Youtube', webpage_url: 'https://x.org/v', duration: 19, upload_date: '20050424',
      description: 'd'.repeat(700),
      formats: [
        { vcodec: 'none', acodec: 'opus', filesize: 1_000_000 },
        { vcodec: 'avc1', acodec: 'none', height: 240, filesize: 2_000_000 },
        { vcodec: 'vp9', acodec: 'none', height: 240, filesize_approx: 3_000_000 },
        { vcodec: 'avc1', acodec: 'none', height: 144, filesize: 500_000 },
      ],
      subtitles: { en: [], de: [] }, automatic_captions: { en: [] },
    }, 20)
    expect(v).toMatchObject({ kind: 'video', id: 'a1', seconds: 19, uploaded: '2005-04-24', heights: [240, 144], audioOnly: true, megabytes: 4, subtitles: ['en', 'de'], autoCaptions: 1 })
    expect(v.description.length).toBe(601)
  })

  test('a playlist is summarized as a list cut to the limit', () => {
    const l = summarizeYtDlp({ _type: 'playlist', title: 'P', playlist_count: 40, entries: [{ id: '1', title: 'a', url: 'u1', duration: 5 }, null, { id: '2', title: 'b', url: 'u2' }] }, 1)
    expect(l).toMatchObject({ kind: 'list', title: 'P', count: 40, shown: 1 })
    expect(l.entries).toEqual([{ id: '1', title: 'a', url: 'u1', seconds: 5 }])
  })

  test('gallery-dl messages become files, followed URLs and errors', () => {
    const g = summarizeGalleryDl([
      [2, { category: 'flickr', subcategory: 'album' }],
      [3, 'https://x.org/a.jpg', { category: 'flickr', subcategory: 'album', filename: 'a', extension: 'jpg', width: 800, height: 600 }],
      [6, 'https://x.org/next', {}],
      [-1, { error: 'HttpError', message: 'rate limited' }],
    ], 20)
    expect(g).toMatchObject({ kind: 'gallery', site: 'flickr', type: 'album', shown: 1, follows: ['https://x.org/next'], errors: ['rate limited'] })
    expect(g.files).toEqual([{ url: 'https://x.org/a.jpg', name: 'a.jpg', size: '800x600' }])
  })

  test('no JSON, an empty answer or only errors is nothing', () => {
    expect(summarizeYtDlp(null, 20)).toEqual({ kind: 'nothing' })
    expect(summarizeGalleryDl([], 20)).toEqual({ kind: 'nothing' })
    expect(summarizeGalleryDl(null, 20)).toEqual({ kind: 'nothing' })
    expect(summarizeGalleryDl([[-1, { message: 'gone' }]], 20)).toEqual({ kind: 'nothing', errors: ['gone'] })
  })

  test('the reason a tool failed is its last error line', () => {
    expect(lastError('WARNING: slow\nERROR: [youtube] x: This video is unavailable\n')).toBe('[youtube] x: This video is unavailable')
    expect(lastError("[gallery-dl][error] Unsupported URL 'https://x.org'")).toBe("[gallery-dl][error] Unsupported URL 'https://x.org'")
    expect(lastError('')).toBe('')
  })

  test('a run state comes from the process, its exit code, a STOP file and what it saved', () => {
    expect(runState({ alive: true, exitCode: null, stopped: false, saved: 0 })).toBe('downloading')
    expect(runState({ alive: false, exitCode: 0, stopped: false, saved: 0 })).toBe('done')
    expect(runState({ alive: false, exitCode: 1, stopped: false, saved: 3 })).toBe('done with errors')
    expect(runState({ alive: false, exitCode: 1, stopped: false, saved: 0 })).toBe('failed')
    expect(runState({ alive: false, exitCode: null, stopped: true, saved: 1 })).toBe('stopped')
    expect(runState({ alive: false, exitCode: null, stopped: false, saved: 1 })).toMatch(/^ended early/)
  })
})
