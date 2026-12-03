import { z } from 'zod'
import { FeatureStateSchema } from '../../schemas/base.js'
import { Feature } from "../feature.js";
import colors from "chalk";
import type { FontName as Fonts } from "figlet";
// figlet-fonts.ts registers 296 fonts at import. Load it on first use so the
// CLI does not pay for that on every boot.
const loadFiglet = (): typeof import("./figlet-fonts.js") => require("./figlet-fonts.js")
import inquirer from "inquirer";
import { TerminalCanvas, type CanvasColor, type CanvasRenderer, lerpColor } from "./terminal-canvas.js";
import { marked } from 'marked';
import { markedTerminal } from 'marked-terminal';
import _endent from 'endent';
// Handle CJS/ESM interop for bun --compile
const endent = typeof _endent === 'function' ? _endent : (_endent as any).default;

// @ts-ignore
marked.use(markedTerminal({ }));

/**
 * Zod schema for the UI feature state.
 * Manages terminal UI configuration and cached data.
 */
export const UIStateSchema = FeatureStateSchema.extend({
  /** Array of available fonts for ASCII art generation */
  fonts: z.array(z.string()).optional().describe('Array of available fonts for ASCII art generation'),
  /** Color palette for automatic color assignment */
  colorPalette: z.array(z.string()).optional().describe('Color palette of hex colors for automatic color assignment'),
})
type UIState = z.infer<typeof UIStateSchema>

/** Global registry tracking assigned colors to prevent duplicates */
const _assignedColors: Record<string, string> = {};

/**
 * Module-level extension registries — like _assignedColors, these are
 * process-wide so an external feature or plugin registering an upgrade
 * (a terminal capability, an animation frame decorator) upgrades every
 * ui consumer in the process, whichever container instance they hold.
 */
const _capabilities = new Map<string, () => boolean>();
const _capabilityResults = new Map<string, boolean>();
const _frameDecorators = new Map<string, (payload: string) => string>();

/** Type representing available chalk color functions */
type Color = keyof typeof colors;

/** Basic print function signature */
type PrintFunction = (...args: any[]) => void;

/**
 * The full set of chalk modifier/color/background style names mirrored onto
 * `ui.print`. Kept as an explicit list because chalk styles live on the
 * prototype and aren't reliably enumerable.
 */
const CHALK_STYLE_NAMES = [
  'reset', 'bold', 'dim', 'italic', 'underline', 'inverse', 'hidden', 'strikethrough', 'visible',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'gray', 'grey',
  'blackBright', 'redBright', 'greenBright', 'yellowBright', 'blueBright', 'magentaBright', 'cyanBright', 'whiteBright',
  'bgBlack', 'bgRed', 'bgGreen', 'bgYellow', 'bgBlue', 'bgMagenta', 'bgCyan', 'bgWhite', 'bgGray', 'bgGrey',
  'bgBlackBright', 'bgRedBright', 'bgGreenBright', 'bgYellowBright', 'bgBlueBright', 'bgMagentaBright', 'bgCyanBright', 'bgWhiteBright',
] as const;

/** Enhanced print function with color methods attached */
type ColoredPrintFunction = PrintFunction & {
  [color in Color]: (...args: any[]) => void;
}

/**
 * UI Feature - Interactive Terminal User Interface Builder
 *
 * Unified interface for building professional CLI experiences using chalk (colors/styles),
 * figlet (ASCII art), and inquirer (interactive prompts). Provides rich color management,
 * automatic color assignment, text gradients, banner generation, padding utilities,
 * markdown rendering, and interactive wizards.
 *
 * @example
 * ```typescript
 * const ui = container.feature('ui')
 *
 * // Print to the terminal. ui.print.<color>() writes at once and returns undefined.
 * ui.print('plain text')
 * ui.print.green('Saved 3 files')
 * ui.print.error('Could not reach the server')
 *
 * // Build a styled string with ui.colors (it returns the string)
 * const title = ui.colors.bold.cyan('Bicycle Shop')
 * ui.print(`Report for ${title}`)
 *
 * // Render markdown for the terminal
 * console.log(ui.markdown('## Today\n\n- 3 repairs\n- 2 sales\n'))
 * ```
 */
export class UI<T extends UIState = UIState> extends Feature<T> {
  static { Feature.register(this, 'ui') }
  /** The shortcut path for accessing this feature */
  static override shortcut = "features.ui" as const
  static override stability = 'core' as const
  static override category = 'ui-output' as const
  static override stateSchema = UIStateSchema
  
  /**
   * Gets the initial state configuration for the UI feature.
   * Sets up default color palette and initializes empty fonts array.
   * 
   * @returns The initial state with enabled flag, color palette, and fonts array
   */
  override get initialState() : T {
    return ({
      enabled: true,
      colorPalette: ASSIGNABLE_COLORS,
      fonts: []
    } as unknown) as T
  }

