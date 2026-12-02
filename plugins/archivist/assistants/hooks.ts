// ─────────────────────────────────────────────────────────────────────────
// assistants/hooks.ts — workspace-level lifecycle hooks for every assistant
// created by the assistantsManager. Loaded via the vm feature at discover()
// time; `container` and `manager` are injected as globals — no imports.
//
// This file is DISTINCT from per-assistant hooks in
// assistants/<name>/hooks.ts, which use event-name exports (turnStart,
// beforeToolCall, etc.). The two functions below are workspace-wide.
//
// Both exports are OPTIONAL. This file is a no-op as shipped — uncomment
// only the hooks you actually want. A hook that throws is logged and
// swallowed, so a bad hook can't break assistant creation.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Runs right before an assistant is instantiated, with the fully merged
 * options (CORE.md frontmatter + assistants/options.yml + call-site).
 *
 * Return a new options object to REPLACE them — since this file is
 * workspace-owned code, its return value wins over even call-site options
 * (it's the "last word" in the precedence chain).
 *
 * Return `undefined` (or don't return) to leave options unchanged.
 */
// export function beforeAssistantCreated(name, options, manager) {
//   // Example: force a specific model in CI, regardless of what the caller asked for.
//   // if (process.env.CI) {
//   //   return { ...options, model: 'gpt-5.4-mini', temperature: 0 }
//   // }
//
//   // Example: inject the current working directory into providerOptions so
//   // provider transports (codex, claude-code) know where to run.
//   // return {
//   //   ...options,
//   //   providerOptions: { cwd: container.cwd, ...(options.providerOptions || {}) },
//   // }
// }

/**
 * Runs after the assistant is instantiated and wired to the manager. Use
 * this to attach interceptors, subscribe to events, or wire cross-cutting
 * concerns (logging, tracing, policy). Return value is ignored.
 */
// export function onAssistantCreated(assistant, name, manager) {
//   // Example: log every question this assistant is asked.
//   // assistant.on('ask', (message) => {
//   //   console.log(`[${name}] ask: ${String(message).slice(0, 80)}`)
//   // })
//
//   // Example: install a beforeAsk interceptor for all assistants.
//   // assistant.intercept('beforeAsk', async (ctx, next) => {
//   //   const t = Date.now()
//   //   await next()
//   //   console.log(`[${name}] turn took ${Date.now() - t}ms`)
//   // })
// }

/** Workspace feature -> its file and the assistants that get its tools. */
const WORKSPACE_TOOLS = [
  // The Internet Archive: Wayback captures of a URL or domain over a period, reading and saving
  // captures, background bulk downloads into media/internet-archive, archive.org items
  // (clients/internetArchive.ts, paced machine-wide).
  { feature: 'internetArchive', file: 'features/internetArchive.ts', exportName: 'InternetArchive', assistants: ['internetArchiveSearcher'] },
  // webSearch: SearXNG metasearch with an exact-phrase check, and CDN image originals.
  // It starts the searxng feature's Docker container when no SEARXNG_URL is set.
  { feature: 'webSearch', file: 'features/webSearch.ts', exportName: 'WebSearch', assistants: ['internetArchiveSearcher'] },
  // webPages: read one live page (Firecrawl renders script-built ones) and save one live file.
  { feature: 'webPages', file: 'features/webPages.ts', exportName: 'WebPages', assistants: ['internetArchiveSearcher'] },
  // webArchives: Arquivo.pt, UK Web Archive, Archive-It, Common Crawl, Arquivo.pt full-text search.
  { feature: 'webArchives', file: 'features/webArchives.ts', exportName: 'WebArchives', assistants: ['internetArchiveSearcher'] },
  // mediaDownloads: yt-dlp and gallery-dl. Probe a URL, download a video, channel or gallery in the
  // background into media/internet-archive/downloads, follow and stop runs.
  { feature: 'mediaDownloads', file: 'features/mediaDownloads.ts', exportName: 'MediaDownloads', assistants: ['internetArchiveSearcher'] },
  // reverseImage: where a picture is on the web, through Google Cloud Vision and TinEye (a key each).
  { feature: 'reverseImage', file: 'features/reverseImage.ts', exportName: 'ReverseImage', assistants: ['internetArchiveSearcher'] },
  // researchSessions: the session tools, and every other tool call saved with its full result into the
  // active session under media/internet-archive/sessions. It has no static tools; use() attaches them.
  { feature: 'researchSessions', file: 'features/researchSessions.ts', exportName: 'ResearchSessions', assistants: ['internetArchiveSearcher'] },
]

export async function onAssistantCreated(assistant, name, manager) {
  if (typeof assistant?.use !== 'function') return
  for (const { feature, file, exportName, assistants } of WORKSPACE_TOOLS) {
    if (!assistants.includes(name)) continue

    // Assistants are created early in startup, sometimes before feature
    // discovery has registered this project's own features. Load the class
    // directly in that case, so the tool is never silently missing.
    if (!container.features.available.includes(feature)) {
      const exports = await container.feature('helpers').loadModuleExports(container.paths.resolve(file)).catch(() => null)
      const Klass = exports && (exports[exportName] || exports.default)
      if (Klass) container.use(Klass)
    }

    // tools.ts already used it when it was registered in time.
    if (!container.features.available.includes(feature)) continue
    const helper = container.feature(feature)
    const names = Object.keys(helper.constructor?.tools || {})
    if (names.length && names.every((n) => n in (assistant.tools || {}))) continue
    assistant.use(helper)
  }
}
