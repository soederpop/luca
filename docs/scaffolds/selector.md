# Building a Selector

A selector returns data. Where commands perform actions, selectors query and return structured results with built-in caching. Selectors live in a project's `selectors/` folder and are automatically discovered.

When to build a selector:
- You need to query project data (package info, file listings, config values)
- The result benefits from caching (keyed by git SHA or custom key)
- You want the data available via `container.select('name')` or `luca select name`

## Imports

```ts
import { z } from 'zod'
import type { ContainerContext } from 'luca'
```

## Args Schema

Define the selector's input arguments with Zod.

```ts
export const argsSchema = z.object({
  // Add your input arguments here.
  // Example: field: z.string().optional().describe('Specific field to return'),
})
```

## Description

Export a description string for discoverability:

```ts
export const description = '{{description}}'
```

## Caching

Selectors cache by default. The default cache key is `hashObject({ selectorName, args, gitSha })`: same args and same commit give a cache hit.

A selector is a good fit for **facts that are a pure function of the committed files**: the dependency graph, the exported API, the list of tests. If the commit does not change, the fact does not change, so the cache is always correct.

The default key does **not** see these changes. If your fact depends on one of them, you get stale data:

- **Uncommitted edits.** `gitSha` is HEAD only. Edit `package.json` without a commit and the selector returns the old value.
- **No git repo.** `gitSha` is `'unknown'`, so the first result is cached forever.
- **Edits to the selector itself.** Change `run()` at the same commit and you get the result of the old code.
- **Anything outside the tree.** `node_modules`, env vars, the clock, network APIs.

Export a `cacheKey(args, context)` that returns a string built from the inputs your fact actually reads. The framework adds the selector name for you, so keys from different selectors never collide. `cacheKey` is synchronous.

```ts
export function cacheKey(args: z.infer<typeof argsSchema>, context: ContainerContext) {
  const { container } = context
  // Key on the content of the file we read, so uncommitted edits are seen too.
  const manifest = container.feature('fs').readFile('package.json')
  return container.utils.hashObject({ args, manifest })
}
```

To disable caching:

```ts
export const cacheable = false
```

## Handler

Export a `run` function that returns data. It receives parsed args and the container context.

```ts
export async function run(args: z.infer<typeof argsSchema>, context: ContainerContext) {
  const { container } = context
  // Query and return your data
  return { /* your data */ }
}
```

## Complete Example

```ts
import { z } from 'zod'
import type { ContainerContext } from 'luca'

export const description = '{{description}}'

export const argsSchema = z.object({})

export async function run(args: z.infer<typeof argsSchema>, context: ContainerContext) {
  const { container } = context

  // Return your data here
  return {}
}
```

## Conventions

- **File location**: `selectors/{{kebabName}}.ts` in the project root. Discovered automatically.
- **Naming**: kebab-case for filename. `luca select {{kebabName}}` maps to `selectors/{{kebabName}}.ts`.
- **Use the container**: Never import `fs`, `path` directly. Use `container.feature('fs')`, `container.paths`.
- **Return data**: The `run` function must return the data. It gets wrapped in `{ data, cached, cacheKey }` by the framework.
- **Caching**: On by default. Override `cacheKey()` for custom invalidation, or set `cacheable = false` to skip.
- **CLI**: `luca select {{kebabName}}` runs the selector and prints JSON. Use `--json` for data only, `--no-cache` to force fresh.
