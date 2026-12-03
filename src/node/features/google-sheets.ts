import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { sheets as sheetsApi, type sheets_v4 } from 'googleapis/build/src/apis/sheets'
import type { GoogleAuth } from './google-auth.js'

export type SpreadsheetMeta = {
  spreadsheetId: string
  title: string
  locale: string
  sheets: SheetInfo[]
}

export type SheetInfo = {
  sheetId: number
  title: string
  index: number
  rowCount: number
  columnCount: number
}

export const GoogleSheetsStateSchema = FeatureStateSchema.extend({
  lastSpreadsheetId: z.string().optional()
    .describe('Last spreadsheet ID accessed'),
  lastSheetName: z.string().optional()
    .describe('Last sheet/tab name accessed'),
  lastRowCount: z.number().optional()
    .describe('Number of rows returned in last read'),
  lastError: z.string().optional()
    .describe('Last Sheets API error message'),
})
export type GoogleSheetsState = z.infer<typeof GoogleSheetsStateSchema>

export const GoogleSheetsOptionsSchema = FeatureOptionsSchema.extend({
  auth: z.any().describe('An authorized instance of the googleAuth feature').optional(),
  defaultSpreadsheetId: z.string().optional()
    .describe('Default spreadsheet ID for operations'),
})
export type GoogleSheetsOptions = z.infer<typeof GoogleSheetsOptionsSchema>

export const GoogleSheetsEventsSchema = FeatureEventsSchema.extend({
  dataFetched: z.tuple([z.number().describe('Number of rows')])
    .describe('Sheet data was fetched'),
  error: z.tuple([z.any().describe('The error')]).describe('Sheets API error occurred'),
})

/**
 * Google Sheets feature for reading spreadsheet data as JSON, CSV, or raw arrays.
 *
 * Depends on the googleAuth feature for authentication (OAuth2 credentials or a
 * service account with Sheets access). Creates a Sheets v4 API client lazily and
 * provides convenient methods for reading tabular data. Set `defaultSpreadsheetId`
 * once to avoid passing the ID on every call. Numeric cell values come through as
 * strings by default.
 *
 * READ-ONLY. This feature cannot write cells, append rows, add tabs or create
 * spreadsheets. It has no method for any of those, and the default scope is
 * `spreadsheets.readonly`. The `saveAs...` methods write a local file, not the sheet.
 *
 * The spreadsheet ID is the long part of the URL between `/d/` and `/edit`.
 *
 * @example
 * ```typescript
 * // (no-run) requires Google OAuth credentials
 * const sheets = container.feature('googleSheets', {
 *   defaultSpreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms'
 * })
 *
 * // Inspect structure before reading
 * const meta = await sheets.getSpreadsheet()
 * const tabs = await sheets.listSheets()
 * // => [{ title: 'Sheet1', rowCount: 100, ... }]
 *
 * // Read as JSON objects (first row = headers)
 * const data = await sheets.getAsJson('Sheet1')
 * // => [{ name: 'Alice', age: '30' }, { name: 'Bob', age: '25' }]
 *
 * // Read as CSV string
 * const csv = await sheets.getAsCsv('Revenue')
 *
 * // Read a specific range (A1 notation, returns a 2D string array)
 * const values = await sheets.getRange('Sheet1!A1:D10')
 *
 * // Save to file (path resolved relative to the container cwd; returns the resolved path)
 * await sheets.saveAsJson('./data/export.json')
 * ```
 */
export class GoogleSheets extends Feature<GoogleSheetsState, GoogleSheetsOptions> {
  static override shortcut = 'features.googleSheets' as const
  static override stability = 'stable' as const
  static override category = 'google-workspace' as const
  static override stateSchema = GoogleSheetsStateSchema
  static override optionsSchema = GoogleSheetsOptionsSchema
  static override eventsSchema = GoogleSheetsEventsSchema
  static { Feature.register(this, 'googleSheets') }

  private _sheets?: sheets_v4.Sheets

  override get initialState(): GoogleSheetsState {
    return { ...super.initialState }
  }

  /** Access the google-auth feature lazily. */
  get auth(): GoogleAuth {
    if (this.options.auth) {
      return this.options.auth as GoogleAuth
    }

    return this.container.feature('googleAuth') as unknown as GoogleAuth
  }


  /** Get or create the Sheets v4 API client. */
  private async getSheets(): Promise<sheets_v4.Sheets> {
    if (this._sheets) return this._sheets
    const auth = await this.auth.getAuthClient()
    this._sheets = sheetsApi({ version: 'v4', auth: auth as any })
    return this._sheets
  }

  /** Resolve spreadsheet ID from argument or default option. */
  private resolveId(spreadsheetId?: string): string {
    const id = spreadsheetId || this.options.defaultSpreadsheetId
    if (!id) throw new Error('Spreadsheet ID required. Pass it as argument or set options.defaultSpreadsheetId.')
    return id
  }

