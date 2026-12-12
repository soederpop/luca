/**
 * The publisher's own scrub list, kept outside the repo so its words never
 * land in public source. One rule per line: `pattern => replacement` rewrites
 * text, a bare `pattern` is forbidden and stops the publish if the text
 * still has it. Patterns are case-insensitive regular expressions. `#` starts a comment.
 */
export async function readPrivateRules(fs: any, file: string) {
  const replace: Array<[RegExp, string]> = []
  const forbid: RegExp[] = []
  if (!fs.existsSync(file)) return { replace, forbid }
  for (const raw of String(await fs.readFileAsync(file)).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const [pattern, to] = line.split(/\s+=>\s+/)
    if (to != null) replace.push([new RegExp(pattern!, 'gi'), to])
    else forbid.push(new RegExp(pattern!, 'i'))
  }
  return { replace, forbid }
}
