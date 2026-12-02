import type { Assistant, AGIContainer } from 'luca/agi'

// Injected at runtime, no import.
declare global {
	var assistant: Assistant
	var container: AGIContainer
}

// The Internet Archive feature (features/internetArchive.ts) carries every tool this planner uses:
// waybackSize and waybackCaptures to scope a query and prove a keyword filter lands where the human
// meant, waybackClosest and waybackRead to sanity-check a single capture, waybackDownload to start a
// bulk run once the scope is settled, waybackRuns to report on it, and archivePacing to see whether
// the CDX lane is resting after a 429. All of them are read-only or start-a-run only, which is why
// nothing here needs a guard against accidental work.
//
// Attached through `use` rather than a per-assistant hook so the planner has the archive tools even
// when it is created before this project's own features are discovered.
export const use = [container.feature('internetArchive')]

// No bespoke tools: the planner's job is choosing arguments for the archive feature, not wrapping it.
export const schemas = {}
