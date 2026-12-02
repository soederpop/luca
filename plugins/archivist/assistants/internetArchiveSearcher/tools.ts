import type { Assistant, AGIContainer } from 'luca/agi'

// Injected at runtime, no import.
declare global {
	var assistant: Assistant
	var container: AGIContainer
}

// The tools are seven features: internetArchive, webSearch, webPages, webArchives, mediaDownloads (yt-dlp
// and gallery-dl), reverseImage (Cloud Vision and TinEye), and researchSessions (the session tools, and the
// recorder that saves every other tool call into the active session).
// Loaded as a plugin, they are registered before this file runs, so they are used here. Run from this
// folder, they may not be yet; assistants/hooks.ts (WORKSPACE_TOOLS) attaches them then. Here also:
// reading what it saved, and its memory.
const FEATURES = ['internetArchive', 'webSearch', 'webPages', 'webArchives', 'mediaDownloads', 'reverseImage', 'researchSessions']

export const use = [
	...FEATURES.filter((name) => container.features.available.includes(name)).map((name) => container.feature(name as any)),
	container.feature('fileTools', { lockToFolder: container.paths.resolve('media/internet-archive') }).toTools({
		only: ['readFile', 'listDirectory', 'findFiles'],
	}),
	container.feature('memory', { namespace: 'internetArchiveSearcher' }),
]

export const schemas = {}
