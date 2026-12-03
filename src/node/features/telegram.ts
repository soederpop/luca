import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from '../feature.js'
import { Bot, webhookCallback, type Context, type Middleware } from 'grammy'

type UserFromGetMe = Awaited<ReturnType<Bot['api']['getMe']>>

export const TelegramBotInfoSchema = z.object({
  id: z.number().describe('Bot user ID'),
  firstName: z.string().describe('Bot first name'),
  username: z.string().optional().describe('Bot username'),
  canJoinGroups: z.boolean().optional().describe('Whether the bot can be added to groups'),
  canReadAllGroupMessages: z.boolean().optional().describe('Whether the bot can read all group messages'),
})

export const TelegramStateSchema = FeatureStateSchema.extend({
  mode: z.enum(['polling', 'webhook', 'idle']).default('idle')
    .describe('Current operation mode'),
  isRunning: z.boolean().default(false)
    .describe('Whether the bot is currently receiving updates'),
  webhookUrl: z.string().optional()
    .describe('Active webhook URL if in webhook mode'),
  commandsRegistered: z.array(z.string()).default([])
    .describe('List of registered command names'),
  lastError: z.string().optional()
    .describe('Last error message'),
  botInfo: TelegramBotInfoSchema.optional()
    .describe('Bot user information from Telegram API'),
})
export type TelegramState = z.infer<typeof TelegramStateSchema>

export const TelegramOptionsSchema = FeatureOptionsSchema.extend({
  token: z.string().optional()
    .describe('Bot token from @BotFather (falls back to TELEGRAM_BOT_TOKEN env var)'),
  mode: z.enum(['polling', 'webhook']).default('polling')
    .describe('Update mode: polling for long-polling, webhook for HTTP callbacks'),
  webhookUrl: z.string().optional()
    .describe('Public HTTPS URL for webhook mode'),
  webhookPath: z.string().default('/telegram/webhook')
    .describe('HTTP path for the webhook endpoint'),
  webhookPort: z.number().optional()
    .describe('Port for webhook Express server'),
  autoStart: z.boolean().optional()
    .describe('Automatically start the bot when enabled'),
  dropPendingUpdates: z.boolean().optional()
    .describe('Drop pending updates on start (polling mode)'),
  pollingTimeout: z.number().min(0).default(1)
    .describe('Long-polling timeout in seconds. Lower = faster response. 0 = short polling (fastest, testing only). Default 1s.'),
  pollingLimit: z.number().min(1).max(100).optional()
    .describe('Max updates per polling request (1-100, default 100)'),
  allowedUpdates: z.array(z.string()).optional()
    .describe('Update types to receive (e.g. ["message", "callback_query"])'),
})
export type TelegramOptions = z.infer<typeof TelegramOptionsSchema>

export const TelegramEventsSchema = FeatureEventsSchema.extend({
  started: z.tuple([z.object({ mode: z.string() })]).describe('Bot started receiving updates'),
  stopped: z.tuple([]).describe('Bot stopped'),
  error: z.tuple([z.any()]).describe('Error occurred'),
  command: z.tuple([z.string(), z.any()]).describe('Command triggered: [name, Context]'),
  webhook_ready: z.tuple([z.string()]).describe('Webhook registered and ready'),
})

