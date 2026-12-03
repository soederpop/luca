import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { NodeContainer } from '../src/node/container'

/**
 * Builds a small valid PDF by hand so the test needs no fixture file.
 * Each entry in pageTexts is one page; null makes a page with no text layer,
 * which is how a scanned page looks to a text extractor.
 */
function makePdf(pageTexts: (string | null | { raw: string })[], title?: string): Uint8Array {
  const objects: string[] = []
  const add = (body: string) => { objects.push(body); return objects.length }

  const catalogId = add('') // filled in below
  const pagesId = add('')
  const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const infoId = title ? add(`<< /Title (${title}) /Author (Test Author) >>`) : 0

  const pageIds: number[] = []
  for (const text of pageTexts) {
    const stream = text === null ? '' : typeof text === 'object' ? text.raw : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
    const contentId = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
    pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`))
  }
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`

  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefAt = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R${infoId ? ` /Info ${infoId} 0 R` : ''} >>\nstartxref\n${xrefAt}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

describe('pdfReader', () => {
  const container = new NodeContainer()
  const pdf = container.feature('pdfReader')
  const fs = container.feature('fs')
  const dir = container.paths.resolve(container.feature('os').tmpdir, `luca-pdf-test-${container.utils.uuid()}`)
  const file = container.paths.resolve(dir, 'doc.pdf')

  beforeAll(() => {
    fs.ensureFolder(dir)
    fs.writeFile(file, Buffer.from(makePdf(['Hello page one', 'Second page text', null], 'My Doc')))
  })

  afterAll(async () => {
    await fs.rmdir(dir)
  })

  it('reads info and page count', async () => {
    const info = await pdf.info(file)
    expect(info.pageCount).toBe(3)
    expect(info.title).toBe('My Doc')
    expect(info.author).toBe('Test Author')
  })

  it('reads text page by page and flags pages with no text', async () => {
    const result = await pdf.pages(file)
    expect(result.pageCount).toBe(3)
    expect(result.pages.map((p) => p.text)).toEqual(['Hello page one', 'Second page text', ''])
    expect(result.emptyPages).toEqual([3])
  })

  it('honors and clamps a page range', async () => {
    expect(await pdf.text(file, { startPage: 2, endPage: 2 })).toBe('Second page text')
    const result = await pdf.pages(file, { startPage: 0, endPage: 99 })
    expect([result.startPage, result.endPage]).toEqual([1, 3])
  })

  it('accepts raw bytes without detaching the caller buffer', async () => {
    const bytes = makePdf(['From bytes'])
    expect(await pdf.text(bytes)).toBe('From bytes')
    expect(bytes.byteLength).toBeGreaterThan(0)
    expect(await pdf.text(bytes)).toBe('From bytes')
  })

  it('throws a clear error for a missing file', async () => {
    await expect(pdf.info('does/not/exist.pdf')).rejects.toThrow('PDF not found')
  })

  it('exposes readPdf and pdfInfo tools', async () => {
    const { schemas, handlers } = pdf.toTools()
    expect(Object.keys(schemas).sort()).toEqual(['pdfInfo', 'readPdf'])
    const out = await handlers.readPdf({ path: file, startPage: 3 })
    expect(out).toContain('--- page 3 ---')
    expect(out).toContain('No text layer on pages 3')
    expect(await handlers.readPdf({ path: 'nope.pdf' })).toStartWith('Error:')
  })
})

describe('pdfReader text runs', () => {
  const pdf = new NodeContainer().feature('pdfReader')

  // Each word is its own text run with no space in the string, the way many
  // generated PDFs draw words and table cells.
  it('puts a space between separate runs on one line', async () => {
    const raw = 'BT /F1 12 Tf 72 700 Td (Web) Tj ET BT /F1 12 Tf 110 700 Td (fonts) Tj ET'
    expect(await pdf.text(makePdf([{ raw }]))).toBe('Web fonts')
  })

  it('puts a space when a run starts left of the previous one', async () => {
    // A form that draws the value before its label on the same baseline.
    const raw = 'BT /F1 12 Tf 200 700 Td (HSBC) Tj ET BT /F1 12 Tf 72 700 Td (Swift Code:) Tj ET'
    expect(await pdf.text(makePdf([{ raw }]))).toBe('HSBC Swift Code:')
  })

  it('breaks the line when the baseline changes', async () => {
    const raw = 'BT /F1 12 Tf 72 700 Td (First) Tj ET BT /F1 12 Tf 72 680 Td (Second) Tj ET'
    expect(await pdf.text(makePdf([{ raw }]))).toBe('First\nSecond')
  })
})
