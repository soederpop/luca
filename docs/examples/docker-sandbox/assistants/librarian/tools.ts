declare const container: any

// The docs folder comes from DOCS_DIR, default /docs: the read-only mount.
// contentDb gives the assistant its read tools (listDocuments, readDocument,
// ...). Only the read tools are passed, so the model is never offered a write.
const docs = container.feature('contentDb', { rootPath: process.env.DOCS_DIR || '/docs' })

export const use = [
	docs.toTools({ only: ['getCollectionOverview', 'listDocuments', 'readDocument', 'readMultipleDocuments'] }),
]
