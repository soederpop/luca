---
name: developing-with-contentbase
description: >
  Developer-facing reference for working with contentbase — the ORM for structured
  Markdown that powers the docs/ collection. Use this skill when authoring models.ts,
  scripting against the collection with the TypeScript API, querying the collection,
  or validating documents with the contentDb feature. NOT for non-developer assistants
  who only need to read and write documents — they only need the content tools.
user-invocable: false
metadata:
  author: soederpop
  version: "1.0.0"
---

# Contentbase

Contentbase treats a folder of Markdown/MDX files as a typed, queryable database. Models are defined with Zod schemas, content sections are extracted from headings, documents have relationships — and it all lives on disk as plain `.md` files. No database. No build step.

**Detection signals** — this skill applies when any of the following are true:
- A `models.ts` or `index.ts` that imports from `contentbase` exists in a docs folder
- Code uses `container.feature('contentDb')`
- `package.json` has a `contentbase` key or `contentbase` in dependencies
- A folder of markdown files with YAML frontmatter needs structured querying

---

## 1. Mental Model

```
Folder of .md files  ──▶  Collection  ──▶  Typed Model Instances
       │                      │                     │
  frontmatter = meta     models.ts          query, validate,
  headings = sections    (Zod schemas)      serialize, relate
  sub-headings = children
```

Everything is a file. The collection loads them, the model definitions give them types, and the query system lets you filter and traverse them. When you edit a document, you're editing a markdown file. When you save, you're writing a markdown file.

### Key concepts

| Concept | What it is | Where it lives |
|---------|-----------|----------------|
| **Collection** | The database. Loads a directory tree of .md files | `new Collection({ rootPath })` |
| **Document** | A single .md file with AST, frontmatter, sections | `collection.document(pathId)` |
| **Model** | A type definition: schema, sections, relationships | `defineModel("Name", { ... })` |
| **Model Instance** | A Document + its Model applied = typed accessors | `collection.getModel(pathId, Model)` |
| **Section** | Structured data extracted from a heading's content | `section("Heading", { extract })` |
| **Path ID** | The file path without extension, relative to root | `"epics/authentication"` |
| **Prefix** | Subfolder that determines model assignment | `prefix: "epics"` → `epics/*.md` |

### File layout

This is a theoretical file layout.  Each subfolder generally contains documents of the same Model.

```
docs/
├── models.ts                    # Model definitions (Zod schemas)
├── index.ts                     # Optional: Collection setup with registrations
├── templates/                   # Optional: scaffolds for new documents
│   ├── Epic.md
│   └── Story.md
├── README.md                    # Generated: model documentation
├── TABLE-OF-CONTENTS.md         # Generated: document listing
├── epics/
│   ├── authentication.md        # pathId: "epics/authentication"
│   └── payments.md
├── stories/
│   └── authentication/
│       ├── user-can-register.md  # pathId: "stories/authentication/user-can-register"
│       └── user-can-login.md
└── tasks/
    └── fix-login-bug.md
```

---

## 2. The contentDb Feature

Luca ships contentbase inside the `contentDb` feature. There is no separate contentbase binary to install. Use the feature in code, or from the shell with `luca eval`. `rootPath` defaults to `./docs`.

```ts
const contentDb = container.feature('contentDb')   // or { rootPath: './content' }
await contentDb.load()
```

### Orientation

```ts
await contentDb.getCollectionOverview()                  // models, counts
await contentDb.describeContentModel({ model: 'Epic' })  // fields, sections, relationships
await contentDb.listDocuments({ model: 'Story' })        // path IDs
contentDb.modelNames                                     // registered model names
contentDb.modelLoadError                                 // why models.ts did not load, or null
```

### Validation

Validate after every change to `docs/`. Both methods reload from disk first, so they see a file you just wrote. Errors are plain-language strings.

```ts
// One document
const result = await contentDb.validateDocument({ id: 'epics/authentication' })
result.valid    // boolean
result.errors   // string[]

// Every document, or one model's documents
const report = await contentDb.validateAllDocuments()
const stories = await contentDb.validateAllDocuments({ model: 'Story' })
report.invalid  // [{ id, model, errors }]
report.skipped  // documents with no model to check against
```

From the shell:

```bash
luca eval "await container.feature('contentDb').validateAllDocuments()"
luca eval "await container.feature('contentDb').validateDocument({ id: 'epics/authentication' })"
```

### Reading, querying and search

```ts
await contentDb.readDocument({ id: 'epics/authentication', include: ['Overview'] })
await contentDb.readMultipleDocuments({ ids: ['epics/auth', 'epics/payments'] })
await contentDb.queryDocuments({ model: 'Story', where: '{"meta.status":"ready"}', limit: 10 })
await contentDb.searchContent({ pattern: 'TODO' })
await contentDb.query(contentDb.models.Story).fetchAll()   // fluent builder, see section 4
```

