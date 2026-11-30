import { describe, it, expect } from 'bun:test'
import { BAKE_FILTERS_JS } from '../src/workbench/canvas-bake'

// The page code, run as the page would, with its two pure helpers handed back.
const { cssFilterOps, applyFilterOps } = new Function('window', `${BAKE_FILTERS_JS}\nreturn { cssFilterOps, applyFilterOps }`)({}) as {
	cssFilterOps: (f: string) => Array<[string, number]> | null
	applyFilterOps: (px: Uint8ClampedArray, ops: Array<[string, number]>) => void
}

const pixel = (r: number, g: number, b: number, a = 255) => new Uint8ClampedArray([r, g, b, a])

describe('cssFilterOps', () => {
	it('reads the computed form WebKit and Chromium give', () => {
		expect(cssFilterOps('invert(0.93) hue-rotate(180deg)')).toEqual([['invert', 0.93], ['hue-rotate', 180]])
		expect(cssFilterOps('invert(93%) hue-rotate(0.5turn)')).toEqual([['invert', 0.93], ['hue-rotate', 180]])
		expect(cssFilterOps('none')).toEqual([])
	})

	it('refuses filters it cannot reproduce per pixel', () => {
		expect(cssFilterOps('blur(2px)')).toBeNull()
		expect(cssFilterOps('invert(1) drop-shadow(0 0 2px black)')).toBeNull()
		expect(cssFilterOps('url(#f)')).toBeNull()
	})
})

describe('applyFilterOps', () => {
	it("turns Excalidraw's dark strokes light, as the screen shows them", () => {
		const px = pixel(0x1e, 0x1e, 0x1e)
		applyFilterOps(px, cssFilterOps('invert(0.93) hue-rotate(180deg)')!)
		// Gray stays gray through hue-rotate; invert(0.93) of #1e1e1e is #d3d3d3 (211).
		expect(px[0]).toBe(211)
		expect(Math.abs(px[0]! - px[1]!)).toBeLessThanOrEqual(1)
		expect(Math.abs(px[1]! - px[2]!)).toBeLessThanOrEqual(1)
	})

	it('keeps invert + hue-rotate(180) near the hue of a color, as dark modes rely on', () => {
		const px = pixel(220, 40, 40)
		applyFilterOps(px, [['invert', 1], ['hue-rotate', 180]])
		expect(px[0]).toBeGreaterThan(px[1]!)
		expect(px[0]).toBeGreaterThan(px[2]!)
	})

	it('leaves transparent pixels alone and scales alpha for opacity', () => {
		const clear = pixel(0, 0, 0, 0)
		applyFilterOps(clear, [['invert', 1]])
		expect([...clear]).toEqual([0, 0, 0, 0])
		const half = pixel(10, 10, 10)
		applyFilterOps(half, [['opacity', 0.5]])
		expect(half[3]).toBe(128)
	})

	it('does brightness, contrast and grayscale', () => {
		const b = pixel(100, 100, 100); applyFilterOps(b, [['brightness', 2]]); expect(b[0]).toBe(200)
		const c = pixel(100, 100, 100); applyFilterOps(c, [['contrast', 0]]); expect(c[0]).toBe(128)
		const g = pixel(255, 0, 0); applyFilterOps(g, [['grayscale', 1]]); expect(g[0]).toBe(g[1]!); expect(g[1]).toBe(g[2]!)
	})
})
