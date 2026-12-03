import { z } from 'zod'
import { Feature } from '../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import type { Helper } from '../../helper.js'

export const PdfReaderStateSchema = FeatureStateSchema.extend({
  lastPath: z.string().optional().describe('Path of the most recent PDF that was read, if it came from a file'),
  lastPageCount: z.number().optional().describe('Page count of the most recent PDF that was read'),
  lastError: z.string().optional().describe('Most recent error message, if any'),
})

export const PdfReaderOptionsSchema = FeatureOptionsSchema.extend({})

export const PdfReaderEventsSchema = FeatureEventsSchema.extend({
  read: z.tuple([
    z.string().describe('The file path, or "<bytes>" when raw bytes were passed'),
    z.number().describe('Number of pages in the document'),
  ]).describe('Emitted after a PDF is opened and read successfully'),
  error: z.tuple([
    z.any().describe('The error that occurred'),
  ]).describe('Emitted when a PDF cannot be read'),
})

export type PdfReaderState = z.infer<typeof PdfReaderStateSchema>
export type PdfReaderOptions = z.infer<typeof PdfReaderOptionsSchema>

/** A file path (relative to the container cwd, or absolute) or the raw bytes of a PDF. */
export type PdfSource = string | Uint8Array | ArrayBuffer

/** Options that pick a page range. Page numbers start at 1 and the range is inclusive. */
export interface PdfPageRange {
  /** First page to read. Defaults to 1. */
  startPage?: number
  /** Last page to read. Defaults to the last page. */
  endPage?: number
}

/** The text of one page. */
export interface PdfPageText {
  /** Page number, starting at 1. */
  page: number
  /** The text on the page. Empty when the page has no text layer. */
  text: string
}

/** Document info read from the PDF's info dictionary. Missing fields are undefined. */
export interface PdfInfo {
  pageCount: number
  title?: string
  author?: string
  subject?: string
  keywords?: string
  creator?: string
  producer?: string
  creationDate?: string
  modificationDate?: string
}

/**
 * Reads text and document info out of PDF files.
 *
 * It uses pdf.js (through `unpdf`), which is pure JavaScript, so it works the
 * same in a script and in the compiled `luca` binary. It reads the text layer
 * of the PDF only. A scanned PDF (pages that are only images) has no text
 * layer, so those pages come back empty. `pages()` reports them
 * in `emptyPages` so you can tell "no text" from "nothing on the page".
 *
 * Every method takes a file path or the raw bytes of a PDF.
 *
 * Assistants get two tools through `assistant.use(container.feature('pdfReader'))`:
 * `readPdf` (text, with an optional page range) and `pdfInfo` (page count and metadata).
 *
 * @example
 * ```typescript
 * const pdf = container.feature('pdfReader')
 *
 * const info = await pdf.info('docs/contract.pdf')
 * console.log(info.pageCount, info.title)
 *
 * // All the text, pages joined with blank lines
 * const text = await pdf.text('docs/contract.pdf')
 *
 * // Text page by page, for pages 2 to 4
 * const { pages, emptyPages } = await pdf.pages('docs/contract.pdf', { startPage: 2, endPage: 4 })
 * if (emptyPages.length) console.log('No text layer on pages', emptyPages)
 * ```
 *
 * @extends Feature
 */
export class PdfReader extends Feature<PdfReaderState, PdfReaderOptions> {
  static override shortcut = 'features.pdfReader' as const
  static override stability = 'experimental' as const
  static override category = 'content-nlp' as const
  static override stateSchema = PdfReaderStateSchema
  static override optionsSchema = PdfReaderOptionsSchema
  static override eventsSchema = PdfReaderEventsSchema
  static { Feature.register(this, 'pdfReader') }

