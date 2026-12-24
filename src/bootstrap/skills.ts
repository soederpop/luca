import * as generated from './generated.js'

// A namespace import, so a checkout whose generated.ts predates an export
// still loads: the CLI that rebuilds generated.ts imports this file first.
const bootstrapSkills: Record<string, Record<string, string>> = (generated as any).bootstrapSkills ?? {}
const { bootstrapFiles, bootstrapExamples, bootstrapTutorials, bootstrapReferences } = generated

/** The skill every other bundled skill links into. Its presence marks a project that takes skill updates. */
export const FRAMEWORK_SKILL = 'luca-framework'

/** The luca-framework skill, keyed by path under the skill folder. */
export function lucaFrameworkSkill(): Record<string, string> {
	const files: Record<string, string> = { 'SKILL.md': bootstrapFiles['SKILL'] || '' }
	for (const [name, content] of Object.entries(bootstrapExamples)) files[`references/examples/${name}`] = content
	for (const [name, content] of Object.entries(bootstrapTutorials)) files[`references/tutorials/${name}`] = content
	for (const [name, content] of Object.entries(bootstrapReferences)) files[`references/${name}`] = content
	return files
}

/**
 * Every skill `luca bootstrap` writes into a project's `.claude/skills`,
 * as skill name, then path under that skill's folder, then content.
 * luca-framework comes first. The rest come from docs/bootstrap/skills.
 */
export function bundledSkills(): Record<string, Record<string, string>> {
	return { [FRAMEWORK_SKILL]: lucaFrameworkSkill(), ...bootstrapSkills }
}

/**
 * Write every bundled skill under `skillsRoot`. Each skill folder is removed
 * first, so a file a newer release dropped does not stay behind. Folders of
 * other skills in `skillsRoot` are not touched.
 */
export async function writeBundledSkills(container: any, skillsRoot: string): Promise<Array<{ name: string; files: number }>> {
	const fs = container.feature('fs')
	const { paths } = container
	const written: Array<{ name: string; files: number }> = []

	for (const [name, files] of Object.entries(bundledSkills())) {
		const folder = paths.resolve(skillsRoot, name)
		if (fs.exists(folder)) await fs.rm(folder, { recursive: true, force: true })
		for (const [file, content] of Object.entries(files)) {
			const target = paths.resolve(folder, file)
			fs.ensureFolder(paths.dirname(target))
			await fs.writeFileAsync(target, content)
		}
		written.push({ name, files: Object.keys(files).length })
	}

	return written
}
