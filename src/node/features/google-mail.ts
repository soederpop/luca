import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { gmail as gmailApi, type gmail_v1 } from 'googleapis/build/src/apis/gmail'
import type { GoogleAuth } from './google-auth.js'

export type MailMessage = {
  id: string
  threadId: string
  labelIds: string[]
  snippet: string
  subject: string
  from: string
  to: string
  cc?: string
  date: string
  body: string
  bodyHtml?: string
  isUnread: boolean
  hasAttachments: boolean
  attachments: MailAttachment[]
}

export type MailAttachment = {
  filename: string
  mimeType: string
  size: number
  attachmentId: string
}

export type MailThread = {
  id: string
  snippet: string
  historyId: string
  messages: MailMessage[]
}

export type MailLabel = {
  id: string
  name: string
  type: string
  messagesTotal?: number
  messagesUnread?: number
}

export type SearchMailOptions = {
  query?: string
  from?: string
  to?: string
  subject?: string
  after?: string
  before?: string
  hasAttachment?: boolean
  label?: string
  isUnread?: boolean
  maxResults?: number
  pageToken?: string
}

export type MailMessageList = {
  messages: MailMessage[]
  nextPageToken?: string
  resultSizeEstimate?: number
}

export const GoogleMailStateSchema = FeatureStateSchema.extend({
  lastQuery: z.string().optional()
    .describe('Last search query used'),
  lastResultCount: z.number().optional()
    .describe('Number of messages returned in last search'),
  lastError: z.string().optional()
    .describe('Last Gmail API error message'),
  watchExpiration: z.string().optional()
    .describe('ISO timestamp when the current watch expires'),
})
export type GoogleMailState = z.infer<typeof GoogleMailStateSchema>

export const GoogleMailOptionsSchema = FeatureOptionsSchema.extend({
  auth: z.any().describe('An authorized instance of the googleAuth feature').optional(),
  userId: z.string().optional()
    .describe('Gmail user ID (default: "me")'),
  pollInterval: z.number().optional()
    .describe('Polling interval in ms for watching new mail (default: 30000)'),
  format: z.enum(['full', 'metadata', 'minimal', 'raw']).optional()
    .describe('Default message format when fetching (default: "full")'),
})
export type GoogleMailOptions = z.infer<typeof GoogleMailOptionsSchema>

export const GoogleMailEventsSchema = FeatureEventsSchema.extend({
  messagesFetched: z.tuple([z.number().describe('Number of messages returned')])
    .describe('Messages were fetched from Gmail'),
  newMail: z.tuple([z.array(z.any()).describe('Array of new MailMessage objects')])
    .describe('New mail arrived (emitted by watch)'),
  watchStarted: z.tuple([]).describe('Mail watching has started'),
  watchStopped: z.tuple([]).describe('Mail watching has stopped'),
  error: z.tuple([z.any().describe('The error')]).describe('Gmail API error occurred'),
})

/**
 * Google Mail feature for searching, reading, and watching Gmail messages.
 *
 * READ-ONLY. This feature cannot send, draft, reply, label, archive or delete mail.
 * It has no method for any of those. To send mail use the `internetMail` feature (SMTP).
 *
 * Depends on the googleAuth feature for authentication: run `googleAuth.authorize()` once
 * (the default scopes include `gmail.readonly`) and this feature restores the saved token
 * by itself. Creates a Gmail v1 API client lazily. Supports Gmail search query syntax,
 * individual message reading, and polling-based new mail detection with event emission.
 *
 * @example
 * ```typescript
 * // (no-run) requires Google OAuth credentials
 * const mail = container.feature('googleMail')
 *
 * // search() returns an object, not an array: the messages are in `.messages`
 * const { messages } = await mail.search({ from: 'hello@example.com', isUnread: true, maxResults: 5 })
 * for (const msg of messages) {
 *   console.log(msg.id, msg.from, msg.subject, msg.snippet)
 * }
 *
 * // Raw Gmail query syntax also works
 * const unread = await mail.search({ query: 'is:unread category:primary' })
 *
 * // Read one message, or the whole thread it belongs to
 * const msg = await mail.getMessage(messages[0].id)
 * const thread = await mail.getThread(msg.threadId)
 *
 * // Watch for new mail (polls and emits 'newMail' events)
 * mail.on('newMail', (newMessages) => {
 *   console.log(`Got ${newMessages.length} new messages!`)
 * })
 * await mail.startWatching()
 * mail.stopWatching()
 * ```
 */