  static override tools: Record<string, { schema: z.ZodType; description?: string; handler?: Function }> = {
    readPdf: {
      description: 'Read the text of a PDF file. Each page is marked with "--- page N ---". Use startPage and endPage to read part of a long document. Pages with no text layer (scanned images) are listed at the end.',
      schema: z.object({
        path: z.string().describe('Path to the PDF file'),
        startPage: z.number().optional().describe('First page to read, starting at 1. Defaults to 1'),
        endPage: z.number().optional().describe('Last page to read, inclusive. Defaults to the last page'),
      }).describe('Read the text of a PDF file.'),
      handler: async (args: { path: string; startPage?: number; endPage?: number }, pdf: PdfReader) => {
        try {
          const result = await pdf.pages(args.path, { startPage: args.startPage, endPage: args.endPage })
          const body = result.pages.map((p) => `--- page ${p.page} ---\n${p.text}`).join('\n\n')
          const header = `${args.path}: ${result.pageCount} pages total, showing ${result.startPage}-${result.endPage}`
          const footer = result.emptyPages.length
            ? `\n\nNo text layer on pages ${result.emptyPages.join(', ')} (probably scanned images).`
            : ''
          return `${header}\n\n${body}${footer}`
        } catch (err: any) {
          return `Error: ${err?.message ?? String(err)}`
        }
      },
    },
    pdfInfo: {
      description: 'Get the page count and metadata (title, author, dates) of a PDF file. Use this before readPdf on a long document to plan which pages to read.',
      schema: z.object({
        path: z.string().describe('Path to the PDF file'),
      }).describe('Get the page count and metadata of a PDF file.'),
      handler: async (args: { path: string }, pdf: PdfReader) => {
        try {
          return JSON.stringify(await pdf.info(args.path), null, 2)
        } catch (err: any) {
          return `Error: ${err?.message ?? String(err)}`
        }
      },
    },
  }

  /**
   * When an assistant uses this feature, tell it how to read long PDFs.
   */
  override setupToolsConsumer(consumer: Helper) {
    if (typeof (consumer as any).addSystemPromptExtension === 'function') {
      (consumer as any).addSystemPromptExtension('pdfReader', [
        '## PDF Tools',
        '',
        'For a long PDF, call `pdfInfo` first, then read it in page ranges with `readPdf`.',
        'Pages with no text layer are scanned images. Tell the user you cannot read them; do not guess their content.',
      ].join('\n'))
    }
  }

  /**
   * Returns the page count and the metadata of a PDF.
   *
   * @param {PdfSource} source - A file path or the raw bytes of a PDF
   * @returns {Promise<PdfInfo>} Page count plus title, author and the other info fields that are set
   *
   * @example
   * ```typescript
   * const info = await container.feature('pdfReader').info('report.pdf')
   * console.log(`${info.title ?? 'Untitled'}: ${info.pageCount} pages`)
   * ```
   */
  async info(source: PdfSource): Promise<PdfInfo> {
    return this.withDocument(source, async (doc, unpdf) => {
      const meta = await unpdf.getMeta(doc)
      const i = (meta.info ?? {}) as unknown as Record<string, unknown>
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined)
      return {
        pageCount: doc.numPages,
        title: str(i.Title),
        author: str(i.Author),
        subject: str(i.Subject),
        keywords: str(i.Keywords),
        creator: str(i.Creator),
        producer: str(i.Producer),
        creationDate: str(i.CreationDate),
        modificationDate: str(i.ModDate),
      }
    })
  }

  /**
   * Returns the text of a PDF page by page.
   *
   * @param {PdfSource} source - A file path or the raw bytes of a PDF
   * @param {PdfPageRange} [range] - Pages to read, starting at 1 and inclusive. Out-of-range values are clamped
   * @returns {Promise<{ pageCount: number; startPage: number; endPage: number; pages: PdfPageText[]; emptyPages: number[] }>} The pages read, and the page numbers that had no text
   *
   * @example
   * ```typescript
   * const { pages, emptyPages } = await container.feature('pdfReader').pages('scan.pdf')
   * for (const p of pages) console.log(p.page, p.text.slice(0, 80))
   * if (emptyPages.length) console.log('Probably scanned:', emptyPages)
   * ```
   */
  async pages(source: PdfSource, range: PdfPageRange = {}) {
    return this.withDocument(source, async (doc) => {
      const pageCount = doc.numPages
      const startPage = clamp(Math.floor(range.startPage ?? 1), 1, pageCount)
      const endPage = clamp(Math.floor(range.endPage ?? pageCount), startPage, pageCount)

      const pages: PdfPageText[] = []
      for (let n = startPage; n <= endPage; n++) {
        const page = await doc.getPage(n)
        const content = await page.getTextContent()
        pages.push({ page: n, text: joinTextItems(content.items as any[]) })
        page.cleanup()
      }

      const emptyPages = pages.filter((p) => !p.text.trim()).map((p) => p.page)
      return { pageCount, startPage, endPage, pages, emptyPages }
    })
  }

  /**
   * Returns the text of a PDF as one string, with pages joined by a blank line.
   *
   * @param {PdfSource} source - A file path or the raw bytes of a PDF
   * @param {PdfPageRange} [range] - Pages to read, starting at 1 and inclusive
   * @returns {Promise<string>} The text of the selected pages
   *
   * @example
   * ```typescript
   * const text = await container.feature('pdfReader').text('paper.pdf', { endPage: 3 })
   * ```
   */
  async text(source: PdfSource, range: PdfPageRange = {}): Promise<string> {
    const { pages } = await this.pages(source, range)
    return pages.map((p) => p.text).join('\n\n')
  }

  /**
   * Opens the PDF, runs fn, then always destroys the document so pdf.js frees its memory.
   */
  private async withDocument<T>(source: PdfSource, fn: (doc: any, unpdf: typeof import('unpdf')) => Promise<T>): Promise<T> {
    const label = typeof source === 'string' ? source : '<bytes>'
    let doc: any
    try {
      // Loaded lazily: pdf.js is large and most processes never read a PDF.
      const unpdf = await import('unpdf')
      // verbosity 0: pdf.js otherwise prints font warnings straight to the console.
      doc = await unpdf.getDocumentProxy(await this.toBytes(source), { verbosity: 0 })
      const result = await fn(doc, unpdf)
      this.setState({ lastPath: typeof source === 'string' ? source : undefined, lastPageCount: doc.numPages, lastError: undefined })
      this.emit('read', label, doc.numPages)
      return result
    } catch (err: any) {
      this.setState({ lastError: err?.message ?? String(err) })
      this.emit('error', err)
      throw err
    } finally {
      // pdf.js 5 moved destroy() from the document to its loading task.
      await doc?.loadingTask?.destroy()
    }
  }

  private async toBytes(source: PdfSource): Promise<Uint8Array> {
    if (typeof source === 'string') {
      const fs = this.container.feature('fs')
      const path = this.container.paths.resolve(source)
      if (!(await fs.existsAsync(path))) throw new Error(`PDF not found: ${source}`)
      return new Uint8Array(await fs.readFileAsync(path, null) as Buffer)
    }
    // pdf.js transfers (detaches) the buffer it is given, so always pass a copy
    // and leave the caller's bytes usable.
    return source instanceof ArrayBuffer ? new Uint8Array(source.slice(0)) : new Uint8Array(source)
  }
}