/**
 * Telegram bot feature powered by grammY.
 *
 * Supports both long-polling and webhook modes. Exposes the grammY Bot instance
 * directly (via `.bot`) for full API access while bridging Telegram events to
 * Luca's event bus — `started`, `stopped`, `command`, `webhook_ready`, and
 * `error` all fire as container events, so other features can react to bot
 * activity.
 *
 * Requires a bot token from @BotFather: set the `TELEGRAM_BOT_TOKEN` environment
 * variable (read automatically) or pass `token` explicitly as an option.
 *
 * There is no `send` method on this feature. To send a message, call the
 * Telegram Bot API through the grammY object: `tg.bot.api.sendMessage(chatId, text)`.
 * Sending does not need `start()`; `start()` is only for receiving updates.
 *
 * Missing token: `container.feature('telegram')` itself does not throw. The
 * first read of `tg.bot` or `tg.token` throws `Telegram bot token required.
 * Set options.token or TELEGRAM_BOT_TOKEN env var.` Check the variable first,
 * as the first example shows.
 *
 * @example
 * ```typescript
 * // (no-run) requires TELEGRAM_BOT_TOKEN and sends a real message
 * if (!process.env.TELEGRAM_BOT_TOKEN) {
 *   throw new Error('Set TELEGRAM_BOT_TOKEN in .env (get one from @BotFather)')
 * }
 * const tg = container.feature('telegram')
 *
 * // chat id: a number, or '@channelname'. A person must message the bot first.
 * // Find it in a handler as ctx.chat.id.
 * const sent = await tg.bot.api.sendMessage(123456789, 'The report is ready.')
 * console.log(sent.message_id, sent.chat.id, sent.date) // 42 123456789 1764633600
 * ```
 *
 * @example
 * ```typescript
 * // (no-run) requires TELEGRAM_BOT_TOKEN
 * const tg = container.feature('telegram', {
 *   mode: 'polling',            // or 'webhook'
 *   dropPendingUpdates: true,   // skip updates queued while offline
 * })
 *
 * // Register bot commands — each also emits a 'command' event on the Luca event bus
 * tg.command('start', (ctx) => ctx.reply('Welcome! I am your Luca bot.'))
 * tg.command('help', (ctx) => ctx.reply('Available: /start, /help, /ping'))
 * tg.command('ping', (ctx) => ctx.reply('Pong!'))
 *
 * // Handle any grammY filter query (message:text, message:photo, callback_query:data, ...)
 * tg.handle('message:text', (ctx) => ctx.reply(`Echo: ${ctx.message.text}`))
 *
 * // Start receiving updates; in polling mode this fetches continuously
 * await tg.start()
 * console.log('Bot is running:', tg.isRunning)   // true
 * console.log('Mode:', tg.mode)                  // 'polling'
 * console.log('Commands:', tg.state.get('commandsRegistered')) // ['start', 'help', 'ping']
 *
 * // ... later, shut down gracefully (fires the 'stopped' event)
 * await tg.stop()
 * ```
 */
export class Telegram extends Feature<TelegramState, TelegramOptions> {
  static override shortcut = 'features.telegram' as const
  static override stability = 'stable' as const
  static override category = 'media-browser' as const
  static override envVars = ['TELEGRAM_BOT_TOKEN']
  static override stateSchema = TelegramStateSchema
  static override optionsSchema = TelegramOptionsSchema
  static override eventsSchema = TelegramEventsSchema
  static { Feature.register(this, 'telegram') }

  private _bot?: Bot

  override get initialState(): TelegramState {
    return {
      ...super.initialState,
      mode: 'idle',
      isRunning: false,
      commandsRegistered: [],
    }
  }

  /** Bot token from options or TELEGRAM_BOT_TOKEN env var. */
  get token(): string {
    const token = this.options.token || process.env.TELEGRAM_BOT_TOKEN
    if (!token) {
      throw new Error('Telegram bot token required. Set options.token or TELEGRAM_BOT_TOKEN env var.')
    }
    return token
  }

  /** The grammY Bot instance. Created lazily on first access. */
  get bot(): Bot {
    if (!this._bot) {
      this._bot = new Bot(this.token)
      this._setupErrorHandling()
    }
    return this._bot
  }

  /** Whether the bot is currently receiving updates. */
  get isRunning(): boolean {
    return this.state.get('isRunning') || false
  }

  /** Current operation mode: 'polling', 'webhook', or 'idle'. */
  get mode(): 'polling' | 'webhook' | 'idle' {
    return this.state.get('mode') || 'idle'
  }

  /** Access chalk colors via the container's UI feature. */
  private get c() {
    return this.container.feature('ui').colors
  }

