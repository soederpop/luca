import { z } from 'zod'
import { Feature } from '../../feature.js'
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'

export const WorkerHelpersStateSchema = FeatureStateSchema.extend({})
export const WorkerHelpersOptionsSchema = FeatureOptionsSchema.extend({})

/**
 * The Worker's stand-in for the node `helpers` feature.
 *
 * On node, `helpers` discovers project helpers on disk and seeds the modules
 * that project files may import. A Worker has neither step: everything was
 * resolved at deploy time. The calls luca's shared code makes are kept as
 * no-ops so that code runs unchanged.
 *
 * @example
 * ```ts
 * container.feature('helpers').seedVirtualModules()   // does nothing in a Worker
 * ```
 */
export class WorkerHelpers extends Feature<z.infer<typeof WorkerHelpersStateSchema>, z.infer<typeof WorkerHelpersOptionsSchema>> {
	static override shortcut = 'features.workerHelpers' as const
	static override stability = 'experimental' as const
	static override category = 'system' as const
	static override stateSchema = WorkerHelpersStateSchema
	static override optionsSchema = WorkerHelpersOptionsSchema
	static { Feature.register(this as any, 'workerHelpers') }

	/** Nothing to seed: the worker vm already maps `luca` and `zod`. */
	seedVirtualModules(): void {}

	/** Nothing to discover: a Worker has no project folders to scan. */
	async discoverAll(): Promise<Record<string, string[]>> {
		return {}
	}
}

export default WorkerHelpers