function clamp(n: number, min: number, max: number) {
  return Math.min(Math.max(n, min), max)
}

/**
 * pdf.js returns positioned text runs. hasEOL marks only some line ends, and
 * many PDFs draw each word or table cell as its own run with no space in the
 * string. Gluing the strings gives "opensans13px". So use the run positions:
 * a change in baseline is a new line, and a horizontal gap is a space.
 */
function joinTextItems(items: Array<{ str?: string; hasEOL?: boolean; transform?: number[]; width?: number; height?: number }>): string {
  let out = ''
  let prev: { x: number; y: number; end: number; size: number; eol: boolean } | null = null
  for (const item of items) {
    if (typeof item.str !== 'string') continue
    const t = item.transform ?? [1, 0, 0, 1, 0, 0]
    const x = t[4] ?? 0
    const y = t[5] ?? 0
    const size = Math.abs(t[3] ?? 0) || item.height || 10

    if (prev && !prev.eol && item.str) {
      const tail = out.slice(-1)
      if (Math.abs(y - prev.y) > Math.min(size, prev.size) * 0.5) {
        if (tail !== '\n') out += '\n'
      } else if (isWordGap(x - prev.end, Math.min(size, prev.size)) && !/\s/.test(tail) && !/^\s/.test(item.str)) {
        out += ' '
      }
    }

    out += item.str
    if (item.hasEOL) out += '\n'
    // Empty runs carry no position worth keeping, except a line break.
    if (item.str || item.hasEOL || !prev) {
      prev = { x, y, end: x + (item.width ?? 0), size, eol: !!item.hasEOL }
    }
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * A forward gap wider than a tenth of the font size separates words. A big
 * backward jump also does: forms and tables often draw a value before its
 * label on the same baseline, so the next run starts left of the last one.
 */
function isWordGap(gap: number, size: number): boolean {
  return gap > size * 0.1 || gap < -size
}

export default PdfReader