  /**
   * Enhanced print function with color methods for convenient terminal output.
   * Call it directly like console.log, or use the attached color/style methods
   * (red, green, blue, yellow, cyan, dim, bold, italic, underline, bg* variants)
   * and semantic helpers (error, info, success, warn).
   *
   * NOTE: `ui.print.<color>(text)` is NOT a string formatter — it writes the
   * colored text to stdout immediately and returns `undefined`. To compose a
   * colored string (e.g. to embed inside a larger message), use
   * `ui.colors.<color>(text)`, which returns the styled string.
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * ui.print('plain text')
   * ui.print.cyan('cyan text')
   * ui.print.error('printed in red')
   * ui.print.success('printed in green')
   *
   * // Composing strings: use ui.colors, not ui.print
   * ui.print(`Status: ${ui.colors.green('OK')}`)   // correct
   * ui.print(`Status: ${ui.print.green('OK')}`)    // wrong — prints "OK" on its own line, interpolates "undefined"
   * ```
   */
  print: ColoredPrintFunction = Object.assign((...args: any[]) => {
    return console.log(...args)
  }, {
    error: (text: string) => console.log(colors.red(text)),
    info: (text: string) => console.log(text),
    success: (text: string) => console.log(colors.green(text)),
    warn: (text: string) => console.log(colors.yellow(text)),
    warning: (text: string) => console.log(colors.yellow(text)),
    // Every chalk style ui.colors exposes — the ColoredPrintFunction type
    // promises full parity, so build it rather than hand-listing a subset
    // (ui.print.magenta used to be a runtime TypeError while the types said
    // it existed).
    ...Object.fromEntries(
      CHALK_STYLE_NAMES
        .filter((name) => typeof (colors as any)[name] === 'function')
        .map((name) => [name, (text: string) => console.log((colors as any)[name](text))])
    ),
  }) as unknown as ColoredPrintFunction

  /**
   * Parse markdown text and render it for terminal display using marked-terminal.
   * Headings, bold text, inline code, lists, and other markdown constructs come
   * back styled for the terminal.
   *
   * @param text - The markdown string to parse and render
   * @returns The rendered terminal-formatted string
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * const rendered = ui.markdown('## Features\n\n- **Bold** text\n- `inline code`\n- Regular paragraph text\n')
   * console.log(rendered)
   * ```
   */
  markdown(text: string): string | Promise<string> {
    return marked.parse(text)
  }

  
  /**
   * Provides access to the full chalk colors API.
   * 
   * Chalk provides extensive color and styling capabilities including:
   * - Basic colors: red, green, blue, yellow, etc.
   * - Background colors: bgRed, bgGreen, etc.
   * - Styles: bold, italic, underline, strikethrough
   * - Advanced: rgb, hex, hsl color support
   * 
   * Colors and styles can be chained for complex formatting.
   *
   * NOTE: chalk auto-detects color support and DISABLES all ANSI codes when stdout
   * is not a TTY — piped output, `$(...)` capture, CI, and sandboxed environments all
   * produce plain uncolored text. This is expected behavior, not a bug. To verify that
   * output actually contains ANSI codes (or to force color through a pipe), set
   * `FORCE_COLOR=1` in the environment.
   *
   * @returns The chalk colors object with all styling methods
   *
   * @example
   * ```typescript
   * // Basic colors
   * ui.colors.red('Error message')
   * ui.colors.green('Success!')
   * 
   * // Chained styling
   * ui.colors.blue.bold.underline('Important link')
   * ui.colors.white.bgRed.bold(' ALERT ')
   * 
   * // Hex and RGB colors
   * ui.colors.hex('#FF5733')('Custom color')
   * ui.colors.rgb(255, 87, 51)('RGB color')
   * ```
   */
  get colors(): typeof colors {
    return colors;
  }

  /**
   * Gets the current color palette used for automatic color assignment.
   * 
   * The color palette is a predefined set of hex colors that are automatically
   * assigned to named entities in a cycling fashion. This ensures consistent
   * color assignment across the application.
   * 
   * @returns Array of hex color strings for automatic assignment
   */
  get colorPalette(): string[] {
    return this.state.get("colorPalette")!;
  }

  /**
   * Assigns a consistent color to a named entity.
   * 
   * This method provides automatic color assignment that remains consistent across
   * the application session. Each unique name gets assigned a color from the palette,
   * and subsequent calls with the same name return the same color function.
   * 
   * **Assignment Strategy:**
   * - First call with a name assigns the next available palette color
   * - Subsequent calls return the previously assigned color
   * - Colors cycle through the palette when all colors are used
   * - Returns a chalk hex color function for styling text
   * 
   * @param name - The unique identifier to assign a color to
   * @returns A chalk color function for styling text with the assigned color
   * 
   * @example
   * ```typescript
   * // Assign colors to users
   * const johnColor = ui.assignColor('john');
   * const janeColor = ui.assignColor('jane');
   * 
   * // Use consistently throughout the app
   * console.log(johnColor('John: Hello there!'));
   * console.log(janeColor('Jane: Hi John!'));
   * console.log(johnColor('John: How are you?')); // Same color as before
   * 
   * // Different entities get different colors
   * const errorColor = ui.assignColor('error');
   * const successColor = ui.assignColor('success');
   * ```
   */
  assignColor(name: string): (str: string) => string {
    const assignedCount = Object.keys(_assignedColors).length;

    if (_assignedColors[name]) {
      const assigned = _assignedColors[name];
      return this.colors.hex(assigned);
    } else {
      const pickedColor =
        this.colorPalette[assignedCount % this.colorPalette.length];
      _assignedColors[name] = pickedColor!;
      return this.colors.hex(pickedColor!);
    }
  }

