import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { drive as driveApi, type drive_v3 } from 'googleapis/build/src/apis/drive'
import type { GoogleAuth } from './google-auth.js'

export type DriveFile = {
  id: string
  name: string
  mimeType: string
  size?: string
  createdTime?: string
  modifiedTime?: string
  parents?: string[]
  webViewLink?: string
  iconLink?: string
  owners?: Array<{ displayName?: string | null; emailAddress?: string | null }>
}

export type DriveFileList = {
  files: DriveFile[]
  nextPageToken?: string
}

export type DriveBrowseResult = {
  folder: DriveFile
  files: DriveFile[]
  folders: DriveFile[]
  nextPageToken?: string
}

export type ListFilesOptions = {
  pageSize?: number
  pageToken?: string
  orderBy?: string
  fields?: string
  corpora?: 'user' | 'drive' | 'allDrives'
}

export type DriveSearchOptions = ListFilesOptions & {
  mimeType?: string
  inFolder?: string
}

export type SharedDrive = {
  id: string
  name: string
  colorRgb?: string
}

export const GoogleDriveStateSchema = FeatureStateSchema.extend({
  lastQuery: z.string().optional()
    .describe('Last search query or folder ID browsed'),
  lastResultCount: z.number().optional()
    .describe('Number of results from last list/search operation'),
  lastError: z.string().optional()
    .describe('Last Drive API error message'),
})
export type GoogleDriveState = z.infer<typeof GoogleDriveStateSchema>

export const GoogleDriveOptionsSchema = FeatureOptionsSchema.extend({
  auth: z.any().describe('An authorized instance of the googleAuth feature').optional(),

  defaultCorpora: z.enum(['user', 'drive', 'allDrives']).optional()
    .describe('Default corpus for file queries (default: user)'),
  pageSize: z.number().optional()
    .describe('Default number of results per page (default: 100)'),
})
export type GoogleDriveOptions = z.infer<typeof GoogleDriveOptionsSchema>

export const GoogleDriveEventsSchema = FeatureEventsSchema.extend({
  filesFetched: z.tuple([z.number().describe('Number of files returned')])
    .describe('Files were fetched from Drive'),
  fileDownloaded: z.tuple([z.string().describe('File ID')])
    .describe('A file was downloaded'),
  error: z.tuple([z.any().describe('The error')]).describe('Drive API error occurred'),
})

const DEFAULT_FIELDS = 'files(id,name,mimeType,size,createdTime,modifiedTime,parents,webViewLink,iconLink,owners),nextPageToken'

/**
 * Google Drive feature for listing, searching, browsing, and downloading files.
 *
 * Depends on the googleAuth feature for authentication (requires Google OAuth2
 * credentials or a service account with Drive access, e.g. the `drive.readonly`
 * scope). Creates a Drive v3 API client lazily and passes the auth client from
 * googleAuth — authenticate once via googleAuth and this feature picks it up.
 *
 * READ-ONLY. This feature cannot upload, create, rename, move, share, trash or delete
 * anything in Drive. It has no method for any of those, and the default scope is
 * `drive.readonly`. It reads Drive and writes only to the local disk.
 *
 * Use `download()`/`downloadTo()` for binary files and `exportFile()` to convert
 * Google Workspace documents (Docs, Sheets, Slides) to formats like PDF, CSV, or
 * plain text. Listing defaults: 100 results per page, ordered by modifiedTime desc.
 *
 * @example
 * ```typescript
 * // (no-run) requires Google OAuth credentials
 * // Authenticate once via googleAuth (cached tokens restore automatically)
 * const auth = container.feature('googleAuth', {
 *   scopes: ['https://www.googleapis.com/auth/drive.readonly'],
 * })
 * if (!(await auth.tryRestoreTokens())) await auth.authorize()
 *
 * const drive = container.feature('googleDrive')
 *
 * // List recent files
 * const { files } = await drive.listFiles()
 * files.forEach(f => console.log(f.name, f.mimeType))
 *
 * // Search, then download a match to disk
 * const { files: pdfs } = await drive.search('quarterly report', {
 *   mimeType: 'application/pdf',
 * })
 * // downloadTo does not create the folder
 * await container.fs.ensureFolder(container.paths.resolve('downloads'))
 * await drive.downloadTo(pdfs[0].id, './downloads/report.pdf')
 * ```
 */