export class GoogleMail extends Feature<GoogleMailState, GoogleMailOptions> {
  static override shortcut = 'features.googleMail' as const
  static override stability = 'stable' as const
  static override category = 'google-workspace' as const
  static override stateSchema = GoogleMailStateSchema
  static override optionsSchema = GoogleMailOptionsSchema
  static override eventsSchema = GoogleMailEventsSchema
  static { Feature.register(this, 'googleMail') }

  private _gmail?: gmail_v1.Gmail
  private _watchTimer?: ReturnType<typeof setInterval>
  private _lastHistoryId?: string

  override get initialState(): GoogleMailState {
    return { ...super.initialState }
  }

  /** Access the google-auth feature lazily. */
  get auth(): GoogleAuth {
    if (this.options.auth) {
      return this.options.auth as GoogleAuth
    }
    return this.container.feature('googleAuth') as unknown as GoogleAuth
  }

  /** Default user ID from options or 'me'. */
  get userId(): string {
    return this.options.userId || 'me'
  }

  /** Default message format from options or 'full'. */
  get defaultFormat(): 'full' | 'metadata' | 'minimal' | 'raw' {
    return this.options.format || 'full'
  }

  /** Polling interval from options or 30 seconds. */
  get pollInterval(): number {
    return this.options.pollInterval || 30_000
  }

  /** Get or create the Gmail v1 API client. */
  private async getGmail(): Promise<gmail_v1.Gmail> {
    if (this._gmail) return this._gmail
    const auth = await this.auth.getAuthClient()
    this._gmail = gmailApi({ version: 'v1', auth: auth as any })
    return this._gmail
  }