  /**
   * Gets a random color name from the available chalk colors.
   * 
   * This provides access to a randomly selected color from chalk's built-in
   * color set. Useful for adding variety to terminal output or testing.
   * 
   * @returns A random color name that can be used with chalk
   * 
   * @example
   * ```typescript
   * const randomColor = ui.randomColor;
   * console.log(ui.colors[randomColor]('This text is a random color!'));
   * 
   * // Use in loops for varied output
   * const items = ['alpha', 'beta', 'gamma'];
   * items.forEach(item => {
   *   const color = ui.randomColor;
   *   console.log(ui.colors[color](`- ${item}`));
   * });
   * ```
   */
  get randomColor(): string | undefined {
    // chalk's style functions are non-enumerable — Object.keys(chalk) only
    // yields config properties like `level` — so enumerate real color names.
    const colorNames = [
      'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'gray',
      'redBright', 'greenBright', 'yellowBright', 'blueBright',
      'magentaBright', 'cyanBright', 'whiteBright',
    ];
    const index = Math.floor(Math.random() * colorNames.length);

    return colorNames[index];
  }

  /**
   * Gets an array of available fonts for ASCII art generation.
   * 
   * This method provides access to all fonts available through figlet for
   * creating ASCII art. The fonts are automatically discovered and cached
   * on first access for performance.
   * 
   * **Font Discovery:**
   * - Fonts are loaded from figlet's built-in font collection
   * - Results are cached in state to avoid repeated file system access
   * - Returns comprehensive list of available font names
   * 
   * @returns Array of font names that can be used with asciiArt() and banner()
   * 
   * @example
   * ```typescript
   * // List all available fonts
   * const fonts = ui.fonts;
   * console.log(`Available fonts: ${fonts.join(', ')}`);
   * 
   * // Use random font for variety
   * const randomFont = fonts[Math.floor(Math.random() * fonts.length)];
   * const art = ui.asciiArt('Hello', randomFont);
   * 
   * // Common fonts: 'Big', 'Standard', 'Small', 'Slant', '3D-ASCII'
   * ```
   */
  get fonts(): string[] {
    const fonts = this.state.get("fonts")! || [];

    if (!fonts.length) {
      this.state.set("fonts", loadFiglet().fontNames);
    }

    return this.state.get("fonts")!;
  }

  /**
   * Creates an interactive wizard using inquirer prompts.
   * 
   * This method provides a convenient wrapper around inquirer for creating
   * interactive command-line wizards. It supports all inquirer question types
   * and can handle complex validation and conditional logic.
   * 
   * **Supported Question Types:**
   * - input: Text input fields
   * - confirm: Yes/no confirmations
   * - list: Single selection from options
   * - checkbox: Multiple selections
   * - password: Hidden text input
   * - editor: External editor integration
   * 
   * **Advanced Features:**
   * - Conditional questions based on previous answers
   * - Input validation and transformation
   * - Custom prompts and styling
   * - Initial answer pre-population
   * 
   * @param questions - Array of inquirer question objects
   * @param initialAnswers - Pre-populated answers to skip questions or provide defaults
   * @returns Promise resolving to the user's answers object
   * 
   * @example
   * ```typescript
   * // (no-run) interactive — waits for keyboard input
   *
   * // Basic wizard
   * const answers = await ui.wizard([
   *   {
   *     type: 'input',
   *     name: 'projectName',
   *     message: 'What is your project name?',
   *     validate: (input) => input.length > 0 || 'Name is required'
   *   },
   *   {
   *     type: 'list',
   *     name: 'framework',
   *     message: 'Choose a framework:',
   *     choices: ['React', 'Vue', 'Angular', 'Svelte']
   *   },
   *   {
   *     type: 'confirm',
   *     name: 'typescript',
   *     message: 'Use TypeScript?',
   *     default: true
   *   }
   * ]);
   * 
   * console.log(`Creating ${answers.projectName} with ${answers.framework}`);
   * 
   * // With initial answers
   * const moreAnswers = await ui.wizard([
   *   { type: 'input', name: 'version', message: 'Version?' }
   * ], { version: '1.0.0' });
   * ```
   */
  wizard(questions: any[], initialAnswers: any = {}): Promise<any> {
    return inquirer.createPromptModule()(questions, initialAnswers);
  }

  /**
   * Prompt the user with a single text input question.
   *
   * @param question - The question message to display
   * @returns Promise resolving to the answers object with a `question` key
   *
   * For more than one question, or for choices, use `wizard()`.
   *
   * @example
   * ```typescript
   * // (no-run) waits for a person to type an answer
   * const ui = container.feature('ui')
   * const { question: name } = await ui.askQuestion('What is the name of your shop?')
   * // The answer is under the key `question`: { question: 'Bicycle Shop' }
   * // With no terminal attached (a script, CI) it resolves at once with { question: '' }
   * ```
   */
  askQuestion(question: string): Promise<any> {
    // Without a TTY there is nobody to answer — inquirer would busy-spin on
    // the closed stdin forever. Resolve empty so callers take their
    // no-answer path (they already must handle a blank response).
    if (!process.stdin.isTTY) return Promise.resolve({ question: '' })

    return inquirer.createPromptModule()([{
      type: 'input',
      name: 'question',
      message: question
    }])
  }

