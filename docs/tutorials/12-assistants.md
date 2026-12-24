---
title: Building Assistants
tags: [assistants, ai, openai, tools, hooks, conversation, CORE.md]
---

# Building Assistants

Assistants are AI-powered conversational agents defined by a file-based convention. Each assistant lives in its own folder with a system prompt, tools, hooks, and documentation.

## Directory Structure

```
assistants/my-assistant/
├── CORE.md           # System prompt, with optional YAML frontmatter (required)
├── tools.ts          # Tool definitions with Zod schemas, and the features it uses
├── hooks.ts          # Lifecycle hooks
└── skills/           # Skill folders the assistant brings with it
```

`luca scaffold assistant my-assistant` writes a working folder to start from.

## CORE.md -- The System Prompt

This is the assistant's personality and instructions. It's a markdown file that becomes the system message:

```markdown
# Customer Support Assistant

You are a helpful customer support agent for Acme Corp. You help users with
billing questions, account issues, and product information.

Always research internal docs before answering product questions.
Be polite and concise.
```

## tools.ts -- Tool Definitions

Each tool is a key in `schemas` plus an exported function of the same name. The function gets one argument: the parsed options. `container` and `assistant` are globals in this file.

```typescript
import { z } from 'zod'
import type { Assistant, AGIContainer } from 'luca/agi'
declare global { var assistant: Assistant; var container: AGIContainer }

export const schemas = {
  lookupOrder: z.object({
    orderId: z.string().describe('The order ID to look up'),
  }).describe('Look up an order by its ID to get status and tracking info'),

  createTicket: z.object({
    subject: z.string().describe('Brief ticket subject line'),
    priority: z.enum(['low', 'medium', 'high']).describe('Ticket priority'),
    description: z.string().describe('Detailed description of the issue'),
  }).describe('Create a new support ticket'),
}

export async function lookupOrder({ orderId }: z.infer<typeof schemas.lookupOrder>) {
  // In a real app, query your database
  return { orderId, status: 'shipped', trackingNumber: 'ABC123' }
}

export async function createTicket({ subject, priority }: z.infer<typeof schemas.createTicket>) {
  const ticketId = `TICKET-${Date.now()}`
  return { ticketId, subject, priority, message: `Ticket ${ticketId} created` }
}

// Tools from container features. container.features.availableToolsProviders lists them.
export const use = [
  container.feature('fileTools').toTools({ only: ['readFile', 'searchFiles'] }),
]
```

**Important:** The `.describe()` on the schema object is the tool description the model sees. Every exported function becomes a tool, so do not export helper functions.

## hooks.ts -- Lifecycle Hooks

Each exported function is named after an assistant event. The first argument is always the assistant.

```typescript
import type { Assistant } from 'luca/agi'

export function started(assistant: Assistant) {
  console.log('[assistant] Session started')
}

// Before each tool call. Set ctx.skip and ctx.result to answer the call yourself.
export function beforeToolCall(assistant: Assistant, ctx: any) {
  console.log(`[assistant] Calling tool: ${ctx.name}`, ctx.args)
}

export function answered(assistant: Assistant, reply: string) {
  console.log(`[assistant] ${reply.slice(0, 100)}...`)
}
```

## Reference Material

To let the assistant read the project's documents, give it a feature that has tools for that, in the `use` export: `container.feature('docsReader', { contentDb: container.paths.resolve('docs') })` for the `docs/` folder, or `container.feature('skillsLibrary', { locations, only })` for skill folders. In CORE.md, tell the assistant to look things up before it answers.

## Using the Assistant

### In a Script

Create the assistant through the `assistantsManager`, so the project's `assistants/options.yml` and model provider settings apply:

```typescript
import container from 'luca/agi'

const manager = container.feature('assistantsManager')
await manager.discover()
const assistant = manager.create('my-assistant')

// Ask a question
const answer = await assistant.ask('What is the return policy?')
console.log(answer)

// Multi-turn conversation
const follow = await assistant.ask('And how long does the refund take?')
console.log(follow)
```

### In an Endpoint

Expose the assistant as an API:

```typescript
// endpoints/ask.ts
import { z } from 'zod'
import type { EndpointContext } from 'luca'

export const path = '/api/ask'
export const description = 'Ask the support assistant a question'
export const tags = ['assistant']

export const postSchema = z.object({
  question: z.string().describe('Your question'),
})

export async function post(params: z.infer<typeof postSchema>, ctx: EndpointContext) {
  const manager = ctx.container.feature('assistantsManager')
  await manager.discover()
  const assistant = manager.create('my-assistant')

  const answer = await assistant.ask(params.question)
  return { answer }
}
```

### Streaming Responses

```typescript
const assistant = container.feature('assistantsManager').create('my-assistant')

// Listen for chunks as they arrive
assistant.on('chunk', (text) => {
  process.stdout.write(text)
})

await assistant.ask('Explain quantum computing')
```

## Best Practices

1. **Write focused CORE.md prompts** -- tell the assistant exactly what it is and what it should/shouldn't do
2. **Keep tools simple** -- each tool should do one thing. The AI model is better at composing simple tools than using complex ones
3. **Give it reference material** -- a docs or skills feature in `use` lets the assistant look things up rather than rely on the model's training data
4. **Use Zod `.describe()`** -- the descriptions on schemas and fields are what the model sees to decide when and how to call tools
5. **Test with real questions** -- ask the assistant the kinds of things real users will ask
