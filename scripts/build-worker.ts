// @ts-nocheck
// Builds the Cloudflare Worker runtime at dist/worker.mjs.
//
// `luca deploy` uploads this file next to a project's own code. The compiled
// binary has no bundler, so it needs the runtime prebuilt; the package.json
// "./worker" export points at the source for projects that bundle themselves.
import path from "path"
import { mkdirSync, writeFileSync } from "fs"
import { buildWorkerRuntime } from "../src/worker/runtime-bundle.ts"

const sourceDir = path.resolve(import.meta.dir, "../src/worker")
const outfile = path.resolve(import.meta.dir, "../dist/worker.mjs")

const code = await buildWorkerRuntime(sourceDir)
mkdirSync(path.dirname(outfile), { recursive: true })
writeFileSync(outfile, code)

console.log(`Built worker runtime: dist/worker.mjs (${(code.length / 1024 / 1024).toFixed(2)}MB)`)