  /**
   * Opens text in the user's external editor for editing.
   * 
   * This method integrates with the user's configured editor (via $EDITOR or $VISUAL
   * environment variables) to allow editing of text content. The edited content is
   * returned when the user saves and closes the editor.
   * 
   * **Editor Integration:**
   * - Respects $EDITOR and $VISUAL environment variables
   * - Creates temporary file with specified extension
   * - Returns modified content after editor closes
   * - Handles editor cancellation gracefully
   * 
   * @param text - The initial text content to edit
   * @param extension - File extension for syntax highlighting (default: ".ts")
   * @returns Promise resolving to the edited text content
   * 
   * @example
   * ```typescript
   * // (no-run) interactive — opens $EDITOR and waits for the user
   *
   * // Edit code snippet
   * const code = `function hello() {\n  console.log('Hello');\n}`;
   * const editedCode = await ui.openInEditor(code, '.js');
   * 
   * // Edit configuration
   * const config = JSON.stringify({ port: 3000 }, null, 2);
   * const newConfig = await ui.openInEditor(config, '.json');
   * 
   * // Edit markdown content
   * const markdown = '# Title\n\nContent here...';
   * const editedMarkdown = await ui.openInEditor(markdown, '.md');
   * ```
   */
  async openInEditor(text: string, extension = ".ts"): Promise<unknown> {
    const results = await new Promise((resolve, reject) => {
      /*
      editAsync(
        text,
        (err, result) => {
          if (err) {
            return reject(err);
          }

          return resolve(result);
        },
        {
          postfix: extension,
        }
      );
    */
    });

    return results;
  }

  /**
   * Generates ASCII art from text using the specified font.
   * 
   * This method converts regular text into stylized ASCII art using figlet's
   * extensive font collection. Perfect for creating eye-catching headers,
   * logos, and decorative text in terminal applications.
   * 
   * **Font Capabilities:**
   * - Large collection of artistic fonts
   * - Various styles: block, script, decorative, technical
   * - Different sizes and character sets
   * - Consistent spacing and alignment
   * 
   * @param text - The text to convert to ASCII art
   * @param font - The figlet font to use (see fonts property for available options)
   * @returns The ASCII art representation of the text
   * 
   * @throws {Error} When the specified font is not available
   * 
   * @example
   * ```typescript
   * // Create a banner
   * const banner = ui.asciiArt('WELCOME', 'Big');
   * console.log(banner);
   * 
   * // Different fonts for different purposes
   * const title = ui.asciiArt('MyApp', 'Standard');
   * const subtitle = ui.asciiArt('v2.0', 'Small');
   * 
   * // Technical/coding themes
   * const code = ui.asciiArt('CODE', '3D-ASCII');
   * 
   * // List available fonts first
   * console.log('Available fonts:', ui.fonts.slice(0, 10).join(', '));
   * ```
   */
  asciiArt(text: string, font: Fonts): string {
    return loadFiglet().figlet.textSync(text, font as any);
  }

  /**
   * Creates a styled banner with ASCII art and color gradients.
   * 
   * This method combines ASCII art generation with color gradient effects to create
   * visually striking banners for terminal applications. It automatically applies
   * color gradients to the generated ASCII art based on the specified options.
   * 
   * **Banner Features:**
   * - ASCII art text generation
   * - Automatic color gradient application
   * - Customizable gradient directions
   * - Multiple color combinations
   * - Professional terminal presentation
   *
   * NOTE: the gradient colors rely on chalk, which auto-disables ANSI codes when
   * stdout is not a TTY (pipes, command substitution, CI, sandboxes) — in those
   * contexts the banner renders as plain ASCII art with no color. Not a bug; set
   * `FORCE_COLOR=1` to force color codes into non-TTY output.
   *
   * @param text - The text to convert to a styled banner
   * @param options - Banner styling options
   * @param options.font - The figlet font to use for ASCII art generation
   * @param options.colors - Array of colors for the gradient effect
   * @returns The styled banner with ASCII art and color gradients
   * 
   * @throws {Error} When required options are missing or invalid
   * 
   * @example
   * ```typescript
   * // Classic patriotic banner
   * const banner = ui.banner('AMERICA', {
   *   font: 'Big',
   *   colors: ['red', 'white', 'blue']
   * });
   * console.log(banner);
   * 
   * // Tech company banner
   * const techBanner = ui.banner('TechCorp', {
   *   font: 'Slant',
   *   colors: ['cyan', 'blue', 'magenta']
   * });
   * 
   * // Warning banner
   * const warningBanner = ui.banner('WARNING', {
   *   font: 'Standard',
   *   colors: ['yellow', 'red']
   * });
   * 
   * // Available fonts: see ui.fonts property
   * // Available colors: any chalk color names
   * ```
   */
  banner(text: string, options: { font: Fonts; colors: Color[] } = { font: 'Star Wars', colors: ['red', 'white', 'blue'] }): string {
    const art = this.asciiArt(text, options.font || 'Star Wars');
    const colored = this.applyGradient(art, options.colors || ['red', 'white', 'blue']);

    return colored;
  }

