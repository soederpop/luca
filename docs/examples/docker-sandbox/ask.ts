// Ask the librarian one question and print the answer.
//   luca run ask.ts --question "How long are nightly snapshots kept?"
declare const container: any

const question = String(container.argv.question || '').trim()
if (!question) {
	console.error('Pass a question: luca run ask.ts --question "..."')
	process.exit(1)
}

const manager = container.feature('assistantsManager')
await manager.discover()
const librarian = manager.create('librarian', { historyMode: 'lifecycle' })

// Print each tool call, so the transcript shows where the answer came from.
librarian.on('toolCall', (name: string, args: any) => console.log(`[tool] ${name} ${JSON.stringify(args)}`))

const provider = container.feature('modelProviders').resolveDefaultId()
console.log(`[model] provider=${provider}`)
console.log(`[question] ${question}`)
console.log(`[answer] ${await librarian.ask(question)}`)
