import { z } from 'zod'
import { Feature } from '../../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { resolvePath } from '../paths.js'

export const WorkerVmStateSchema = FeatureStateSchema.extend({
	moduleCount: z.number().describe('How many project modules the bundle holds'),
})
export type WorkerVmState = z.infer<typeof WorkerVmStateSchema>

export const WorkerVmOptionsSchema = FeatureOptionsSchema.extend({})
export type WorkerVmOptions = z.infer<typeof WorkerVmOptionsSchema>

/**
 * A project module compiled at deploy time. It takes the CommonJS trio plus the
 * names luca injects into project files, and fills `module.exports`.
 */
export type BundledModuleFactory = (
	module: { exports: any },
	exports: any,
	require: (id: string) => any,
	container: any,
	me: any,
	my: any,
	assistant: any,
	console: any,
) => void

/**
 * Loads the project modules that were compiled into the Worker.
 *
 * On node the `vm` feature transpiles a project file such as `tools.ts` when
 * it is first needed. A Worker cannot do that: Cloudflare forbids turning text
 * into code at run time. So `luca deploy` compiles each project module ahead
 * of time into a function, and this feature runs that function when code asks
 * for the file by path. The Worker container answers `container.feature('vm')`
 * with this feature, so `vm.loadModule(path, ctx)` keeps working.
 *
 * Inside a module, `require('zod')` and `require('luca')` return the same
 * instances the runtime uses.
 *
 * @example
 * ```ts
 * const vm = container.feature('vm')
 * const tools = vm.loadModule('assistants/concierge/tools.ts', { container, me: assistant, assistant })
 * ```
 */
export class WorkerVm extends Feature<WorkerVmState, WorkerVmOptions> {
	static override shortcut = 'features.workerVm' as const
	static override stability = 'experimental' as const
	static override category = 'dev-tools' as const
	static override stateSchema = WorkerVmStateSchema
	static override optionsSchema = WorkerVmOptionsSchema
	static { Feature.register(this as any, 'workerVm') }

	private _factories = new Map<string, BundledModuleFactory>()
	private _virtual = new Map<string, any>()

	override get initialState(): WorkerVmState {
		return { ...super.initialState, moduleCount: 0 }
	}

	private _abs(path: string): string {
		return resolvePath((this.container as any).cwd || '/', path)
	}

	/** Register a compiled project module under its source path. */
	addModule(path: string, factory: BundledModuleFactory): this {
		this._factories.set(this._abs(path), factory)
		this.state.set('moduleCount', this._factories.size)
		return this
	}

	/** Register many compiled modules from a `{ path: factory }` map. */
	addModules(modules: Record<string, BundledModuleFactory>): this {
		for (const [path, factory] of Object.entries(modules)) this._factories.set(this._abs(path), factory)
		this.state.set('moduleCount', this._factories.size)
		return this
	}

	/** Whether a module for this source path is in the bundle. */
	hasModule(path: string): boolean {
		return this._factories.has(this._abs(path))
	}

	/** Source paths of every bundled module, sorted. */
	get modulePaths(): string[] {
		return [...this._factories.keys()].sort()
	}

	/** Make `require(id)` inside project modules return these exports. */
	defineModule(id: string, exports: any): void {
		this._virtual.set(id, exports)
	}

	/**
	 * Run a bundled module and return its exports. Each call runs the module
	 * again with the given context, which is what gives every assistant its own
	 * `me` and `assistant`.
	 *
	 * @param filePath - The source path the module was bundled under
	 * @param ctx - Names the module sees as globals: container, me, my, assistant, console
	 * @throws When the path was not bundled, or the module requires an unknown id
	 */
	loadModule(filePath: string, ctx: Record<string, any> = {}): Record<string, any> {
		const abs = this._abs(filePath)
		const factory = this._factories.get(abs)
		if (!factory) {
			throw new Error(`${abs} is not in this Worker's bundle. A Worker can only load modules that were compiled at deploy time.`)
		}
		const module = { exports: {} as Record<string, any> }
		const require = (id: string) => {
			if (this._virtual.has(id)) return this._virtual.get(id)
			throw new Error(`Cannot require "${id}" from ${abs}: a Worker module can require only ${[...this._virtual.keys()].join(', ')}. Other imports are compiled in at deploy time.`)
		}
		const me = ctx.me ?? ctx.assistant
		factory(module, module.exports, require, ctx.container ?? this.container, me, ctx.my ?? me, ctx.assistant ?? me, ctx.console ?? console)
		return module.exports
	}
}

export default WorkerVm