  /**
   * Creates a truecolor pixel canvas that renders to terminal characters.
   *
   * The high-fidelity tier above `asciiArt`/`banner`: instead of pre-drawn
   * figlet glyphs you get an RGB framebuffer with drawing primitives (set,
   * line, rect, circle, fillGradient) that renders in two modes:
   *
   * - `render('half')` — each cell is 2 vertical pixels (`▀` with 24-bit
   *   fg + bg). Full color; resolution = width x height/2 cells.
   * - `render('braille')` — each cell packs 2x4 pixels (`⠁`-`⣿`), 4x the
   *   dot density but one averaged color per cell. Best for line art and plots.
   *
   * Dimensions are in PIXELS, not terminal cells. For a canvas spanning
   * N columns use width N (half mode) or N*2 (braille mode).
   *
   * NOTE: colors rely on chalk, which strips ANSI when stdout is not a TTY —
   * set FORCE_COLOR=1 to keep color through pipes.
   *
   * @param width - Canvas width in pixels
   * @param height - Canvas height in pixels (even for half mode, multiple of 4 for braille)
   * @returns A TerminalCanvas instance
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   *
   * // A gradient panel with a circle, at 2-pixels-per-cell resolution
   * const canvas = ui.canvas(60, 20)
   * canvas.fillGradient('#1a1a2e', '#e94560', 'diagonal')
   * canvas.circle(30, 10, 7, '#ffd166', { fill: true })
   * console.log(canvas.render('half'))
   *
   * // A sine wave in braille (2x4 dots per cell)
   * const wave = ui.canvas(120, 24)
   * for (let x = 0; x < 120; x++) {
   *   wave.set(x, 12 + Math.round(Math.sin(x / 8) * 10), '#4ecdc4')
   * }
   * console.log(wave.render('braille'))
   * ```
   */
  canvas(width: number, height: number): TerminalCanvas {
    return new TerminalCanvas(width, height);
  }

  /**
   * Registers a canvas render mode from outside luca core, making
   * `canvas.render(name)` work process-wide — including for canvases created
   * by code that doesn't know the backend exists (e.g. `luca chat` output).
   *
   * This is the extension point for terminal-specific pixel backends: a
   * project feature or plugin detects its terminal (Ghostty, Kitty, WezTerm)
   * and registers a renderer that emits that terminal's protocol. The
   * renderer receives the canvas and returns the string to print — read
   * pixels with `canvas.get(x, y)` or grab the raw buffer with
   * `canvas.toRGBA()` (RGBA bytes, the kitty graphics interchange format).
   *
   * Registering an existing name replaces it. Built-ins ('half', 'braille')
   * cannot be replaced.
   *
   * @param name - The mode name callers pass to canvas.render()
   * @param renderer - Function receiving the canvas, returning the printable string
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * ui.registerRenderMode('dots', (canvas) => {
   *   let out = ''
   *   for (let y = 0; y < canvas.height; y++) {
   *     for (let x = 0; x < canvas.width; x++) out += canvas.get(x, y) ? '•' : ' '
   *     out += '\n'
   *   }
   *   return out.trimEnd()
   * })
   * const c = ui.canvas(4, 1)
   * c.set(1, 0, '#fff')
   * console.log(c.render('dots')) // ' •'
   * console.log(ui.renderModes)   // ['half', 'braille', 'dots']
   * ```
   */
  registerRenderMode(name: string, renderer: CanvasRenderer): void {
    TerminalCanvas.registerRenderer(name, renderer);
  }

  /**
   * Every canvas render mode currently available: the built-ins plus
   * anything registered via registerRenderMode.
   *
   * @returns Array of mode names usable with canvas.render()
   */
  get renderModes(): string[] {
    return TerminalCanvas.renderModes;
  }

  /**
   * Declares a named terminal capability with a detector function, so
   * feature code can branch on what the running terminal supports without
   * knowing which plugin provides the knowledge.
   *
   * Detectors run lazily on the first `hasCapability` check and the result
   * is cached for the process (terminals don't change mid-run). Registering
   * the same name again replaces the detector and clears the cached result.
   *
   * @param name - Capability name, e.g. 'kittyGraphics', 'syncOutput'
   * @param detect - Returns true when the running terminal supports it
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * ui.registerCapability('kittyGraphics', () => process.env.TERM_PROGRAM === 'ghostty')
   *
   * const mode = ui.hasCapability('kittyGraphics') ? 'kitty' : 'half'
   * ```
   */
  registerCapability(name: string, detect: () => boolean): void {
    _capabilities.set(name, detect);
    _capabilityResults.delete(name);
  }

  /**
   * Checks a declared terminal capability. Unknown names are simply false —
   * callers can probe optimistically without coordinating with the plugin
   * that may or may not have registered the capability.
   *
   * @param name - The capability name to check
   * @returns true when a registered detector exists and reports support
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * ui.registerCapability('trueColor', () => process.env.COLORTERM === 'truecolor')
   * if (ui.hasCapability('trueColor')) ui.print('24-bit color is available')
   * ui.hasCapability('not-registered') // => false
   * ```
   */
  hasCapability(name: string): boolean {
    if (_capabilityResults.has(name)) return _capabilityResults.get(name)!;
    const detect = _capabilities.get(name);
    const result = detect ? !!detect() : false;
    _capabilityResults.set(name, result);
    return result;
  }