export class GoogleDrive extends Feature<GoogleDriveState, GoogleDriveOptions> {
  static override shortcut = 'features.googleDrive' as const
  static override stability = 'stable' as const
  static override category = 'google-workspace' as const
  static override stateSchema = GoogleDriveStateSchema
  static override optionsSchema = GoogleDriveOptionsSchema
  static override eventsSchema = GoogleDriveEventsSchema
  static { Feature.register(this, 'googleDrive') }

  private _drive?: drive_v3.Drive

  override get initialState(): GoogleDriveState {
    return { ...super.initialState }
  }

  /** Access the google-auth feature lazily. */
  get auth(): GoogleAuth {
    if (this.options.auth) {
      return this.options.auth as GoogleAuth
    }

    return this.container.feature('googleAuth') as unknown as GoogleAuth
  }

  /** Get or create the Drive v3 API client. */
  private async getDrive(): Promise<drive_v3.Drive> {
    if (this._drive) return this._drive
    const auth = await this.auth.getAuthClient()
    this._drive = driveApi({ version: 'v3', auth: auth as any })
    return this._drive
  }

  /**
   * List files in the user's Drive with an optional query filter.
   * Defaults to 100 results ordered by modifiedTime desc. Paginate via the
   * returned nextPageToken. Pass `corpora: 'allDrives'` to include shared drives.
   *
   * @param query - Drive search query (e.g. "name contains 'report'", "mimeType='application/pdf'")
   * @param options - Pagination and filtering options
   * @returns Files array and optional nextPageToken
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   *
   * // Recent files
   * const { files } = await drive.listFiles()
   *
   * // With a Drive query filter
   * const { files: pdfs } = await drive.listFiles("mimeType = 'application/pdf'")
   *
   * // Paginate
   * const page1 = await drive.listFiles(undefined, { pageSize: 10 })
   * const page2 = await drive.listFiles(undefined, { pageSize: 10, pageToken: page1.nextPageToken })
   * ```
   */
  async listFiles(query?: string, options: ListFilesOptions = {}): Promise<DriveFileList> {
    try {
      const drive = await this.getDrive()
      const res = await drive.files.list({
        q: query || undefined,
        pageSize: options.pageSize || this.options.pageSize || 100,
        pageToken: options.pageToken || undefined,
        orderBy: options.orderBy || 'modifiedTime desc',
        fields: options.fields || DEFAULT_FIELDS,
        corpora: options.corpora || this.options.defaultCorpora || 'user',
        includeItemsFromAllDrives: (options.corpora || this.options.defaultCorpora) === 'allDrives',
        supportsAllDrives: true,
      })

      const files = (res.data.files || []).map(normalizeDriveFile)
      this.setState({ lastQuery: query, lastResultCount: files.length })
      this.emit('filesFetched', files.length)
      return { files, nextPageToken: res.data.nextPageToken || undefined }
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * List files within a specific folder (direct children only, trashed files excluded).
   * Subfolders are in the same list, with `mimeType: 'application/vnd.google-apps.folder'`.
   * Use `browse()` to get files and folders already separated.
   *
   * @param folderId - The Drive folder ID, or `'root'` for the top of My Drive. It is the last part of the folder's URL, not its name.
   * @param options - Pagination and filtering options
   * @returns `{ files, nextPageToken }`, the same shape as `listFiles()`
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   * const { files, nextPageToken } = await drive.listFolder('root', { pageSize: 50, orderBy: 'name' })
   * // files[0] => {
   * //   id: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345', name: 'price-list.pdf', mimeType: 'application/pdf',
   * //   size: '48211',                      // a string of bytes; missing for Google Docs, Sheets, folders
   * //   createdTime: '2026-01-15T15:30:00.000Z', modifiedTime: '2026-02-01T09:12:44.000Z',
   * //   parents: ['0AJxyz...'], webViewLink: 'https://drive.google.com/file/d/1AbC.../view',
   * //   iconLink: 'https://...', owners: [{ displayName: 'Bike Shop', emailAddress: 'hello@example.com' }],
   * // }
   * const subfolders = files.filter(f => f.mimeType === 'application/vnd.google-apps.folder')
   * ```
   */
  async listFolder(folderId: string, options: ListFilesOptions = {}): Promise<DriveFileList> {
    const query = `'${folderId}' in parents and trashed = false`
    return this.listFiles(query, options)
  }

  /**
   * Browse a folder's contents, separating files from subfolders for easy navigation.
   *
   * @param folderId - Folder ID to browse (defaults to 'root')
   * @returns Folder metadata, child files, and child folders
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   * const root = await drive.browse()  // defaults to the root folder
   * root.folders.forEach(f => console.log(`[dir]  ${f.name}`))
   * root.files.forEach(f => console.log(`[file] ${f.name}`))
   *
   * const sub = await drive.browse('folder-id-here')
   * ```
   */
  async browse(folderId: string = 'root'): Promise<DriveBrowseResult> {
    const drive = await this.getDrive()

    // Get folder metadata
    const folderRes = await drive.files.get({
      fileId: folderId,
      fields: 'id,name,mimeType,createdTime,modifiedTime,parents,webViewLink',
      supportsAllDrives: true,
    })
    const folder = normalizeDriveFile(folderRes.data)

    // List folder contents
    const { files, nextPageToken } = await this.listFolder(folderId, { pageSize: 1000 })
    const folders = files.filter(f => f.mimeType === 'application/vnd.google-apps.folder')
    const nonFolders = files.filter(f => f.mimeType !== 'application/vnd.google-apps.folder')

    return { folder, files: nonFolders, folders, nextPageToken }
  }

  /**
   * Search files by name, content, or MIME type (full-text search, trashed files excluded).
   * A simpler interface than raw Drive query strings on `listFiles()`.
   *
   * @param term - Search term to look for in file names and content
   * @param options - Additional search options like mimeType filter or folder restriction
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   *
   * // Search by name and content
   * const { files } = await drive.search('quarterly report')
   *
   * // Filter by MIME type, or restrict to a folder
   * const { files: pdfs } = await drive.search('report', { mimeType: 'application/pdf' })
   * const { files: notes } = await drive.search('notes', { inFolder: 'folder-id-here' })
   * ```
   */
  async search(term: string, options: DriveSearchOptions = {}): Promise<DriveFileList> {
    const parts: string[] = [`fullText contains '${term.replace(/'/g, "\\'")}'`]

    if (options.mimeType) {
      parts.push(`mimeType = '${options.mimeType}'`)
    }
    if (options.inFolder) {
      parts.push(`'${options.inFolder}' in parents`)
    }
    parts.push('trashed = false')

    return this.listFiles(parts.join(' and '), options)
  }

  /**
   * Get file metadata by file ID.
   *
   * Returns metadata only, not the content. Throws when the id does not exist or the
   * account cannot see the file.
   *
   * @param fileId - The Drive file ID
   * @param fields - Comma-separated Drive field names to request (defaults to common fields). Fields outside the `DriveFile` shape are dropped from the result.
   * @returns One `DriveFile`: `{ id, name, mimeType, size, createdTime, modifiedTime, parents, webViewLink, iconLink, owners }`
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   * const file = await drive.getFile('1AbCdEfGhIjKlMnOpQrStUvWxYz012345')
   * console.log(file.name, file.mimeType, file.modifiedTime)
   * // Google Docs, Sheets and Slides have a mimeType that starts with this, and need exportFile()
   * const isGoogleDoc = file.mimeType.startsWith('application/vnd.google-apps.')
   * ```
   */
  async getFile(fileId: string, fields?: string): Promise<DriveFile> {
    try {
      const drive = await this.getDrive()
      const res = await drive.files.get({
        fileId,
        fields: fields || 'id,name,mimeType,size,createdTime,modifiedTime,parents,webViewLink,iconLink,owners',
        supportsAllDrives: true,
      })
      return normalizeDriveFile(res.data)
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * Download a file's content as a Buffer.
   * Uses alt=media for binary download of non-Google files (PDF, images, .docx, .csv ...).
   * It fails on a Google Doc, Sheet or Slides file: use `exportFile()` for those.
   * The whole file is held in memory.
   *
   * @param fileId - The Drive file ID
   * @returns The file bytes as a Buffer
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   * const buffer = await drive.download('1AbCdEfGhIjKlMnOpQrStUvWxYz012345')
   * console.log(buffer.length)             // bytes
   * const text = buffer.toString('utf-8')  // for a text file such as .csv or .md
   * ```
   */
  async download(fileId: string): Promise<Buffer> {
    try {
      const drive = await this.getDrive()
      const res = await drive.files.get(
        { fileId, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      )
      this.emit('fileDownloaded', fileId)
      return Buffer.from(res.data as ArrayBuffer)
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * Download a file and save it to a local path. Overwrites an existing file.
   * It does not create the target folder: call `container.fs.ensureFolder()` first.
   * Like `download()`, it fails on Google Docs, Sheets and Slides.
   *
   * @param fileId - The Drive file ID
   * @param localPath - Local file path (resolved relative to container cwd)
   * @returns Absolute path of the saved file
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   * await container.fs.ensureFolder(container.paths.resolve('downloads'))
   * const saved = await drive.downloadTo('1AbCdEfGhIjKlMnOpQrStUvWxYz012345', 'downloads/price-list.pdf')
   * // saved => '/home/user/project/downloads/price-list.pdf'
   * ```
   */
  async downloadTo(fileId: string, localPath: string): Promise<string> {
    const buffer = await this.download(fileId)
    const outPath = this.container.paths.resolve(localPath)
    await this.container.fs.writeFileAsync(outPath, buffer)
    return outPath
  }

  /**
   * Export a Google Workspace file (Docs, Sheets, Slides) to a given MIME type.
   * Uses the Files.export endpoint. Returns the bytes; it does not write a file.
   * It fails on ordinary files (use `download()`), and Google limits an export to 10 MB.
   * A Sheet exported as `text/csv` gives the first tab only.
   *
   * @param fileId - The Drive file ID of a Google Workspace document
   * @param mimeType - Target MIME type (e.g. 'text/plain', 'application/pdf', 'text/csv')
   * @returns The exported bytes as a Buffer
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   * // A Google Doc as plain text
   * const text = (await drive.exportFile('1DocIdAbCdEfGhIjKlMnOpQrStUv', 'text/plain')).toString('utf-8')
   * // A Google Doc as PDF, saved to disk
   * const pdf = await drive.exportFile('1DocIdAbCdEfGhIjKlMnOpQrStUv', 'application/pdf')
   * await container.fs.writeFileAsync(container.paths.resolve('report.pdf'), pdf)
   * // Other targets: 'text/markdown', 'text/html', 'text/csv' (Sheets),
   * // 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' (.docx)
   * ```
   */
  async exportFile(fileId: string, mimeType: string): Promise<Buffer> {
    try {
      const drive = await this.getDrive()
      const res = await drive.files.export(
        { fileId, mimeType },
        { responseType: 'arraybuffer' }
      )
      this.emit('fileDownloaded', fileId)
      return Buffer.from(res.data as ArrayBuffer)
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * List the shared drives (team drives) the user has access to, at most 100.
   * "My Drive" is not in this list. Returns `[]` for an account with no shared drives.
   *
   * @returns Array of shared drive objects
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const drive = container.feature('googleDrive')
   * const drives = await drive.listDrives()
   * // => [{ id: '0AJxyzSharedDriveId', name: 'Bike Shop Team', colorRgb: '#4986e7' }]
   * // A shared drive's id is also the id of its root folder
   * const { files } = await drive.listFolder(drives[0].id, { corpora: 'allDrives' })
   * ```
   */
  async listDrives(): Promise<SharedDrive[]> {
    try {
      const drive = await this.getDrive()
      const res = await drive.drives.list({ pageSize: 100 })
      return (res.data.drives || []).map(d => ({
        id: d.id || '',
        name: d.name || '',
        colorRgb: d.colorRgb || undefined,
      }))
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }
}

function normalizeDriveFile(f: drive_v3.Schema$File): DriveFile {
  return {
    id: f.id || '',
    name: f.name || '',
    mimeType: f.mimeType || '',
    size: f.size || undefined,
    createdTime: f.createdTime || undefined,
    modifiedTime: f.modifiedTime || undefined,
    parents: f.parents || undefined,
    webViewLink: f.webViewLink || undefined,
    iconLink: f.iconLink || undefined,
    owners: f.owners?.map(o => ({ displayName: o.displayName, emailAddress: o.emailAddress })) || undefined,
  }
}

declare module '../../feature' {
  interface AvailableFeatures {
    googleDrive: typeof GoogleDrive
  }
}

export default GoogleDrive