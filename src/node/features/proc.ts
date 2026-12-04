import { Feature } from "../feature.js";
import { FeatureStateSchema, FeatureOptionsSchema } from '../../schemas/base.js'
import { execSync, spawn as nodeSpawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "fs";
import { dirname, resolve } from "path";
import * as asyncProc from "child-process-promise";
import { subprocessEnv } from '../subprocess-env.js'

interface SpawnOptions {
  /** Run in a separate process group, allowing callers to cancel the child and its descendants together */
  detached?: boolean;
  /** Standard I/O mode for the child process */
  stdio?: "ignore" | "inherit";
  /** Stdout mode for the child process */
  stdout?: "ignore" | "inherit";
  /** Stderr mode for the child process */
  stderr?: "ignore" | "inherit";
  /** Working directory for the child process */
  cwd?: string;
  /** Environment variables to pass to the child process */
  environment?: Record<string, any>;
  /** Callback invoked when stderr data is received */
  onError?: (data: string) => void;
  /** Callback invoked when stdout data is received */
  onOutput?: (data: string) => void;
  /** Callback invoked when the process exits */
  onExit?: (code: number) => void;
  /** Callback invoked when the process starts */
  onStart?: (childProcess: ReturnType<typeof nodeSpawn>) => void;
}

interface RawSpawnOptions {
  /** Working directory for the child process */
  cwd?: string;
  /** Environment variables to pass to the child process */
  environment?: Record<string, any>;
  /** Optional stdin payload written immediately after spawn */
  stdin?: string | Buffer;
  /** Stdout mode for the child process */
  stdout?: "pipe" | "inherit" | "ignore";
  /** Stderr mode for the child process */
  stderr?: "pipe" | "inherit" | "ignore";
  /** Run the child in its own process group so it can outlive the parent (defaults stdio to 'ignore') */
  detached?: boolean;
}

/**
 * The ChildProcess feature provides utilities for executing external processes and commands.
 * 
 * This feature wraps Node.js child process functionality to provide convenient methods
 * for executing shell commands, spawning processes, and capturing their output.
 * It supports both synchronous and asynchronous execution with various options.
 * 
 * @example
 * ```typescript
 * const proc = container.feature('proc')
 * 
 * // Execute a simple command synchronously
 * const result = proc.execSync('echo "Hello World"')
 * console.log(result) // 'Hello World'
 * 
 * // The default way to run a command: await completion, get the result.
 * // Failures are returned (check exitCode), not thrown.
 * const { stdout, stderr, exitCode } = await proc.spawnAndCapture('npm', ['--version'])
 * console.log(`npm version: ${stdout}`)
 *
 * // Optionally watch output live as it streams (still fully captured)
 * await proc.spawnAndCapture('npm', ['install'], {
 *   onOutput: (data) => console.log('OUT:', data),
 *   onError: (data) => console.log('ERR:', data)
 * })
 * ```
 * 
 * @extends Feature
 */
export class ChildProcess extends Feature {
  static override shortcut = "features.proc" as const
  static override stability = 'core' as const
  static override category = 'process' as const
  static override stateSchema = FeatureStateSchema
  static override optionsSchema = FeatureOptionsSchema
  // @ts-ignore TODO: fix this
  static { Feature.register(this, 'proc') }

  /**
   * The environment luca gives a child process: process.env, your extra
   * variables, and `LUCA_SUBPROCESS`, which holds this process's pid.
   *
   * Every method of proc already uses it. Call it only when you start a process
   * some other way, so a program can still tell that luca started it.
   *
   * @param {Record<string, any>} [extra] - Variables to add
   * @returns {Record<string, any>} The environment to pass to the child
   *
   * @example
   * ```typescript
   * const env = proc.subprocessEnv({ FORCE_COLOR: '0' })
   * console.log(env.LUCA_SUBPROCESS === String(process.pid)) // true
   * ```
   */
  subprocessEnv(extra: Record<string, any> = {}): Record<string, any> {
    return subprocessEnv(extra)
  }

  /**
   * Executes a command string and captures its output asynchronously.
   *
   * This method takes a complete command string, splits it into command and arguments,
   * and executes it using the spawnAndCapture method. It's a convenient wrapper
   * for simple command execution.
   *
   * **WARNING: the command string is split naively on spaces** — there is no shell
   * quoting or escaping. Quoted arguments containing spaces (paths like
   * `"/My Documents/file.txt"`, format strings like `--format="%h %s"`) get mangled
   * into multiple arguments, quotes included. If any argument contains spaces or
   * quotes, use `spawnAndCapture(command, argsArray)` instead and pass each argument
   * as its own array element.
   *
   * @param {string} cmd - The complete command string to execute (e.g., "git status --porcelain")
   * @param {any} [options] - Options to pass to the underlying spawn process
   * @returns {Promise<object>} Promise resolving to execution result with stdout, stderr, exitCode, pid, and error
   * 
   * @example
   * ```typescript
   * // Execute a git command — failures are captured, not thrown
   * const result = await proc.execAndCapture('git status --porcelain')
   * // result => { stdout: ' M README.md\n', stderr: '', exitCode: 0, pid: 95240, error: null }
   * if (result.exitCode === 0) {
   *   console.log('Git status:', result.stdout)
   * } else {
   *   console.error('Git error:', result.stderr)
   * }
   *
   * // Execute with options
   * const listing = await proc.execAndCapture('ls -1', { cwd: 'src' })
   *
   * // WRONG: quoted args with spaces get split apart
   * // await proc.execAndCapture('git log --format="%h %ad %s" --date=short')
   * // RIGHT: use spawnAndCapture with an args array
   * const log = await proc.spawnAndCapture('git', ['log', '--format=%h %ad %s', '--date=short'])
   * ```
   */
  async execAndCapture(
    cmd: string,
    options?: any
  ): Promise<{
    stderr: string;
    stdout: string;
    error: null | any;
    exitCode: number;
    pid: number | null;
  }> {
    const [command, ...args] = cmd.split(" ");
    return this.spawnAndCapture(command!, args, options);
  }

  /**
   * Run a command to completion and get `{ stdout, stderr, exitCode, error }`.
   *
   * This is the default way to run a command. Failures are returned, not thrown —
   * check `exitCode` (and `error`) on the result. Arguments are passed as an array,
   * so nothing is split or shell-escaped. Pass `onOutput`/`onError` callbacks to
   * also watch output live as it streams; the full output is still captured in the
   * returned strings either way.
   *
   * Use `spawn()` instead only when you need the raw ChildProcess handle
   * (streaming without waiting for exit, kill(), detached daemons).
   *
   * @param {string} command - The command to execute (e.g., 'node', 'npm', 'git')
   * @param {string[]} args - Array of arguments to pass to the command
   * @param {SpawnOptions} [options] - Options for process execution and monitoring
   * @param {string} [options.cwd] - Working directory for the process
   * @param {Function} [options.onOutput] - Callback for stdout data as it streams
   * @param {Function} [options.onError] - Callback for stderr data as it streams
   * @param {Function} [options.onExit] - Callback for process exit
   * @returns {Promise<object>} Promise resolving to complete execution result
   *
   * @example
   * ```typescript
   * // Run a command, get the result — failures come back, they don't throw
   * const result = await proc.spawnAndCapture('node', ['--version'])
   * // result => { stdout: 'v22.11.0\n', stderr: '', exitCode: 0, pid: 95240, error: null }
   * // A failed command: exitCode is not 0, stderr has the message, error is a ChildProcessError.
   * // A program that is not installed: error is set, pid is null, and exitCode is 0. Check `error` too.
   * if (result.exitCode === 0) {
   *   console.log(`Node version: ${result.stdout}`)
   * } else {
   *   console.error('failed:', result.stderr)
   * }
   *
   * // Watch output live while still capturing it all
   * const monitored = await proc.spawnAndCapture('bun', ['--version'], {
   *   onOutput: (data) => console.log('OUT:', data.trim()),
   *   onError: (data) => console.error('ERR:', data.trim()),
   *   onExit: (code) => console.log(`Process exited with code ${code}`)
   * })
   *
   * // Custom working directory
   * const listing = await proc.spawnAndCapture('ls', ['-1'], { cwd: 'src' })
   * ```
   */
  async spawnAndCapture(
    command: string,
    args: string[],
    options?: SpawnOptions
  ): Promise<{
    stderr: string;
    stdout: string;
    error: null | any;
    exitCode: number;
    pid: number | null;
  }> {
    let stderr = "";
    let stdout = "";
    let pid: number | null = null;
    let exitCode: number = 0;
    let error: any = null;

    const {
      cwd = this.container.cwd,
      onError = (data: string) => {},
      onOutput = (data: string) => {},
      onExit = (code: number) => {} 
    } = options || {};

    const proc = asyncProc.spawn(command, args, {
      ...options,
      cwd,
      env: subprocessEnv(options?.environment),
    });

    const childProcess = proc.childProcess!;

    if (typeof options?.onStart === 'function') {
	    options.onStart(childProcess as any)
    }

    // With stdio 'inherit' or 'ignore' the streams are null: output goes straight
    // to the terminal (or nowhere), so there is nothing to capture.
    childProcess.stdout?.on("data", (buf: Buffer) => {
      stdout = stdout + buf.toString();
      onOutput(buf.toString());
    });

    childProcess.stderr?.on("data", (buf: Buffer) => {
      stderr = stderr + buf.toString();
      onError(buf.toString());
    });

    if (typeof childProcess.pid === "number") {
      pid = childProcess.pid;
    }

    await proc.catch((err: any) => {
      error = err;
    });

    // Read the exit code only after the process has settled — before the await
    // it is still null and the result would always report 0. On failure the
    // ChildProcessError also carries it as error.code.
    if (typeof childProcess.exitCode === "number") {
      exitCode = childProcess.exitCode;
    } else if (typeof error?.code === "number") {
      exitCode = error.code;
    } else if (error) {
      // The program never ran (not found, not allowed) or a signal ended it,
      // so no exit code exists. Leaving 0 here reads as success to every
      // caller that checks only exitCode. Use the shell's numbers.
      exitCode = error.code === "ENOENT" ? 127 : error.code === "EACCES" ? 126 : 1;
    }

    onExit(exitCode)

    return {
      stderr,
      stdout,
      exitCode,
      pid,
      error,
    };
  }

  /**
   * Spawn a raw child process and return the handle immediately.
   *
   * Useful when callers need streaming access to stdout/stderr and
   * direct lifecycle control (for example, cancellation via kill()).
   *
   * Pass `detached: true` to run the child in its own process group so it can
   * outlive the parent. When detached, stdio defaults to 'ignore' (piped stdio
   * would tie the child to the parent and keep the parent's event loop alive) —
   * call `.unref()` on the returned handle to let the parent exit.
   *
   * @param {string} command - The executable to run
   * @param {string[]} args - Arguments to pass to the command
   * @param {RawSpawnOptions} [options] - Spawn options
   * @param {boolean} [options.detached] - Run the child in its own process group so it survives parent exit
   * @param {string} [options.stdout] - 'pipe' | 'inherit' | 'ignore' (defaults to 'ignore' when detached)
   * @param {string} [options.stderr] - 'pipe' | 'inherit' | 'ignore' (defaults to 'ignore' when detached)
   * @returns {import('child_process').ChildProcess} The raw child process handle
   *
   * @example
   * ```typescript
   * // Streaming access with lifecycle control
   * const child = proc.spawn('bun', ['run', 'dev'])
   * child.stdout?.on('data', (buf) => console.log(buf.toString()))
   *
   * // Background worker that outlives the CLI process
   * const worker = proc.spawn('bun', ['worker.ts'], {
   *   detached: true,   // own process group — not reaped when the CLI exits
   *   stdout: 'ignore', // no pipes back to the parent
   *   stderr: 'ignore',
   * })
   * worker.unref()      // let the parent event loop exit
   * console.log('worker pid:', worker.pid)
   * ```
   */
  spawn(command: string, args: string[] = [], options: RawSpawnOptions = {}): import('child_process').ChildProcess {
    const cwd = options.cwd ?? this.container.cwd
    const detached = options.detached ?? false
    // Piped stdio keeps the parent alive and dies with it — detached children
    // default to 'ignore' so they can genuinely outlive the parent process.
    const stdout = options.stdout ?? (detached ? 'ignore' : 'pipe')
    const stderr = options.stderr ?? (detached ? 'ignore' : 'pipe')
    const stdin = options.stdin != null ? 'pipe' : (detached ? 'ignore' : 'pipe')
    const child = nodeSpawn(command, args, {
      cwd,
      env: subprocessEnv(options.environment),
      stdio: [stdin, stdout, stderr],
      detached,
    })

    if (options.stdin != null && child.stdin) {
      child.stdin.write(options.stdin)
      child.stdin.end()
    }

    return child
  }



  /**
   * Execute a command synchronously and return its output.
   *
   * Runs a shell command and waits for it to complete before returning.
   * Useful for simple commands where you need the result immediately.
   *
   * @param {string} command - The command to execute through the shell
   * @param {any} [options] - Options forwarded to node's execSync (cwd, encoding, maxBuffer, ...)
   * @returns {string} The trimmed stdout from the command
   * @throws If the command exits with a non-zero code (stderr is on the thrown error)
   *
   * @example
   * ```typescript
   * const greeting = proc.execSync('echo "Hello World"') // => 'Hello World' (a string, trimmed)
   * const version = proc.execSync('node --version')
   *
   * // Run in a different directory without changing the container's cwd
   * const listing = proc.execSync('ls -1', { cwd: 'src' })
   *
   * // NOTE: execSync throws on a non-zero exit code — commands that can fail
   * // (e.g. git outside a repository) belong in a try/catch, or better, use
   * // tryExec() which runs through a real shell and never throws (the exit
   * // code and stderr come back as data).
   * ```
   */
  execSync(command: string, options?: any): string {
    return execSync(command, {
      cwd: this.container.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...options,
      env: subprocessEnv({}, options?.env ?? process.env),
    })
      .toString()
      .trim();
  }

  /**
   * REMOVED — renamed to `execSync`. Calling this always throws with migration
   * guidance. The old name read as async, so agents kept writing
   * `await proc.exec(...)` and misreading its blocking, string-returning
   * behavior. Use `execSync` (same semantics, honest name) or `tryExec` for the
   * async, non-throwing variant.
   *
   * @deprecated Use `execSync` instead.
   * @param {string} command - Ignored; the call always throws
   * @param {any} [options] - Ignored; the call always throws
   * @returns {never} Never returns
   * @throws Always — with a message pointing at `execSync` and `tryExec`
   *
   * @example
   * ```typescript
   * // proc.exec('ls')            — throws: renamed
   * const listing = proc.execSync('ls')          // sync, trimmed stdout
   * const safe = await proc.tryExec('ls /maybe') // async, never throws
   * ```
   */
  exec(command: string, options?: any): never {
    throw new Error(
      "proc.exec was renamed to proc.execSync (it is synchronous: blocks, returns trimmed stdout as a string, throws on non-zero exit). " +
      "Use proc.execSync(cmd) for the same behavior, or await proc.tryExec(cmd) for the async, non-throwing variant."
    )
  }

  /**
   * Execute a command string through a real shell, asynchronously, and NEVER throw.
   *
   * This is the safe default for running commands that can fail: shell quoting
   * works (unlike `execAndCapture`, which splits naively on spaces), the call is
   * async (unlike `execSync`, which blocks), and a non-zero exit code is
   * returned as data instead of thrown. Inspect `exitCode` yourself.
   *
   * @param {string} cmd - The complete command string, interpreted by /bin/sh (cmd.exe on Windows) — quotes, pipes, and redirects all work
   * @param {SpawnOptions} [options] - Options forwarded to spawnAndCapture (cwd, onOutput, onError, ...)
   * @returns {Promise<{ stdout: string, stderr: string, exitCode: number }>} The captured output and exit code — never rejects for a failing command
   *
   * @example
   * ```typescript
   * // Quoted arguments survive intact
   * const ok = await proc.tryExec('echo "two words"')
   * // ok => { stdout: 'two words\n', stderr: '', exitCode: 0 }
   * console.log(ok.stdout.trim()) // 'two words'
   *
   * // Failure is data, not an exception
   * const bad = await proc.tryExec('git -C /nowhere status')
   * if (bad.exitCode !== 0) {
   *   console.error('git failed:', bad.stderr.trim())
   * }
   * ```
   */
  async tryExec(cmd: string, options?: SpawnOptions): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const isWindows = process.platform === 'win32'
    const shell = isWindows ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh'
    const shellArgs = isWindows ? ['/d', '/s', '/c', cmd] : ['-c', cmd]
    const result = await this.spawnAndCapture(shell, shellArgs, options)
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
  }

  /**
   * Execute a command through a real shell and parse its stdout as JSON.
   *
   * The obvious shape for JSON-speaking CLIs (`gh`, `docker inspect`, `curl`).
   * Throws on a non-zero exit code with stderr in the error message, and throws
   * on unparseable stdout with a snippet of the offending output — so a failure
   * is always loud and diagnosable. For a non-throwing variant, use `tryExec`
   * and parse yourself.
   *
   * @param {string} cmd - The complete command string, interpreted by a real shell (quoting works)
   * @param {SpawnOptions} [options] - Options forwarded to spawnAndCapture (cwd, ...)
   * @returns {Promise<T>} The parsed JSON value from the command's stdout
   * @throws {Error} When the command exits non-zero (message includes exit code and stderr) or stdout is not valid JSON (message includes a snippet)
   *
   * @example
   * ```typescript
   * // Parse structured CLI output directly
   * const pkg = await proc.execJson<{ name: string }>('cat package.json')
   * console.log(pkg.name)
   *
   * // const pr = await proc.execJson('gh pr view --json title,url')
   * ```
   */
  async execJson<T = any>(cmd: string, options?: SpawnOptions): Promise<T> {
    const { stdout, stderr, exitCode } = await this.tryExec(cmd, options)

    if (exitCode !== 0) {
      throw new Error(`execJson: command failed with exit code ${exitCode}: ${cmd}\n${stderr.trim()}`)
    }

    try {
      return JSON.parse(stdout) as T
    } catch {
      const snippet = stdout.trim().slice(0, 200)
      throw new Error(`execJson: stdout is not valid JSON for command: ${cmd}\nOutput starts with: ${snippet || '(empty)'}`)
    }
  }

  /**
   * Establishes a PID-file lock to prevent duplicate process instances.
   *
   * Writes the current process PID to the given file path. If the file already exists
   * and the PID inside it refers to a running process, the current process exits immediately.
   * Stale PID files (where the process is no longer running) are automatically cleaned up.
   *
   * Cleanup handlers are registered on SIGTERM, SIGINT, and process exit to remove the
   * PID file when the process shuts down.
   *
   * @param {string} pidPath - Path to the PID file, resolved relative to container.cwd
   * @returns {{ release: () => void }} Object with a release function to manually remove the lock
   *
   * @example
   * ```typescript
   * // In a command handler — exits if already running
   * const lock = proc.establishLock('tmp/luca-main.pid')
   *
   * // Later, if you need to release manually
   * lock.release()
   * ```
   */
  establishLock(pidPath: string): { release: () => void } {
    const fullPath = resolve(this.container.cwd, pidPath)

    mkdirSync(dirname(fullPath), { recursive: true })

    if (existsSync(fullPath)) {
      const existingPid = parseInt(readFileSync(fullPath, 'utf8').trim(), 10)

      if (!isNaN(existingPid)) {
        try {
          // signal 0 doesn't kill — just checks if process exists
          process.kill(existingPid, 0)
          // Process is alive — bail out
          console.error(`[lock] Process already running (PID ${existingPid}, lock: ${pidPath}). Exiting.`)
          process.exit(1)
        } catch {
          // Process is gone — stale PID file, clean it up
          unlinkSync(fullPath)
        }
      } else {
        // Corrupt PID file — remove it
        unlinkSync(fullPath)
      }
    }

    // Write our PID
    writeFileSync(fullPath, String(process.pid), 'utf8')

    let released = false

    const release = () => {
      if (released) return
      released = true
      try {
        // Only remove if it's still our PID (guard against race)
        if (existsSync(fullPath)) {
          const contents = readFileSync(fullPath, 'utf8').trim()
          if (contents === String(process.pid)) {
            unlinkSync(fullPath)
          }
        }
      } catch {
        // Best effort — process is dying anyway
      }
    }

    process.on('SIGTERM', release)
    process.on('SIGINT', release)
    process.on('exit', release)

    return { release }
  }

  /**
   * Kills a process by its PID.
   *
   * @param {number} pid - The process ID to kill
   * @param {NodeJS.Signals | number} [signal='SIGTERM'] - The signal to send (e.g. 'SIGTERM', 'SIGKILL', 9)
   * @returns {boolean} True if the signal was sent successfully, false if the process was not found (ESRCH). Other errors (e.g. EPERM for processes you lack permission to signal) are thrown.
   *
   * @example
   * ```typescript
   * // Gracefully terminate a process
   * proc.kill(12345)
   *
   * // Force kill a process
   * proc.kill(12345, 'SIGKILL')
   *
   * // Liveness check (supervisor pattern): signal 0 sends nothing but
   * // returns false if the PID is dead/recycled — it does not throw.
   * // Perfect for checking a PID persisted via diskCache from an earlier run.
   * const cache = container.feature('diskCache')
   * if (await cache.has('worker')) {
   *   const { pid } = await cache.get('worker')
   *   const alive = proc.kill(pid, 0)   // true = still running, false = gone
   * }
   * ```
   */
  kill(pid: number, signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    try {
      process.kill(pid, signal)
      return true
    } catch (err: any) {
      if (err.code === 'ESRCH') return false
      throw err
    }
  }

  /**
   * Finds PIDs of processes listening on a given port.
   *
   * Uses `lsof` on macOS/Linux to discover which processes have a socket bound to the specified port.
   *
   * @param {number} port - The port number to search for
   * @returns {number[]} Array of PIDs listening on that port (empty if none found)
   *
   * @example
   * ```typescript
   * const pids = proc.findPidsByPort(3000)
   * console.log(`Processes on port 3000: ${pids}`)
   *
   * // Kill everything on port 3000
   * for (const pid of proc.findPidsByPort(3000)) {
   *   proc.kill(pid)
   * }
   * ```
   */
  findPidsByPort(port: number): number[] {
    try {
      const isWindows = process.platform === 'win32'
      const cmd = isWindows
        ? `netstat -ano | findstr :${port} | findstr LISTENING`
        : `lsof -ti :${port}`
      const output = execSync(cmd, { stdio: ['pipe', 'pipe', 'pipe'], env: subprocessEnv() })
        .toString()
        .trim()

      if (!output) return []

      if (isWindows) {
        // netstat lines end with the PID: "  TCP  0.0.0.0:3000  0.0.0.0:0  LISTENING  1234"
        return [...new Set(
          output.split(/\r?\n/).map((line) => {
            const parts = line.trim().split(/\s+/)
            return parseInt(parts[parts.length - 1]!, 10)
          }).filter((pid) => !isNaN(pid))
        )]
      }

      return [...new Set(
        output.split(/\r?\n/).map((line) => parseInt(line.trim(), 10)).filter((pid) => !isNaN(pid))
      )]
    } catch {
      return []
    }
  }

  /**
   * Checks whether any process matching a given name is currently running.
   *
   * Uses `pgrep -x` for an exact match against process names.
   *
   * @param {string} name - The process name to look for (e.g. 'afplay', 'node', 'nginx')
   * @returns {boolean} True if at least one matching process is running
   *
   * @example
   * ```typescript
   * if (proc.isProcessRunning('afplay')) {
   *   console.log('Audio is currently playing')
   * }
   * ```
   */
  isProcessRunning(name: string): boolean {
    try {
      const isWindows = process.platform === 'win32'
      const cmd = isWindows
        ? `tasklist /FI "IMAGENAME eq ${name}" /NH`
        : `pgrep -x ${name}`
      const output = execSync(cmd, { stdio: ['pipe', 'pipe', 'pipe'], env: subprocessEnv() })
        .toString()
        .trim()

      if (isWindows) {
        // tasklist returns "INFO: No tasks are running..." when not found
        return !output.toLowerCase().includes('no tasks') && output.length > 0
      }

      return output.length > 0
    } catch {
      return false
    }
  }

  /**
   * Registers a handler for a process signal (e.g. SIGINT, SIGTERM, SIGUSR1).
   *
   * Returns a cleanup function that removes the listener when called. A handler for SIGINT or
   * SIGTERM replaces the default exit, so call `process.exit()` in it yourself.
   *
   * @param {NodeJS.Signals} signal - The signal name to listen for (e.g. 'SIGINT', 'SIGTERM', 'SIGUSR2')
   * @param {() => void} handler - The function to call when the signal is received
   * @returns {() => void} A function that removes the listener when called
   *
   * @example
   * ```typescript
   * // Graceful shutdown
   * proc.onSignal('SIGTERM', () => {
   *   console.log('Shutting down gracefully...')
   *   process.exit(0)
   * })
   *
   * // Remove the listener later
   * const off = proc.onSignal('SIGUSR2', () => {
   *   console.log('Received SIGUSR2')
   * })
   * off()
   * ```
   */
  onSignal(signal: NodeJS.Signals, handler: () => void): () => void {
    process.on(signal, handler)
    return () => process.removeListener(signal, handler)
  }
}

export default ChildProcess