  /**
   * Registers a decorator applied to every frame `ui.animate` writes. The
   * decorator receives the full payload for one frame (cursor movement plus
   * frame text) and returns the string actually written — the hook for
   * terminal protocols that wrap output, like DEC 2026 synchronized updates
   * (flicker-free repaints in Ghostty/Kitty/WezTerm).
   *
   * Decorators are keyed by name: registering the same name replaces it,
   * and multiple named decorators apply in registration order.
   *
   * @param name - Unique decorator name (replaces any previous registration)
   * @param decorate - Receives the frame payload, returns what gets written
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * // Wrap every animation frame in a synchronized-update block
   * ui.registerFrameDecorator('syncOutput', (payload) =>
   *   `\x1b[?2026h${payload}\x1b[?2026l`)
   * ```
   */
  registerFrameDecorator(name: string, decorate: (payload: string) => string): void {
    _frameDecorators.set(name, decorate);
  }

  /**
   * Linearly interpolate between two colors. Accepts hex strings, [r,g,b]
   * tuples, or {r,g,b} objects; returns an {r,g,b} object usable with
   * `ui.colors.rgb()` or `canvas.set()`.
   *
   * @param from - Start color
   * @param to - End color
   * @param t - Blend position, 0 (from) to 1 (to), clamped
   * @returns The interpolated {r,g,b} color
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * const mid = ui.lerpColor('#ff0000', '#0000ff', 0.5)
   * console.log(ui.colors.rgb(mid.r, mid.g, mid.b)('purple-ish'))
   * ```
   */
  lerpColor(from: CanvasColor, to: CanvasColor, t: number): { r: number; g: number; b: number } {
    return lerpColor(from, to, t);
  }

