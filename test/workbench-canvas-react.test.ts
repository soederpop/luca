import { describe, it, expect } from 'bun:test'
import { rewriteStaticImports, canvasCodeToJs, canvasImportMap, importMapScript, leadingJsdoc, vendorFile, CANVAS_VENDOR } from '../src/workbench/canvas-react'
import { canvasCsp, canvasHtml } from '../src/workbench/canvas'
import { NodeContainer } from '../src/node/container'

const transpiler = new NodeContainer().feature('transpiler')

describe('rewriteStaticImports', () => {
	it('turns each import form into a dynamic import', () => {
		expect(rewriteStaticImports(`import React from 'react'`)).toBe(`const { default: React } = await import("react")`)
		expect(rewriteStaticImports(`import * as d3 from "d3"`)).toBe(`const d3 = await import("d3")`)
		expect(rewriteStaticImports(`import { useState, useEffect as fx } from 'react';`)).toBe(`const { useState, useEffect: fx } = await import("react")`)
		expect(rewriteStaticImports(`import R, { useState } from 'react'`)).toBe(`const { default: R, useState } = await import("react")`)
		expect(rewriteStaticImports(`import 'some-polyfill'`)).toBe(`await import("some-polyfill")`)
		expect(rewriteStaticImports(`import R, * as All from 'react'`)).toBe(`const All = await import("react"); const R = All.default`)
	})

	it('drops type imports and type specifiers, and handles multi-line clauses', () => {
		expect(rewriteStaticImports(`import type { FC } from 'react'`)).toBe('')
		expect(rewriteStaticImports(`import {\n  useState,\n  type FC,\n} from 'react'`)).toBe(`const { useState } = await import("react")`)
	})

	it('leaves dynamic imports and other code alone', () => {
		const code = `const m = await import('react')\nconst important = 1`
		expect(rewriteStaticImports(code)).toBe(code)
	})
})

describe('canvasCodeToJs', () => {
	it('compiles JSX to the page factory and loads it first', () => {
		const js = canvasCodeToJs(`import { Board } from '@project/Board'\nawait mount(<Board size={3} />)`, transpiler)
		expect(js).toContain(`await import("@project/Board")`)
		expect(js).toContain('__lucaJsx.h(Board')
		expect(js.startsWith('const __lucaJsx = await window.__lucaJsx();')).toBe(true)
	})

	it('strips types, keeps a top-level return, and adds no React when there is no JSX', async () => {
		const js = canvasCodeToJs(`const n: number = 2\nreturn n * 2`, transpiler)
		expect(js).toContain('const n = 2')
		expect(js).toContain('return n * 2')
		expect(js).not.toContain('__lucaJsx')
		expect(await new Function(`return (async () => {${js}})()`)()).toBe(4)
	})

	it('keeps a lone expression an expression, so its value comes back', () => {
		expect(canvasCodeToJs('canvas.width', transpiler).trim()).toBe('canvas.width;')
	})

	it('falls back to ts for a generic cast tsx cannot parse', () => {
		expect(canvasCodeToJs('const x = <number>(1 + 1)\nreturn x', transpiler)).toContain('const x = 1 + 1')
	})
})

describe('import map', () => {
	it('maps every vendor name, luca and @project with the key', () => {
		const { imports } = canvasImportMap({ key: 'abc', vendorBase: '/canvas/_vendor/' })
		for (const spec of Object.keys(CANVAS_VENDOR)) expect(imports[spec]).toBe('/canvas/_vendor/' + CANVAS_VENDOR[spec])
		expect(imports['luca']).toBe('/canvas/runtime/luca.mjs?key=abc')
		expect(imports['@project/']).toBe('/canvas/_components/abc/')
	})

	it('goes in the page with a CSP hash that matches it', async () => {
		const map = importMapScript(canvasImportMap({ key: 'k', vendorBase: '/canvas/_vendor/' }))
		const html = canvasHtml('x', 'X', 'k', map.text)
		expect(html).toContain(`<script type="importmap">${map.text}</script>`)
		// The map must come before kit.js and the boot module.
		expect(html.indexOf('importmap')).toBeLessThan(html.indexOf('kit.js'))
		const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(map.text))).toString('base64')
		expect(map.hash).toBe(`'sha256-${digest}'`)
		expect(canvasCsp([map.hash])).toContain(`script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' https://unpkg.com ${map.hash}`)
		expect(canvasCsp()).not.toContain('sha256')
	})
})

describe('leadingJsdoc', () => {
	it('reads the first JSDoc block after imports, without tags', () => {
		const src = `import React from 'react'\n\n/**\n * A kanban board.\n * Drag cards between columns.\n * @param props the board\n */\nexport function Board() {}`
		expect(leadingJsdoc(src)).toBe('A kanban board. Drag cards between columns.')
		expect(leadingJsdoc('export const x = 1')).toBeUndefined()
	})
})

describe('vendorFile', () => {
	it('allows modules, css and fonts in plain segments', () => {
		expect(vendorFile(['react.mjs'])).toEqual({ rel: 'react.mjs', type: 'text/javascript; charset=utf-8' })
		expect(vendorFile(['excalidraw', 'excalidraw.css'])?.type).toContain('text/css')
		expect(vendorFile(['excalidraw', 'fonts', 'Virgil', 'Virgil-Regular.woff2'])?.type).toBe('font/woff2')
	})

	it('refuses traversal, hidden files and other types', () => {
		expect(vendorFile(['..', 'browser.mjs'])).toBeUndefined()
		expect(vendorFile(['a..b.mjs'])).toBeUndefined()
		expect(vendorFile(['.env'])).toBeUndefined()
		expect(vendorFile(['package.json'])).toBeUndefined()
		expect(vendorFile([])).toBeUndefined()
	})
})