  /**
   * Get spreadsheet metadata including title, locale, and sheet list. No cell data.
   * Throws 'Spreadsheet ID required' when no id is passed and no default is set.
   *
   * @param spreadsheetId - The spreadsheet ID (defaults to options.defaultSpreadsheetId)
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const sheets = container.feature('googleSheets')
   * const meta = await sheets.getSpreadsheet('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms')
   * // => {
   * //   spreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms',
   * //   title: 'Bike Shop Orders', locale: 'en_US',
   * //   sheets: [{ sheetId: 0, title: 'Orders', index: 0, rowCount: 1000, columnCount: 26 }],
   * // }
   * ```
   */
  async getSpreadsheet(spreadsheetId?: string): Promise<SpreadsheetMeta> {
    const id = this.resolveId(spreadsheetId)
    try {
      const sheets = await this.getSheets()
      const res = await sheets.spreadsheets.get({ spreadsheetId: id })
      const data = res.data

      this.setState({ lastSpreadsheetId: id })
      return {
        spreadsheetId: data.spreadsheetId || id,
        title: data.properties?.title || '',
        locale: data.properties?.locale || 'en_US',
        sheets: (data.sheets || []).map(s => ({
          sheetId: s.properties?.sheetId || 0,
          title: s.properties?.title || '',
          index: s.properties?.index || 0,
          rowCount: s.properties?.gridProperties?.rowCount || 0,
          columnCount: s.properties?.gridProperties?.columnCount || 0,
        })),
      }
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * List all sheets (tabs) in a spreadsheet. `rowCount` and `columnCount` are the size
   * of the grid, not the number of rows that hold data.
   *
   * @param spreadsheetId - The spreadsheet ID (defaults to options.defaultSpreadsheetId)
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const sheets = container.feature('googleSheets', {
   *   defaultSpreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms',
   * })
   * const tabs = await sheets.listSheets()
   * // => [
   * //   { sheetId: 0, title: 'Orders', index: 0, rowCount: 1000, columnCount: 26 },
   * //   { sheetId: 1840213, title: 'Customers', index: 1, rowCount: 200, columnCount: 8 },
   * // ]
   * const rows = await sheets.getAsJson(tabs[1].title)
   * ```
   */
  async listSheets(spreadsheetId?: string): Promise<SheetInfo[]> {
    const meta = await this.getSpreadsheet(spreadsheetId)
    return meta.sheets
  }

  /**
   * Read a range of values from a sheet. Every cell is a string, formatted as the
   * sheet shows it (`'$1,200.00'`, `'1/15/2026'`), so parse numbers and dates yourself.
   * Rows are ragged: Google drops empty cells at the end of a row and empty rows at the
   * end of the range. An empty range gives `[]`.
   *
   * @param range - A1 notation range (e.g. "Sheet1!A1:D10" or "Sheet1" for entire sheet). Put a tab name that has spaces in single quotes: "'Q1 Orders'!A1:C5".
   * @param spreadsheetId - The spreadsheet ID (defaults to options.defaultSpreadsheetId)
   * @returns Raw values as a 2D string array, one inner array per row
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const sheets = container.feature('googleSheets')
   * const id = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms'
   * const values = await sheets.getRange('Orders!A1:C3', id)
   * // => [
   * //   ['order', 'customer', 'total'],
   * //   ['1042', 'Ada', '$120.00'],
   * //   ['1043', 'Sam'],              // the empty last cell is left out
   * // ]
   * const [header, ...rows] = values
   * ```
   */
  async getRange(range: string, spreadsheetId?: string): Promise<string[][]> {
    const id = this.resolveId(spreadsheetId)
    try {
      const sheets = await this.getSheets()
      const res = await sheets.spreadsheets.values.get({
        spreadsheetId: id,
        range,
        valueRenderOption: 'FORMATTED_VALUE',
      })

      const values = (res.data.values || []) as string[][]
      this.setState({
        lastSpreadsheetId: id,
        lastSheetName: range.split('!')[0],
        lastRowCount: values.length,
      })
      this.emit('dataFetched', values.length)
      return values
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * Read a sheet as an array of JSON objects.
   * The first row is treated as headers; subsequent rows become objects keyed by those headers.
   * Every value is a string, and an empty cell is `''`. Returns `[]` when the sheet has
   * only a header row or nothing. Two columns with the same header collapse into one key.
   *
   * @param sheetName - Name of the sheet tab (if omitted, reads the first sheet). An A1 range such as "Orders!A1:C50" also works; its first row is then the header.
   * @param spreadsheetId - The spreadsheet ID (defaults to options.defaultSpreadsheetId)
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const sheets = container.feature('googleSheets')
   * const rows = await sheets.getAsJson('Orders', '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms')
   * // => [
   * //   { order: '1042', customer: 'Ada', total: '$120.00' },
   * //   { order: '1043', customer: 'Sam', total: '' },
   * // ]
   * const sum = rows.reduce((n, r) => n + Number(r.total.replace(/[^0-9.]/g, '')), 0)
   * ```
   */
  async getAsJson<T extends Record<string, any> = Record<string, string>>(
    sheetName?: string,
    spreadsheetId?: string
  ): Promise<T[]> {
    const id = this.resolveId(spreadsheetId)

    // If no sheet name, get the first sheet's name
    let range: string
    if (sheetName) {
      range = sheetName
    } else {
      const meta = await this.getSpreadsheet(id)
      range = meta.sheets[0]?.title || 'Sheet1'
    }

    const values = await this.getRange(range, id)
    if (values.length < 2) return []

    const headers = values[0]!
    return values.slice(1).map(row => {
      const obj: Record<string, string> = {}
      headers.forEach((header, i) => {
        obj[header] = row[i] || ''
      })
      return obj as T
    })
  }

  /**
   * Read a sheet and return it as a CSV string. The header row is the first line.
   * Lines are joined with `\n` and there is no newline at the end. Cells that hold a
   * comma, a quote or a newline are quoted. Short rows are not padded with commas.
   *
   * @param sheetName - Name of the sheet tab (if omitted, reads the first sheet)
   * @param spreadsheetId - The spreadsheet ID (defaults to options.defaultSpreadsheetId)
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const sheets = container.feature('googleSheets')
   * const csv = await sheets.getAsCsv('Orders', '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms')
   * // => 'order,customer,total\n1042,Ada,$120.00\n1043,Sam'
   * ```
   */
  async getAsCsv(sheetName?: string, spreadsheetId?: string): Promise<string> {
    const id = this.resolveId(spreadsheetId)

    let range: string
    if (sheetName) {
      range = sheetName
    } else {
      const meta = await this.getSpreadsheet(id)
      range = meta.sheets[0]?.title || 'Sheet1'
    }

    const values = await this.getRange(range, id)
    return values.map(row =>
      row.map(cell => {
        const str = String(cell)
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
          return `"${str.replace(/"/g, '""')}"`
        }
        return str
      }).join(',')
    ).join('\n')
  }

  /**
   * Download sheet data as JSON and save to a local file. The file holds the same array
   * `getAsJson()` returns, pretty-printed. Note the argument order: the path comes first.
   * It does not create the target folder: call `container.fs.ensureFolder()` first.
   *
   * @param localPath - Local file path (resolved relative to container cwd)
   * @param sheetName - Sheet tab name (defaults to first sheet)
   * @param spreadsheetId - The spreadsheet ID (defaults to options.defaultSpreadsheetId)
   * @returns Absolute path of the saved file
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const sheets = container.feature('googleSheets', {
   *   defaultSpreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms',
   * })
   * await container.fs.ensureFolder(container.paths.resolve('data'))
   * const saved = await sheets.saveAsJson('data/orders.json', 'Orders')
   * // saved => '/home/user/project/data/orders.json'
   * ```
   */
  async saveAsJson(localPath: string, sheetName?: string, spreadsheetId?: string): Promise<string> {
    const data = await this.getAsJson(sheetName, spreadsheetId)
    const outPath = this.container.paths.resolve(localPath)
    await this.container.fs.writeFileAsync(outPath, JSON.stringify(data, null, 2))
    return outPath
  }

  /**
   * Download sheet data as CSV and save to a local file. Same text as `getAsCsv()`.
   * It does not create the target folder: call `container.fs.ensureFolder()` first.
   *
   * @param localPath - Local file path (resolved relative to container cwd)
   * @param sheetName - Sheet tab name (defaults to first sheet)
   * @param spreadsheetId - The spreadsheet ID (defaults to options.defaultSpreadsheetId)
   * @returns Absolute path of the saved file
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const sheets = container.feature('googleSheets')
   * await container.fs.ensureFolder(container.paths.resolve('data'))
   * const saved = await sheets.saveAsCsv('data/orders.csv', 'Orders', '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms')
   * // saved => '/home/user/project/data/orders.csv'
   * ```
   */
  async saveAsCsv(localPath: string, sheetName?: string, spreadsheetId?: string): Promise<string> {
    const csv = await this.getAsCsv(sheetName, spreadsheetId)
    const outPath = this.container.paths.resolve(localPath)
    await this.container.fs.writeFileAsync(outPath, csv)
    return outPath
  }
}

declare module '../../feature' {
  interface AvailableFeatures {
    googleSheets: typeof GoogleSheets
  }
}

export default GoogleSheets