  /**
   * Checks the token with a `getMe` call, stores the result in `state.botInfo`,
   * prints a short status, and calls `start()` when `autoStart` is set.
   *
   * A bad or missing token does not throw here: the error is printed and saved
   * in `state.lastError`. With `autoStart` and no token, `start()` then throws.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * const tg = await container.feature('telegram').enable()
   * console.log(tg.state.get('botInfo'))
   * // { id: 123456789, firstName: 'Shop Bot', username: 'bike_shop_bot',
   * //   canJoinGroups: true, canReadAllGroupMessages: false }
   * console.log(tg.state.get('lastError')) // undefined when the token is good
   * ```
   */
  override async enable(options: any = {}): Promise<this> {
    await super.enable(options)

    const c = this.c
    console.log(c.cyan.bold('\n🤖 Telegram Bot'))
    console.log(c.dim('─'.repeat(40)))

    try {
      const me = await this.bot.api.getMe()
      this.setState({
        botInfo: {
          id: me.id,
          firstName: me.first_name,
          username: me.username,
          canJoinGroups: me.can_join_groups,
          canReadAllGroupMessages: me.can_read_all_group_messages,
        }
      })
      console.log(`${c.green('✓')} Authenticated as ${c.bold(`@${me.username}`)} ${c.dim(`(id: ${me.id})`)}`)
    } catch (err: any) {
      this.setState({ lastError: err.message })
      console.log(`${c.red('✗')} Auth failed: ${c.red(err.message)}`)
    }

    console.log(`${c.dim('  mode:')} ${this.options.mode || 'polling'}`)

    if (this.options.autoStart) {
      await this.start()
    }

    return this
  }

  /**
   * Start the bot in the configured mode (polling or webhook).
   *
   * In polling mode the bot continuously fetches updates from Telegram until
   * you call `stop()`. The `started` event fires on the Luca event bus with
   * `{ mode }`. Calling `start()` while already running is a no-op.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * await tg.start()
   * console.log(tg.isRunning) // true
   * console.log(tg.mode)      // 'polling' (or 'webhook')
   * ```
   */
  async start(): Promise<this> {
    if (this.isRunning) return this

    if (this.options.mode === 'webhook') {
      await this.setupWebhook()
    } else {
      await this.startPolling()
    }

    return this
  }

  /**
   * Stop the bot gracefully. In polling mode this stops the polling loop; in
   * webhook mode it removes the webhook from Telegram. Emits `stopped`.
   * Does nothing when the bot is not running.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * await tg.stop()
   * console.log(tg.isRunning, tg.mode) // false 'idle'
   * ```
   */
  async stop(): Promise<this> {
    if (!this.isRunning) return this

    const c = this.c
    if (this.mode === 'polling') {
      await this.bot.stop()
    } else if (this.mode === 'webhook') {
      await this.deleteWebhook()
    }

    this.setState({ isRunning: false, mode: 'idle' })
    this.emit('stopped')
    console.log(`${c.yellow('⏹')} Bot stopped`)
    return this
  }

  /**
   * Register a command handler. Also emits 'command' on the Luca event bus,
   * and tracks the command name in `state.get('commandsRegistered')`.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * tg.command('start', (ctx) => ctx.reply('Welcome! I am your Luca bot.'))
   * tg.command('ping', (ctx) => ctx.reply('Pong!'))
   * console.log(tg.state.get('commandsRegistered')) // ['start', 'ping']
   * ```
   */
  command(name: string, handler: (ctx: Context) => any): this {
    this.bot.command(name, async (ctx) => {
      this.emit('command', name, ctx)
      await handler(ctx)
    })

    const registered = this.state.get('commandsRegistered') || []
    if (!registered.includes(name)) {
      this.setState({ commandsRegistered: [...registered, name] })
    }
    return this
  }