### Documentation generation

```ts
// Writes README.md (model summary) and TABLE-OF-CONTENTS.md to the collection root
await contentDb.summarize()
```

Run `luca describe contentDb` for every method and its arguments.

---

## 3. Defining Models

Models live in a `models.ts` (or are registered in an `index.ts`). Everything uses `defineModel()` from contentbase.

### Basic model

```ts
import { defineModel, z } from "contentbase";

export const Task = defineModel("Task", {
  prefix: "tasks",
  meta: z.object({
    status: z.enum(["pending", "active", "done"]).default("pending"),
    priority: z.enum(["low", "medium", "high"]).optional(),
    assignee: z.string().optional(),
  }),
  defaults: {
    status: "pending",
  },
});
```

The `prefix` determines which folder's documents match this model. Files at `tasks/*.md` become Task instances. If prefix is omitted, it's auto-pluralized from the name.

### Sections

Extract typed, structured data from heading-based sections in the document body:

```ts
import { defineModel, section, z, toString } from "contentbase";

export const Story = defineModel("Story", {
  prefix: "stories",
  meta: z.object({
    status: z.enum(["draft", "ready", "shipped"]).default("draft"),
  }),
  sections: {
    acceptanceCriteria: section("Acceptance Criteria", {
      extract: (query) =>
        query.selectAll("listItem").map((n) => toString(n)),
      schema: z.array(z.string()).min(1),
      alternatives: ["Requirements"],  // fallback heading names
    }),
    links: section("Links", {
      extract: (query) =>
        Object.fromEntries(
          query.selectAll("link").map((l) => [toString(l), l.url])
        ),
      schema: z.record(z.string(), z.string()),
    }),
  },
});
```

Sections are lazily extracted on first access and cached. The `extract` function receives an `AstQuery` scoped to the content under that heading.

### Relationships

```ts
import { defineModel, hasMany, belongsTo, z } from "contentbase";

export const Epic = defineModel("Epic", {
  prefix: "epics",
  meta: z.object({
    status: z.enum(["created", "in-progress", "complete"]).default("created"),
  }),
  relationships: {
    // Children extracted from sub-headings under "## Stories"
    stories: hasMany(() => Story, { heading: "Stories" }),
  },
});

export const Story = defineModel("Story", {
  prefix: "stories",
  meta: z.object({
    status: z.enum(["draft", "ready"]).default("draft"),
    epic: z.string().optional(),
  }),
  relationships: {
    // Parent resolved via frontmatter foreign key
    epic: belongsTo(() => Epic, {
      foreignKey: (doc) => doc.meta.epic as string,
    }),
  },
});
```

- **hasMany**: Extracts child documents from sub-headings within the parent document
- **belongsTo**: Resolves a parent document via a frontmatter field

Relationship targets use thunks (`() => Model`) to handle circular references.

### Computed properties

```ts
computed: {
  isComplete: (self) => self.meta.status === "complete",
  storyCount: (self) => self.relationships.stories.fetchAll().length,
}
```

### Path patterns

Infer frontmatter values from file paths:

```ts
const Story = defineModel("Story", {
  prefix: "stories",
  pattern: "stories/:epic/:slug",
  meta: z.object({
    epic: z.string(),
    slug: z.string(),
  }),
});
// stories/auth/user-login.md → { epic: "auth", slug: "user-login" }
```

### Model discovery

Models are resolved in this order:

1. **index.ts** — Imports your Collection instance with registered models (recommended)
2. **models.ts** — Auto-registers all exported model definitions
3. **Auto-discovery** — Scans subdirectories and generates basic models from folder names

---

## 4. The TypeScript API

### Loading a collection

```ts
import { Collection } from "contentbase";

const collection = new Collection({ rootPath: "./docs" });
await collection.load();
```

If `models.ts` exists in the root path and no models are registered, they're auto-discovered.

### Querying

```ts
// Fluent query builder
const results = await collection
  .query(Story)
  .where("meta.status", "ready")
  .whereExists("meta.epic")
  .sort("title", "asc")
  .limit(10)
  .fetchAll();

// Shorthand methods
const first = await collection.query(Epic).first();
const count = await collection.query(Story).count();

// Object shorthand
const drafts = await collection
  .query(Story)
  .where({ "meta.status": "draft" })
  .fetchAll();

// Comparison operators
const urgent = await collection
  .query(Story)
  .whereGt("meta.points", 5)
  .whereIn("meta.status", ["created", "in-progress"])
  .fetchAll();
```

Available operators: `eq`, `neq`, `in`, `notIn`, `gt`, `lt`, `gte`, `lte`, `contains`, `startsWith`, `endsWith`, `regex`, `exists`.