  /**
   * Runs a frame-rendering loop that redraws in place, for animated banners,
   * gradient sweeps, and live canvas scenes.
   *
   * Each tick your callback returns the full frame as a string; the previous
   * frame is overwritten in place with ANSI cursor movement (no flicker, no
   * scrollback spam). The cursor is hidden while running and restored on stop.
   *
   * **Non-TTY behavior:** when stdout is not a TTY (pipes, CI), the first
   * frame is rendered once and the animation resolves immediately — output
   * stays clean and nothing busy-loops.
   *
   * Frames should keep a constant line count; when a frame has fewer lines
   * than the previous one, each rewritten line is cleared but extra old lines
   * below are not.
   *
   * @param renderFrame - Called with the frame number; returns the frame text
   * @param options - Animation options
   * @param options.fps - Frames per second (default 20)
   * @param options.frames - Total frames to render; omit to run until stop() is called
   * @returns `{ stop, done }` — call stop() to end early; done resolves when the animation finishes
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   *
   * // Animated gradient sweep across a banner (finite, awaitable)
   * const art = ui.asciiArt('LUCA', 'Big')
   * const { done } = ui.animate(
   *   (frame) => ui.applyGradient(art, ['cyan', 'blue', 'magenta'], 'horizontal', frame),
   *   { fps: 24, frames: 48 }
   * )
   * await done
   *
   * // Open-ended canvas scene — stop it yourself
   * const anim = ui.animate((frame) => {
   *   const c = ui.canvas(60, 16)
   *   c.fillGradient('#16213e', '#0f3460')
   *   c.circle(10 + (frame % 40), 8, 5, '#e94560', { fill: true })
   *   return c.render('half')
   * })
   * setTimeout(() => anim.stop(), 100)
   * await anim.done
   * ```
   */
  animate(
    renderFrame: (frame: number) => string,
    options: { fps?: number; frames?: number } = {}
  ): { stop: () => void; done: Promise<void> } {
    const fps = options.fps ?? 20;
    const out = process.stdout;
    let frame = 0;
    let prevLines = 0;
    let stopped = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });

    const drawFrame = () => {
      const text = renderFrame(frame++);
      const lines = text.split("\n");
      // \x1b[K clears each line's tail so shorter lines don't leave residue
      const output = lines.map((line) => line + "\x1b[K").join("\n") + "\n";
      // One payload per frame (cursor move + text) so registered frame
      // decorators can wrap the whole repaint — e.g. DEC 2026 sync markers.
      let payload = (prevLines > 0 ? `\x1b[${prevLines}A` : "") + output;
      for (const decorate of _frameDecorators.values()) payload = decorate(payload);
      out.write(payload);
      prevLines = lines.length;
    };

    // Non-TTY: cursor movement is meaningless in a pipe — emit one frame and finish.
    if (!out.isTTY) {
      drawFrame();
      resolveDone();
      return { stop: () => {}, done };
    }

    out.write("\x1b[?25l");
    const finish = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      out.write("\x1b[?25h");
      resolveDone();
    };
    const timer = setInterval(() => {
      if (options.frames != null && frame >= options.frames) return finish();
      drawFrame();
    }, 1000 / fps);
    drawFrame();

    return { stop: finish, done };
  }

  /**
   * Dedent and format a tagged template literal using endent.
   * Strips leading indentation while preserving relative indentation.
   *
   * @param args - Tagged template literal arguments
   * @returns The dedented string
   *
   * A multi-line value keeps the indentation of the line it is placed on.
   *
   * @example
   * ```typescript
   * const ui = container.feature('ui')
   * const name = 'Bicycle Shop'
   * // Call it as a template tag (no parentheses)
   * const text = ui.endent`
   *     Report for ${name}
   *       - 3 repairs
   *       - 2 sales
   * `
   * // => 'Report for Bicycle Shop\n  - 3 repairs\n  - 2 sales'
   * ```
   */
  endent(...args: any[]): string {
    // @ts-ignore
    return endent(...args)
  }

  /**
   * Applies color gradients to text with configurable direction.
   * 
   * This method creates smooth color transitions across text content, supporting
   * both horizontal (character-by-character) and vertical (line-by-line) gradients.
   * Perfect for creating visually appealing terminal output and ASCII art effects.
   * 
   * **Gradient Types:**
   * - Horizontal: Colors transition across characters in each line
   * - Vertical: Colors transition across lines of text
   * - Customizable color sequences and transitions
   * - Automatic color cycling for long content
   * 
   * @param text - The text content to apply gradients to
   * @param lineColors - Array of colors to cycle through in the gradient
   * @param direction - Gradient direction: 'horizontal' or 'vertical'
   * @param offset - Phase offset shifting where the color cycle starts — increment it per frame (e.g. inside `ui.animate`) for a sweeping animation
   * @returns The text with applied color gradients
   * 
   * @example
   * ```typescript
   * // Horizontal rainbow effect
   * const rainbow = ui.applyGradient('Hello World!', 
   *   ['red', 'yellow', 'green', 'cyan', 'blue', 'magenta'], 
   *   'horizontal'
   * );
   * 
   * // Vertical gradient for multi-line text
   * const multiline = 'Line 1\nLine 2\nLine 3\nLine 4';
   * const vertical = ui.applyGradient(multiline, 
   *   ['red', 'white', 'blue'], 
   *   'vertical'
   * );
   * 
   * // Fire effect
   * const fire = ui.applyGradient('FIRE', ['red', 'yellow'], 'horizontal');
   * 
   * // Ocean effect
   * const ocean = ui.applyGradient('OCEAN', ['blue', 'cyan', 'white'], 'vertical');
   * ```
   */
  applyGradient(
    text: string,
    lineColors: Color[] = ["red", "white", "blue"],
    direction: "horizontal" | "vertical" = "horizontal",
    offset = 0
  ): string {
    if (direction === "horizontal") {
      return this.applyHorizontalGradient(text, lineColors, offset);
    }

    return this.applyVerticalGradient(text, lineColors, offset);
  }

  /**
   * Applies horizontal color gradients character by character.
   * 
   * This method creates color transitions across characters within the text,
   * cycling through the provided colors to create smooth horizontal gradients.
   * Each character gets assigned a color based on its position in the sequence.
   * 
   * **Horizontal Gradient Behavior:**
   * - Each character is individually colored
   * - Colors cycle through the provided array
   * - Creates smooth transitions across text width
   * - Works well with ASCII art and single lines
   * 
   * @param text - The text to apply horizontal gradients to
   * @param lineColors - Array of colors to cycle through
   * @param offset - Phase offset shifting where the cycle starts (animate by incrementing per frame)
   * @returns Text with horizontal color gradients applied
   * 
   * @example
   * ```typescript
   * // Rainbow effect across characters
   * const rainbow = ui.applyHorizontalGradient('RAINBOW', 
   *   ['red', 'yellow', 'green', 'cyan', 'blue', 'magenta']
   * );
   * 
   * // Simple two-color transition
   * const sunset = ui.applyHorizontalGradient('SUNSET', ['red', 'yellow']);
   * 
   * // Great for short text and ASCII art
   * const art = ui.asciiArt('COOL', 'Big');
   * const coloredArt = ui.applyHorizontalGradient(art, ['cyan', 'blue']);
   * ```
   */
  applyHorizontalGradient(
    text: string,
    lineColors: Color[] = ["red", "white", "blue"],
    offset = 0
  ): string {
    const gColors = Object.fromEntries(
      lineColors.map((color) => [color, this.colors[color]])
    );
    const lines = text.split("");
    const cycle = lineColors.length;

    const colored = lines.map((line, index) => {
      // double-modulo keeps negative offsets (reverse sweeps) in range
      const colorFn = gColors[lineColors[(((index + offset) % cycle) + cycle) % cycle]!]!;
      // @ts-ignore-next-line
      return colorFn(line);
    });

    return colored.join("");
  }

  /**
   * Applies vertical color gradients line by line.
   * 
   * This method creates color transitions across lines of text, with each line
   * getting a different color from the sequence. Perfect for multi-line content
   * like ASCII art, banners, and structured output.
   * 
   * **Vertical Gradient Behavior:**
   * - Each line is colored uniformly
   * - Colors cycle through the provided array
   * - Creates smooth transitions across text height
   * - Ideal for multi-line ASCII art and structured content
   * 
   * @param text - The text to apply vertical gradients to (supports newlines)
   * @param lineColors - Array of colors to cycle through for each line
   * @param offset - Phase offset shifting where the cycle starts (animate by incrementing per frame)
   * @returns Text with vertical color gradients applied
   * 
   * @example
   * ```typescript
   * // Patriotic vertical gradient
   * const flag = 'USA\nUSA\nUSA\nUSA';
   * const patriotic = ui.applyVerticalGradient(flag, ['red', 'white', 'blue']);
   * 
   * // Sunset effect on ASCII art
   * const banner = ui.asciiArt('SUNSET', 'Big');
   * const sunset = ui.applyVerticalGradient(banner,
   *   ['yellow', 'red', 'magenta', 'blue']
   * );
   * 
   * // Ocean waves effect
   * const waves = 'Wave 1\nWave 2\nWave 3\nWave 4\nWave 5';
   * const ocean = ui.applyVerticalGradient(waves, ['cyan', 'blue']);
   * ```
   */
  applyVerticalGradient(
    text: string,
    lineColors: Color[] = ["red", "white", "blue"],
    offset = 0
  ): string {
    const gColors = Object.fromEntries(
      lineColors.map((color) => [color, this.colors[color]])
    );
    const lines = text.split("\n");
    const cycle = lineColors.length;
    const colored = lines.map((line, index) => {
      // double-modulo keeps negative offsets (reverse sweeps) in range
      const colorFn = gColors[lineColors[(((index + offset) % cycle) + cycle) % cycle]!]!;
      // @ts-ignore-next-line
      return colorFn(line);
    });

    return colored.join("\n");
  }

  /**
   * Pads text on the left to reach the specified length.
   * 
   * This utility method adds padding characters to the left side of text to achieve
   * a desired total length. Useful for creating aligned columns, formatted tables,
   * and consistent text layout in terminal applications.
   * 
   * **Padding Behavior:**
   * - Adds padding to the left (start) of the string
   * - Uses specified padding character (default: space)
   * - Returns original string if already at or beyond target length
   * - Handles multi-character padding by repeating the character
   * 
   * @param str - The string to pad
   * @param length - The desired total length after padding
   * @param padChar - The character to use for padding (default: " ")
   * @returns The left-padded string
   * 
   * @example
   * ```typescript
   * // Number alignment
   * const numbers = ['1', '23', '456'];
   * numbers.forEach(num => {
   *   console.log(ui.padLeft(num, 5, '0')); // '00001', '00023', '00456'
   * });
   * 
   * // Text alignment in columns
   * const items = ['apple', 'banana', 'cherry'];
   * items.forEach(item => {
   *   console.log(ui.padLeft(item, 10) + ' | Price: $1.00');
   * });
   * 
   * // Custom padding character
   * const title = ui.padLeft('TITLE', 20, '-'); // '---------------TITLE'
   * ```
   */
  padLeft(str: string, length: number, padChar = " "): string {
    if (str.length >= length) {
      return str;
    }

    const padding = Array(length - str.length)
      .fill(padChar)
      .join("");
      
    return padding + str;
  }

  /**
   * Pads text on the right to reach the specified length.
   * 
   * This utility method adds padding characters to the right side of text to achieve
   * a desired total length. Essential for creating properly aligned columns, tables,
   * and formatted output in terminal applications.
   * 
   * **Padding Behavior:**
   * - Adds padding to the right (end) of the string
   * - Uses specified padding character (default: space)
   * - Returns original string if already at or beyond target length
   * - Handles multi-character padding by repeating the character
   * 
   * @param str - The string to pad
   * @param length - The desired total length after padding
   * @param padChar - The character to use for padding (default: " ")
   * @returns The right-padded string
   * 
   * @example
   * ```typescript
   * // Create aligned table columns
   * const data = [
   *   ['Name', 'Age', 'City'],
   *   ['John', '25', 'NYC'],
   *   ['Jane', '30', 'LA'],
   *   ['Bob', '35', 'Chicago']
   * ];
   * 
   * data.forEach(row => {
   *   const formatted = row.map((cell, i) => {
   *     const widths = [15, 5, 10];
   *     return ui.padRight(cell, widths[i]);
   *   }).join(' | ');
   *   console.log(formatted);
   * });
   * 
   * // Progress bars
   * const progress = ui.padRight('████', 20, '░'); // '████░░░░░░░░░░░░░░░░'
   * 
   * // Menu items with dots
   * const menuItem = ui.padRight('Coffee', 20, '.') + '$3.50';
   * ```
   */
  padRight(str: string, length: number, padChar = " "): string {
    if (str.length >= length) {
      return str;
    }

    const padding = Array(length - str.length)
      .fill(padChar)
      .join("");
    return str + padding;
  }
}

export default UI
/**
 * Predefined color palette for automatic color assignment.
 * 
 * This carefully curated palette provides visually distinct colors that work well
 * in terminal environments. Colors are chosen for readability, contrast, and
 * aesthetic appeal across different terminal themes.
 * 
 * **Palette Characteristics:**
 * - 16 distinct hex colors
 * - Good contrast on both light and dark backgrounds
 * - Balanced saturation and brightness
 * - Accessible color combinations
 * - Professional appearance
 * 
 * @constant
 */
const ASSIGNABLE_COLORS = [
  "#FF6B6B",
  "#FFD166",
  "#4ECDC4",
  "#54C6EB",
  "#A3D9FF",
  "#88D498",
  "#9C89B8",
  "#F08A5D",
  "#B83B5E",
  "#6A2C70",
  "#F38181",
  "#95E1D3",
  "#EAFDE6",
  "#FCE38A",
  "#EAFFD0",
  "#BDE4F4",
];
