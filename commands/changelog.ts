import { z } from 'zod'
import type { ContainerContext } from 'luca'
import { CommandOptionsSchema } from 'luca/schemas'
import { publishChangelog } from '../scripts/lib/changelog'

export const positionals = ['tag']

export const argsSchema = CommandOptionsSchema.extend({
  tag: z.string().optional().describe('Release tag. Defaults to the version in package.json'),
  dryRun: z.boolean().default(false).describe('Write and save the notes without changing GitHub'),
  fresh: z.boolean().default(false).describe('Write the notes again instead of using the saved draft'),
  force: z.boolean().default(false).describe('Replace notes a person wrote on GitHub'),
  provider: z.string().default('claude-code').describe('Model provider that writes the notes'),
  model: z.string().optional().describe('Model name for that provider'),
  scrub: z.string().default('~/.luca/publish-scrub.txt').describe('Private word list, kept out of the repo. Notes that match a bare pattern are refused'),
})

async function changelog(options: z.infer<typeof argsSchema>, context: ContainerContext) {
  await publishChangelog(context.container as any, options)
}

export default {
  description: 'Write release notes from the commits, attach them to the GitHub release, and mark it latest if CI passed',
  positionals,
  argsSchema,
  handler: changelog,
}