  /**
   * Register a grammY update handler (filter query).
   * Named 'handle' to avoid collision with the inherited on() event bus method.
   *
   * Maps directly to grammY's `bot.on()` and supports all grammY filter
   * queries, e.g. `message:text`, `message:photo`, `edited_message`,
   * `callback_query:data`.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * tg.handle('message:text', (ctx) => ctx.reply(`Echo: ${ctx.message.text}`))
   * tg.handle('callback_query:data', (ctx) => ctx.answerCallbackQuery('Button clicked!'))
   * ```
   */
  handle(filter: Parameters<Bot['on']>[0], handler: (ctx: any) => any): this {
    this.bot.on(filter, handler)
    return this
  }

  /**
   * Add grammY middleware. It runs for every update, before the command and
   * `handle()` handlers registered after it. Call `next()` to pass the update on.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * tg.use(async (ctx, next) => {
   *   console.log('update from chat', ctx.chat?.id)
   *   await next()
   * })
   * ```
   */
  use(...middleware: Middleware[]): this {
    for (const mw of middleware) {
      this.bot.use(mw)
    }
    return this
  }

  /**
   * Start long-polling mode. `start()` calls this for you when `mode` is
   * 'polling'. Returns at once: the polling loop runs in the background, so a
   * script must stay alive to keep receiving updates.
   *
   * @param dropPendingUpdates - true skips updates that queued while the bot was offline. Defaults to the `dropPendingUpdates` option, then false.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * tg.handle('message:text', (ctx) => ctx.reply(`Echo: ${ctx.message.text}`))
   * await tg.startPolling(true)
   * console.log(tg.mode) // 'polling'
   * ```
   */
  async startPolling(dropPendingUpdates?: boolean): Promise<this> {
    const drop = dropPendingUpdates ?? this.options.dropPendingUpdates ?? false
    const c = this.c

    const timeout = this.options.pollingTimeout ?? 1
    const limit = this.options.pollingLimit

    // bot.start() is non-blocking internally (starts polling loop)
    this.bot.start({
      drop_pending_updates: drop,
      allowed_updates: this.options.allowedUpdates as any,
      timeout,
      ...(limit ? { limit } : {}),
    })

    this.setState({ isRunning: true, mode: 'polling' })
    this.emit('started', { mode: 'polling' })

    const cmds = this.state.get('commandsRegistered') || []
    console.log(`${c.green('▶')} Polling for updates ${c.dim(`(timeout: ${timeout}s)`)}${drop ? c.dim(' (dropped pending)') : ''}`)
    if (cmds.length) {
      console.log(`${c.dim('  commands:')} ${cmds.map(cmd => c.cyan(`/${cmd}`)).join(', ')}`)
    }
    console.log(c.dim('─'.repeat(40)))
    return this
  }

  /**
   * Set up webhook mode: mounts the bot on the container's express server at
   * `path`, starts that server when it is not listening, and registers
   * `url + path` with Telegram. Emits `webhook_ready` with the full URL.
   *
   * @param url - Public HTTPS base URL. Defaults to the `webhookUrl` option; throws when neither is set.
   * @param path - Route for updates. Defaults to the `webhookPath` option, then '/telegram/webhook'.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN and a public HTTPS URL
   * const tg = container.feature('telegram', { mode: 'webhook', webhookPort: 3000 })
   * await tg.setupWebhook('https://bot.example.com')
   * console.log(tg.state.get('webhookUrl')) // 'https://bot.example.com/telegram/webhook'
   * ```
   */
  async setupWebhook(url?: string, path?: string): Promise<this> {
    const webhookUrl = url || this.options.webhookUrl
    const webhookPath = path || this.options.webhookPath || '/telegram/webhook'

    if (!webhookUrl) {
      throw new Error('webhookUrl required for webhook mode. Set options.webhookUrl or pass it to setupWebhook().')
    }

    const server = this.container.server('express', {
      port: this.options.webhookPort,
    }) as any

    server.app.use(webhookPath, webhookCallback(this.bot, 'express'))

    if (!server.isListening) {
      const port = this.options.webhookPort || await this.container.networking.findOpenPort(3000)
      await server.start({ port })
    }

    const fullUrl = `${webhookUrl.replace(/\/$/, '')}${webhookPath}`
    await this.bot.api.setWebhook(fullUrl, {
      allowed_updates: this.options.allowedUpdates as any,
    })

    this.setState({ isRunning: true, mode: 'webhook', webhookUrl: fullUrl })
    this.emit('webhook_ready', fullUrl)
    this.emit('started', { mode: 'webhook' })

    const c = this.c
    const cmds = this.state.get('commandsRegistered') || []
    console.log(`${c.green('▶')} Webhook active at ${c.underline(fullUrl)}`)
    if (cmds.length) {
      console.log(`${c.dim('  commands:')} ${cmds.map(cmd => c.cyan(`/${cmd}`)).join(', ')}`)
    }
    console.log(c.dim('─'.repeat(40)))
    return this
  }