### Working with documents

```ts
const doc = collection.document("epics/authentication");

// Read
doc.title;          // "Authentication"
doc.meta;           // { priority: "high", status: "created" }
doc.content;        // markdown body (without frontmatter)
doc.rawContent;     // full file content with frontmatter

// AST querying
doc.astQuery.selectAll("heading");
doc.astQuery.findHeadingByText("Stories");
doc.nodes.links;         // all link nodes
doc.nodes.tables;        // all table nodes
doc.nodes.codeBlocks;    // all code blocks
doc.nodes.tablesAsData;  // tables as { headers, rows } objects

// Section operations (immutable by default — returns new Document)
const updated = doc.replaceSectionContent("Stories", newMarkdown);
const expanded = doc.appendToSection("Stories", "### New Story\nDetails");
const trimmed = doc.removeSection("Notes");

// Mutable when needed
doc.replaceSectionContent("Stories", newMarkdown, { mutate: true });

// Persistence
await doc.save();
await doc.reload();
```

### Working with model instances

```ts
const epic = collection.getModel("epics/authentication", Epic);

epic.id;                    // "epics/authentication"
epic.title;                 // "Authentication"
epic.meta.status;           // "created" (typed)
epic.meta.priority;         // "high" | "medium" | "low" | undefined
epic.computed.isComplete;   // false

// Relationships
const stories = epic.relationships.stories.fetchAll();
const first = epic.relationships.stories.first();

// Validation
const result = await epic.validate();
result.valid;    // boolean
result.errors;   // ZodIssue[]

// Serialization
epic.toJSON();
epic.toJSON({ sections: ["stories"], computed: ["isComplete"] });

// Update and save
Object.assign(epic.document.meta, { status: "in-progress" });
await epic.document.save();
```

### Standalone parsing

Parse any markdown file or string without a Collection:

```ts
import { parse } from "contentbase";

const doc = await parse("./path/to/file.md");
// or
const doc = await parse("# Hello\n\nWorld");

doc.title;
doc.meta;
doc.astQuery.selectAll("heading");
doc.querySection("Introduction").selectAll("paragraph");
```

### Extracting sections across documents

```ts
import { extractSections } from "contentbase";

const combined = extractSections([
  { source: doc1, sections: "Acceptance Criteria" },
  { source: doc2, sections: ["Acceptance Criteria", "Mockups"] },
], {
  title: "All Acceptance Criteria",
  mode: "grouped",    // "grouped" (default) or "flat"
  onMissing: "skip",  // "skip" (default) or "throw"
});
```

### JSON Query DSL

For querying with plain JSON instead of code. `contentDb.queryDocuments` takes `where` in this form, as a JSON string:

```json
{
  "model": "Story",
  "where": {
    "meta.status": "ready",
    "meta.points": { "$gte": 5 }
  },
  "sort": { "meta.priority": "desc" },
  "select": ["id", "title", "meta"],
  "limit": 10,
  "method": "fetchAll"
}
```

**Where value shortcuts:**
- Literal → implicit `$eq`: `"meta.status": "active"`
- Array → implicit `$in`: `"meta.tags": ["a", "b"]`
- Operator object → explicit: `"meta.priority": { "$gt": 5 }`

**Operators:** `$eq`, `$neq`, `$in`, `$notIn`, `$gt`, `$lt`, `$gte`, `$lte`, `$contains`, `$startsWith`, `$endsWith`, `$regex`, `$exists`

### Collection actions

```ts
collection.action("publish", async (coll, instance, opts) => {
  Object.assign(instance.document.meta, { status: "published" });
  await instance.document.save();
});

// Run from code
await instance.runAction("publish");

```

---

## 5. Common Workflows

### Scripting with contentbase

Contentbase is ideal for scripting operations across structured markdown collections:

```ts
import { Collection } from "contentbase";

// Load the collection
const collection = new Collection({ rootPath: "./docs" });
await collection.load();

// Find all tasks that are overdue
const overdue = await collection
  .query(Task)
  .where("meta.status", "neq", "done")
  .whereLt("meta.dueDate", new Date().toISOString())
  .fetchAll();

// Batch update
for (const task of overdue) {
  Object.assign(task.document.meta, { status: "overdue" });
  await task.document.save();
}
```

### Building a knowledge base

Define models for your domain, then query and extract:

```ts
// Find all decisions tagged with "architecture"
const decisions = await collection
  .query(Decision)
  .whereContains("meta.tags", "architecture")
  .sort("updatedAt", "desc")
  .fetchAll();

// Extract summaries across all decisions into a single document
const combined = extractSections(
  decisions.map(d => ({ source: d.document, sections: "Summary" })),
  { title: "Architecture Decision Log", mode: "grouped" }
);
```

