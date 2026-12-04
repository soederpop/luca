/** Set on every process luca starts. The value is the pid of the luca process that started it. */
export const SUBPROCESS_ENV = 'LUCA_SUBPROCESS'

/**
 * The environment for a child process: `base`, then `extra`, then the marker.
 *
 * The marker goes last, because `base` or `extra` is often a copy of
 * process.env: in a luca that was itself started by luca, that copy holds the
 * grandparent's pid.
 *
 * It is never written to process.env. That would make a luca the user started
 * look like one that luca started.
 */
export function subprocessEnv(extra: Record<string, any> = {}, base: Record<string, any> = process.env): Record<string, any> {
  return { ...base, ...extra, [SUBPROCESS_ENV]: String(process.pid) }
}
