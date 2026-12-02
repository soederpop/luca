import type { Assistant } from '@soederpop/luca/agi'

declare global {
	var assistant: Assistant
}

// Record the run under logs/traces so `luca inspect` can replay it.
export async function started() {
	assistant.container.feature('assistantTrace').attach(assistant)
}