  /**
   * Search for messages using Gmail query syntax and/or structured filters.
   *
   * The structured filters are joined with spaces (Gmail treats that as AND) and appended to
   * `query`. Dates for `after` / `before` use Gmail's `YYYY/MM/DD` form. Returns at most
   * `maxResults` messages (default 20), newest first, each one fetched in full, so a large
   * `maxResults` is slow. With no options it returns the 20 newest messages in the mailbox.
   *
   * @param options - Search filters including query, from, to, subject, date ranges
   * @returns An object `{ messages, nextPageToken, resultSizeEstimate }`. It is not an array.
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const mail = container.feature('googleMail')
   * const result = await mail.search({
   *   from: 'hello@example.com',
   *   subject: 'invoice',
   *   after: '2026/01/15',       // builds: from:hello@example.com subject:invoice after:2026/01/15 ...
   *   hasAttachment: true,
   *   isUnread: true,
   *   label: 'INBOX',
   *   maxResults: 10,
   * })
   * // result => { messages: MailMessage[], nextPageToken?: string, resultSizeEstimate?: number }
   * // result.messages[0] => {
   * //   id: '18f0c2a9b7d3e411', threadId: '18f0c2a9b7d3e411', labelIds: ['UNREAD', 'INBOX'],
   * //   snippet: 'Hi, the invoice for the bicycle repair is attached...',
   * //   subject: 'Invoice 1042', from: 'Bike Shop <hello@example.com>', to: 'me@example.com',
   * //   cc: undefined, date: 'Thu, 15 Jan 2026 09:30:00 -0600',   // raw Date header, a string
   * //   body: 'Hi,\nthe invoice for...', bodyHtml: '<div>Hi,...</div>',
   * //   isUnread: true, hasAttachments: true,
   * //   attachments: [{ filename: 'invoice.pdf', mimeType: 'application/pdf', size: 48211, attachmentId: 'ANGjdJ...' }],
   * // }
   *
   * // Any Gmail search operator works in `query`
   * await mail.search({ query: 'newer_than:2d (from:hello@example.com OR to:hello@example.com) -category:promotions' })
   *
   * // Next page
   * if (result.nextPageToken) await mail.search({ from: 'hello@example.com', pageToken: result.nextPageToken })
   * ```
   */
  async search(options: SearchMailOptions = {}): Promise<MailMessageList> {
    const query = buildQuery(options)
    try {
      const gmail = await this.getGmail()
      const res = await gmail.users.messages.list({
        userId: this.userId,
        q: query || undefined,
        maxResults: options.maxResults || 20,
        pageToken: options.pageToken || undefined,
      })

      const messageRefs = res.data.messages || []
      const messages: MailMessage[] = []

      for (const ref of messageRefs) {
        if (ref.id) {
          const msg = await this.getMessage(ref.id)
          messages.push(msg)
        }
      }

      this.setState({ lastQuery: query, lastResultCount: messages.length })
      this.emit('messagesFetched', messages.length)

      return {
        messages,
        nextPageToken: res.data.nextPageToken || undefined,
        resultSizeEstimate: res.data.resultSizeEstimate || undefined,
      }
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * Get a single message by ID.
   *
   * `from`, `to` and `cc` are the raw header strings (`'Bike Shop <hello@example.com>'`), and
   * `date` is the raw Date header. `body` is the plain text part, or the HTML when the message
   * has no plain text part. Attachments are listed as metadata only: this feature has no
   * method that downloads attachment bytes. Throws when the id does not exist.
   *
   * @param messageId - The message ID
   * @param format - Message format (defaults to options.format or 'full'). Only 'full' fills `body`. 'metadata' gives headers and snippet with an empty body; 'minimal' and 'raw' leave subject, from, to and body empty.
   * @returns The full mail message
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const mail = container.feature('googleMail')
   * const msg = await mail.getMessage('18f0c2a9b7d3e411')
   * // msg => { id, threadId, labelIds, snippet, subject, from, to, cc, date,
   * //          body, bodyHtml, isUnread, hasAttachments, attachments }
   * console.log(msg.subject, msg.body.slice(0, 200))
   *
   * // Headers only, faster: body is ''
   * const light = await mail.getMessage('18f0c2a9b7d3e411', 'metadata')
   * ```
   */
  async getMessage(messageId: string, format?: 'full' | 'metadata' | 'minimal' | 'raw'): Promise<MailMessage> {
    try {
      const gmail = await this.getGmail()
      const res = await gmail.users.messages.get({
        userId: this.userId,
        id: messageId,
        format: format || this.defaultFormat,
      })
      return normalizeMessage(res.data)
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * Get a full thread with all its messages.
   *
   * @param threadId - The thread ID. Every message carries it as `threadId`.
   * @returns The thread with all messages
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const mail = container.feature('googleMail')
   * const { messages } = await mail.search({ subject: 'bike order', maxResults: 1 })
   * const thread = await mail.getThread(messages[0].threadId)
   * // thread => { id: '18f0c2a9b7d3e411', snippet: '...', historyId: '4821093', messages: MailMessage[] }
   * // thread.messages are in the order Gmail returns them, oldest first
   * for (const m of thread.messages) console.log(m.date, m.from, m.body)
   * ```
   */
  async getThread(threadId: string): Promise<MailThread> {
    try {
      const gmail = await this.getGmail()
      const res = await gmail.users.threads.get({
        userId: this.userId,
        id: threadId,
        format: this.defaultFormat,
      })
      return {
        id: res.data.id || '',
        snippet: res.data.snippet || '',
        historyId: res.data.historyId || '',
        messages: (res.data.messages || []).map(normalizeMessage),
      }
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * List all labels for the authenticated user, with message counts.
   * Makes one extra request per label. A count of zero comes back as `undefined`, not 0.
   *
   * @returns Array of label objects
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const mail = container.feature('googleMail')
   * const labels = await mail.listLabels()
   * // => [
   * //   { id: 'INBOX', name: 'INBOX', type: 'system', messagesTotal: 1280, messagesUnread: 12 },
   * //   { id: 'Label_7', name: 'Receipts', type: 'user', messagesTotal: 40, messagesUnread: undefined },
   * // ]
   * // Pass a label's name or id to search()
   * const { messages } = await mail.search({ label: 'Receipts' })
   * ```
   */
  async listLabels(): Promise<MailLabel[]> {
    try {
      const gmail = await this.getGmail()
      const res = await gmail.users.labels.list({ userId: this.userId })
      const labels = res.data.labels || []

      // Fetch full label info for counts
      const detailed: MailLabel[] = []
      for (const label of labels) {
        if (label.id) {
          try {
            const full = await gmail.users.labels.get({ userId: this.userId, id: label.id })
            detailed.push({
              id: full.data.id || '',
              name: full.data.name || '',
              type: full.data.type || '',
              messagesTotal: full.data.messagesTotal || undefined,
              messagesUnread: full.data.messagesUnread || undefined,
            })
          } catch {
            detailed.push({
              id: label.id || '',
              name: label.name || '',
              type: label.type || '',
            })
          }
        }
      }
      return detailed
    } catch (err: any) {
      this.setState({ lastError: err.message })
      this.emit('error', err)
      throw err
    }
  }

  /**
   * Start watching for new mail by polling at a regular interval.
   * Emits 'newMail' events with an array of new messages when they arrive.
   *
   * Uses Gmail history API to efficiently detect only new messages since the last check.
   * Only mail that arrives after this call is reported. The check runs every `pollInterval`
   * ms (default 30000), so the first event comes at the earliest one interval later. It fires
   * for every message added to the mailbox, which includes mail the user sends: filter on
   * `labelIds.includes('INBOX')` for incoming mail. The timer keeps the process alive until
   * `stopWatching()`. Poll errors are emitted as `error` events and do not stop the watch.
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const mail = container.feature('googleMail', { pollInterval: 60_000 })
   * mail.on('newMail', (messages) => {
   *   for (const msg of messages.filter(m => m.labelIds.includes('INBOX'))) {
   *     console.log('new mail:', msg.from, msg.subject)
   *   }
   * })
   * mail.on('error', (err) => console.error('gmail poll failed:', err.message))
   * await mail.startWatching()   // resolves at once; events come later
   * ```
   */
  async startWatching(): Promise<void> {
    if (this._watchTimer) return

    // Get initial history ID
    const gmail = await this.getGmail()
    const profile = await gmail.users.getProfile({ userId: this.userId })
    this._lastHistoryId = profile.data.historyId || undefined

    this._watchTimer = setInterval(async () => {
      try {
        await this._checkForNewMail()
      } catch (err: any) {
        this.setState({ lastError: err.message })
        this.emit('error', err)
      }
    }, this.pollInterval)

    this.emit('watchStarted')
  }

  /**
   * Stop watching for new mail. Clears the poll timer and emits `watchStopped`.
   * Does nothing when no watch is running. Synchronous: no `await` needed.
   *
   * @example
   * ```typescript
   * // (no-run) requires Google OAuth credentials
   * const mail = container.feature('googleMail')
   * await mail.startWatching()
   * // ... later, so the script can exit
   * mail.stopWatching()
   * ```
   */
  stopWatching(): void {
    if (this._watchTimer) {
      clearInterval(this._watchTimer)
      this._watchTimer = undefined
      this._lastHistoryId = undefined
      this.setState({ watchExpiration: undefined })
      this.emit('watchStopped')
    }
  }

  /** Check for new messages since last history ID using Gmail history API. */
  private async _checkForNewMail(): Promise<void> {
    if (!this._lastHistoryId) return

    const gmail = await this.getGmail()
    try {
      const res = await gmail.users.history.list({
        userId: this.userId,
        startHistoryId: this._lastHistoryId,
        historyTypes: ['messageAdded'],
      })

      const history = res.data.history || []
      const newMessageIds = new Set<string>()

      for (const record of history) {
        for (const added of record.messagesAdded || []) {
          if (added.message?.id) {
            newMessageIds.add(added.message.id)
          }
        }
      }

      if (res.data.historyId) {
        this._lastHistoryId = res.data.historyId
      }

      if (newMessageIds.size > 0) {
        const messages: MailMessage[] = []
        for (const id of newMessageIds) {
          try {
            const msg = await this.getMessage(id)
            messages.push(msg)
          } catch {
            // Message may have been deleted between detection and fetch
          }
        }
        if (messages.length > 0) {
          this.emit('newMail', messages)
        }
      }
    } catch (err: any) {
      // History ID may be expired — reset by fetching fresh profile
      if (err.code === 404 || err.message?.includes('historyId')) {
        const profile = await gmail.users.getProfile({ userId: this.userId })
        this._lastHistoryId = profile.data.historyId || undefined
      } else {
        throw err
      }
    }
  }
}

/** Build a Gmail query string from structured search options. */
function buildQuery(options: SearchMailOptions): string {
  const parts: string[] = []

  if (options.query) parts.push(options.query)
  if (options.from) parts.push(`from:${options.from}`)
  if (options.to) parts.push(`to:${options.to}`)
  if (options.subject) parts.push(`subject:${options.subject}`)
  if (options.after) parts.push(`after:${options.after}`)
  if (options.before) parts.push(`before:${options.before}`)
  if (options.hasAttachment) parts.push('has:attachment')
  if (options.label) parts.push(`label:${options.label}`)
  if (options.isUnread) parts.push('is:unread')

  return parts.join(' ')
}

/** Extract a header value from a Gmail message. */
function getHeader(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string {
  if (!headers) return ''
  const h = headers.find(h => h.name?.toLowerCase() === name.toLowerCase())
  return h?.value || ''
}

/** Decode a base64url-encoded string. */
function decodeBody(encoded: string): string {
  try {
    return Buffer.from(encoded, 'base64url').toString('utf-8')
  } catch {
    return ''
  }
}

/** Extract the plain text body from a message payload. */
function extractBody(payload: gmail_v1.Schema$MessagePart | undefined): string {
  if (!payload) return ''

  // Simple body
  if (payload.body?.data) {
    return decodeBody(payload.body.data)
  }

  // Multipart — look for text/plain first, then text/html
  if (payload.parts) {
    const textPart = payload.parts.find(p => p.mimeType === 'text/plain')
    if (textPart?.body?.data) return decodeBody(textPart.body.data)

    const htmlPart = payload.parts.find(p => p.mimeType === 'text/html')
    if (htmlPart?.body?.data) return decodeBody(htmlPart.body.data)

    // Nested multipart
    for (const part of payload.parts) {
      const nested = extractBody(part)
      if (nested) return nested
    }
  }

  return ''
}

/** Extract HTML body from a message payload. */
function extractHtmlBody(payload: gmail_v1.Schema$MessagePart | undefined): string | undefined {
  if (!payload) return undefined

  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return decodeBody(payload.body.data)
  }

  if (payload.parts) {
    const htmlPart = payload.parts.find(p => p.mimeType === 'text/html')
    if (htmlPart?.body?.data) return decodeBody(htmlPart.body.data)

    for (const part of payload.parts) {
      const nested = extractHtmlBody(part)
      if (nested) return nested
    }
  }

  return undefined
}

/** Extract attachment metadata from a message payload. */
function extractAttachments(payload: gmail_v1.Schema$MessagePart | undefined): MailAttachment[] {
  if (!payload) return []

  const attachments: MailAttachment[] = []

  if (payload.filename && payload.body?.attachmentId) {
    attachments.push({
      filename: payload.filename,
      mimeType: payload.mimeType || '',
      size: payload.body.size || 0,
      attachmentId: payload.body.attachmentId,
    })
  }

  if (payload.parts) {
    for (const part of payload.parts) {
      attachments.push(...extractAttachments(part))
    }
  }

  return attachments
}

/** Normalize a raw Gmail message into our clean MailMessage type. */
function normalizeMessage(msg: gmail_v1.Schema$Message): MailMessage {
  const headers = msg.payload?.headers
  const attachments = extractAttachments(msg.payload)

  return {
    id: msg.id || '',
    threadId: msg.threadId || '',
    labelIds: msg.labelIds || [],
    snippet: msg.snippet || '',
    subject: getHeader(headers, 'Subject'),
    from: getHeader(headers, 'From'),
    to: getHeader(headers, 'To'),
    cc: getHeader(headers, 'Cc') || undefined,
    date: getHeader(headers, 'Date'),
    body: extractBody(msg.payload),
    bodyHtml: extractHtmlBody(msg.payload),
    isUnread: (msg.labelIds || []).includes('UNREAD'),
    hasAttachments: attachments.length > 0,
    attachments,
  }
}

declare module '../../feature' {
  interface AvailableFeatures {
    googleMail: typeof GoogleMail
  }
}

export default GoogleMail