### Updating frontmatter programmatically

```ts
const doc = collection.document("tasks/fix-login-bug");
Object.assign(doc.meta, { status: "done", completedAt: new Date().toISOString() });
await doc.save();
```

**Important:** Always use the Document API for meta updates. Don't manually serialize YAML or reconstruct frontmatter strings — the Document class handles that via `rawContent`.

### Using section operations

```ts
const doc = collection.document("epics/authentication");

// Append a new story to the Stories section
const updated = doc.appendToSection("Stories", `
### Password Reset

As a user, I want to reset my password so I can regain access to my account.
`);
await updated.save();

// Replace a section entirely
const replaced = doc.replaceSectionContent("Notes", "Updated notes content here.");
await replaced.save();

// Remove a section
const trimmed = doc.removeSection("Deprecated");
await trimmed.save();
```

---

## 6. Rules and Anti-Patterns

### Do

- **Call `contentDb.getCollectionOverview()` first** to understand any collection before making changes
- **Call `contentDb.validateAllDocuments()`** after any change to documents or models, and `validateDocument({ id })` after writing one document
- **Use the Document API** for programmatic meta updates (`Object.assign(doc.meta, ...)`)
- **Use path IDs** everywhere — they're the primary key (`"epics/authentication"`, not file paths)
- **Use sections for structured extraction** — don't regex-parse markdown body text
- **Use the query builder** for filtering — don't load all documents and filter in JS
- **Use templates** (`templates/<Model>.md`) for consistent document scaffolding
- **Ensure every document has an H1 title** as the first line after frontmatter — derive it from the filename (kebab-case to Title Case), preserving acronyms and proper nouns (e.g., `mcp-cloudflare-tunnels.md` → `# MCP Cloudflare Tunnels`)

### Don't

- **Don't manually write YAML frontmatter** in code — use `doc.meta` + `doc.save()`
- **Don't use `fs.readFileSync` or `fs.writeFileSync`** to modify collection documents
- **Don't hardcode file extensions** — documents can be `.md` or `.mdx`
- **Don't leave a new document unvalidated** — start from `templates/<Model>.md` when it exists, then call `contentDb.validateDocument({ id })`
- **Don't parse markdown with regex** — use the AST query system (`doc.astQuery`, `doc.nodes`)
- **Don't forget `await collection.load()`** — the collection is empty until loaded
- **Don't mutate model instances directly** — mutate the underlying `document.meta` and save
- **Don't create documents without an H1 title** — every document must have `# Title` as the first content line after frontmatter
- **Don't use H1 titles that diverge from the filename words** — the title should be a natural Title Case rendering of the kebab-case filename

---

## 7. Quick Reference

### Imports

```ts
import {
  Collection,
  Document,
  defineModel,
  section,
  hasMany,
  belongsTo,
  parse,
  extractSections,
  z,
  toString,
} from "contentbase";
```

### contentDb cheatsheet

```ts
const contentDb = container.feature('contentDb')
await contentDb.getCollectionOverview()                 // What models and docs exist?
await contentDb.describeContentModel({ model: 'Epic' }) // One model's schema
await contentDb.validateAllDocuments()                  // Check everything
await contentDb.validateDocument({ id: 'epics/auth' })  // Check one document
await contentDb.searchContent({ pattern: 'TODO' })      // Find TODOs
await contentDb.readDocument({ id: 'epics/auth', include: ['Overview'] })  // Pull sections out
await contentDb.summarize()                             // Regenerate README.md + TOC
```

### Query operators

| Fluent method | JSON DSL | Description |
|---------------|----------|-------------|
| `.where(path, value)` | `"path": value` | Equality |
| `.whereIn(path, [...])` | `"path": [...]` | In array |
| `.whereGt(path, n)` | `"path": { "$gt": n }` | Greater than |
| `.whereLt(path, n)` | `"path": { "$lt": n }` | Less than |
| `.whereGte(path, n)` | `"path": { "$gte": n }` | Greater or equal |
| `.whereLte(path, n)` | `"path": { "$lte": n }` | Less or equal |
| `.whereContains(path, s)` | `"path": { "$contains": s }` | String contains |
| `.whereStartsWith(path, s)` | `"path": { "$startsWith": s }` | Starts with |
| `.whereEndsWith(path, s)` | `"path": { "$endsWith": s }` | Ends with |
| `.whereRegex(path, r)` | `"path": { "$regex": r }` | Regex match |
| `.whereExists(path)` | `"path": { "$exists": true }` | Field exists |


### Query DSL Overview

The Query endpoint and method on the collection accepts a JSON format of a Query DSL for over the wire querying.

See [references/query-dsl-overview.md](./references/query-dsl-overview.md)
