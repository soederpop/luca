/**
 * Stands in for the `node-uuid` package inside the Worker bundle.
 *
 * node-uuid seeds itself from a random source while the module loads, and
 * Cloudflare forbids random values in global scope, so the real package
 * cannot be imported there. The build maps `node-uuid` to this file.
 */
function v4(): string {
	return crypto.randomUUID()
}

export { v4 }
export default { v4 }
