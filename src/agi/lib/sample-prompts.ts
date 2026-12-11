/**
 * Parses the `## Sample Prompts` section of an assistant's ABOUT.md.
 *
 * Each `### Title` under that section is one sample prompt. The text under the
 * title is the message that gets sent to the assistant. The body can hold
 * `{{name}}` placeholders, the same syntax `luca prompt` uses, and
 * `{{name|default}}` gives a placeholder a default value.
 *
 * Plain string work with no node imports, so browser and worker code can use it.
 */

/** One `{{name}}` slot in a sample prompt body. */
export interface SamplePromptPlaceholder {
	name: string
	/** Text after the `|` in `{{name|default}}`, when present. */
	default?: string
}

/** One sample prompt parsed from ABOUT.md. */
export interface SamplePrompt {
	/** The `### Title` text. */
	title: string
	/** The body under the title, trimmed. This is what gets sent to the assistant. */
	prompt: string
	/** Unique placeholders in the body, in the order they first appear. */
	placeholders: SamplePromptPlaceholder[]
}

const SECTION_HEADING = /^##\s+sample\s+prompts\s*#*\s*$/i
const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*(?:\|([^}]*))?\}\}/g

/** List the unique placeholders in a prompt body, in order of first use. */
export function findPlaceholders(body: string): SamplePromptPlaceholder[] {
	const seen = new Map<string, SamplePromptPlaceholder>()
	for (const match of body.matchAll(PLACEHOLDER)) {
		const name = match[1]!
		const fallback = match[2]?.trim()
		const existing = seen.get(name)
		if (!existing) {
			seen.set(name, fallback !== undefined ? { name, default: fallback } : { name })
		} else if (existing.default === undefined && fallback !== undefined) {
			// The first use may omit the default and a later one supply it.
			existing.default = fallback
		}
	}
	return [...seen.values()]
}

/**
 * Fill the placeholders in a prompt body. A value from `values` wins, then the
 * placeholder's own default. A placeholder with neither stays as written, so
 * the caller can see what is still missing.
 */
export function renderSamplePrompt(body: string, values: Record<string, unknown> = {}): string {
	const defaults = new Map(findPlaceholders(body).map((p) => [p.name, p.default]))
	return body.replace(PLACEHOLDER, (match, name: string) => {
		const value = values[name]
		if (value !== undefined && value !== null) return String(value)
		const fallback = defaults.get(name)
		return fallback !== undefined ? fallback : match
	})
}

/**
 * Parse the `## Sample Prompts` section out of ABOUT.md content. Returns an
 * empty array when the section is missing. Headings inside fenced code blocks
 * are ignored, and a `### Title` with an empty body is skipped.
 */
export function parseSamplePrompts(markdown: string | undefined | null): SamplePrompt[] {
	if (!markdown) return []

	const prompts: SamplePrompt[] = []
	let inSection = false
	let fence: string | null = null
	let current: { title: string; lines: string[] } | null = null

	const flush = () => {
		if (!current) return
		const prompt = current.lines.join('\n').trim()
		if (prompt) prompts.push({ title: current.title, prompt, placeholders: findPlaceholders(prompt) })
		current = null
	}

	for (const line of markdown.split(/\r?\n/)) {
		const fenceMatch = line.match(/^\s*(```+|~~~+)/)
		if (fenceMatch) {
			const marker = fenceMatch[1]!
			if (!fence) fence = marker
			else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null
			if (current) current.lines.push(line)
			continue
		}

		if (!fence) {
			if (SECTION_HEADING.test(line)) {
				flush()
				inSection = true
				continue
			}
			// Any other heading at level 1 or 2 ends the section.
			if (inSection && /^#{1,2}\s/.test(line)) {
				flush()
				inSection = false
				continue
			}
			const titleMatch = inSection && line.match(/^###\s+(.+?)\s*#*\s*$/)
			if (titleMatch) {
				flush()
				current = { title: titleMatch[1]!, lines: [] }
				continue
			}
		}

		if (current) current.lines.push(line)
	}

	flush()
	return prompts
}