  /**
   * Remove the webhook from Telegram. Telegram refuses long polling while a
   * webhook is set, so call this before you change a bot from webhook to polling.
   * It does not stop the express server and does not change `isRunning`; use `stop()` for that.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * await tg.deleteWebhook()
   * console.log(tg.state.get('webhookUrl')) // undefined
   * ```
   */
  async deleteWebhook(): Promise<this> {
    await this.bot.api.deleteWebhook()
    this.setState({ webhookUrl: undefined })
    return this
  }

  /**
   * Get bot info from the Telegram API. A quick way to test that the token works.
   * The result uses Telegram's snake_case field names, unlike `state.botInfo`.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * const me = await tg.getMe()
   * // { id: 123456789, is_bot: true, first_name: 'Shop Bot', username: 'bike_shop_bot',
   * //   can_join_groups: true, can_read_all_group_messages: false, ... }
   * ```
   */
  async getMe(): Promise<UserFromGetMe> {
    return await this.bot.api.getMe()
  }

  /**
   * Print a diagnostic summary of the bot's current state to the console.
   * Returns the feature, not the data. Read `tg.state.current` for the values.
   * `bot:` shows 'not authenticated' until `enable()` has run with a good token.
   *
   * @example
   * ```typescript
   * // (no-run) requires TELEGRAM_BOT_TOKEN
   * await tg.enable()
   * tg.diagnostics()
   * //   bot:       @bike_shop_bot (123456789)
   * //   status:    stopped
   * //   mode:      idle
   * //   commands:  none
   * ```
   */
  diagnostics(): this {
    const c = this.c
    const info = this.state.get('botInfo')
    const cmds = this.state.get('commandsRegistered') || []
    const err = this.state.get('lastError')

    console.log(c.cyan.bold('\n🤖 Telegram Bot Diagnostics'))
    console.log(c.dim('─'.repeat(40)))
    console.log(`  ${c.dim('bot:')}       ${info ? `@${info.username} ${c.dim(`(${info.id})`)}` : c.yellow('not authenticated')}`)
    console.log(`  ${c.dim('status:')}    ${this.isRunning ? c.green('running') : c.yellow('stopped')}`)
    console.log(`  ${c.dim('mode:')}      ${this.mode}`)
    if (this.mode === 'webhook') {
      console.log(`  ${c.dim('webhook:')}   ${this.state.get('webhookUrl') || 'n/a'}`)
    }
    console.log(`  ${c.dim('commands:')}  ${cmds.length ? cmds.map(cmd => c.cyan(`/${cmd}`)).join(', ') : c.dim('none')}`)
    if (info?.canJoinGroups) {
      console.log(`  ${c.dim('groups:')}    ${c.green('can join')}`)
    }
    if (err) {
      console.log(`  ${c.dim('error:')}     ${c.red(err)}`)
    }
    console.log(c.dim('─'.repeat(40)))
    return this
  }

  private _setupErrorHandling(): void {
    this.bot.catch((err) => {
      this.setState({ lastError: err.message })
      this.emit('error', err)
    })
  }

}

export default Telegram