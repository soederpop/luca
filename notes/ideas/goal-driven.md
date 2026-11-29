# goalDriven: an assistant that works until a goal is verified

Status: design only, nothing built. Written 2026-11-29.

## The Idea

`goalDriven` is a feature an assistant gets through `assistant.use()`. It holds a
goal and keeps `ask()` from returning until one of three things is true: the goal
is verified, the assistant reports that it is blocked, or the budget runs out.

A `/goal` command in chat, a `luca goal <path>` command, and a scheduler are all
thin callers of the same two methods. None of them is part of this feature.

```ts
const goal = container.feature('goalDriven')
assistant.use(goal)
await goal.load('goals/linux-bundle')   // parses and validates, runs nothing
const result = await goal.pursue()      // { status, criteria, continuations }
```

## The Loop Seam

`runProviderTurnWithSteers` in `src/agi/features/conversation.ts` already runs a
follow-up turn when a steer arrives after the model stops calling tools. Goal
pursuit is the same move: the model stops, the goal is not met, a user message
goes in, the turn continues.

The design needs one small core change: a `beforeStop` interceptor point. It
fires when the model stops calling tools and no steers are pending. An
interceptor can let the stop happen or queue a continuation message.

Why an interceptor and not a wrapper that loops on `ask()`:

- Every entry point (chat TUI, chatService, `luca prompt`) becomes goal driven
  without knowing about the feature.
- The caller keeps one `ask()` promise.
- `abort()` and `steer()` keep working with no extra code.

A `goal.pursue()` wrapper alone needs no core change, but only callers that use
the wrapper get the behavior.

## One Goal, One Directory

Each goal has one directory with fixed file names. The three files are the whole
state of the goal, so a new session or a different assistant can resume from
them. No thread metadata is needed.

```
<goalDir>/
  goal.md     user-owned, never writable by the agent
  plan.md     agent-owned
  status.md   feature region + agent log
```

`load()` accepts three inputs. All of them end in this layout.

- A directory that holds a `goal.md`: used in place (for example
  `goals/linux-bundle/` in the project).
- A single file: copied into a new directory under `~/.luca/goals/`.
- Inline text (the `/goal get the suite green` case): the feature writes
  `goal.md` itself into a new directory there.

Default location: `~/.luca/goals/<cwdHash>/<slug>/`. The name is `goals`, not
`goal-cache`, because "cache" means losable in this codebase (`diskCache`) and
this state must survive a run. The cwd hash keeps two projects apart, the same
rule the memory database follows.

Build these paths with `paths.resolve(goalDir, name)`. `paths.join()` prepends
the cwd even when the first argument is absolute.

## goal.md

Frontmatter holds the budget. The body holds the objective and the criteria.

````md
---
maxContinuations: 20
---
# Goal
`luca bundle` produces a working linux-x64 binary.

## Criteria
- **tests-green**
  ```sh check
  bun test
  ```
- **queue-empty**
  ```ts check
  return (await container.store('jobs').read()).pending === 0
  ```
- **docs-clear**: the README explains the flag in plain English.
````

Three criterion kinds, told apart by the fence:

| Kind | Passes when |
|---|---|
| `sh check` | the command exits 0 |
| `ts check` | the block returns `true` or `{ pass: true, reason }`. It runs in the vm with `container` in scope |
| prose only | a judge fork with `history: 'none'` on a cheap model says so |

Rules for checks:

- The feature runs the checks. The model never reports pass or fail.
- Code checks run first. The judge runs only when all code checks pass, which
  saves tokens.
- Checks run in the project cwd, not in the goal directory. `bun test` must test
  the project.
- Checks run many times, so they must be safe to repeat.
- Each check has a timeout (default about 120s). A timeout is a fail with a
  reason.
- `load()` runs nothing. Only `pursue()` runs checks. Loading a `goal.md` and
  then pursuing it is consent to run its code. This differs from `luca prompt`,
  which is safe by default.

## plan.md

The agent's working file. The feature does not parse it.

- If the file is missing at the start, the first instruction to the agent is to
  write it.
- The feature tracks its mtime. If the user edits it during a run, the next
  continuation message tells the agent to read it again.

## status.md

Two writers, two regions.

- Feature region: frontmatter (`status`, continuation count, last evaluation
  time, goal hash, goal commit sha when available) and a criteria table with
  pass or fail and the reason. The agent has no tool that writes here.
- Agent region: a dated log, written only through the `checkpoint` tool. The
  feature controls the format.

Checkpoints happen at three moments: every stop seam, every evaluation, and
every exit (met, blocked, exhausted, stalled, cancelled). At a stop seam with no
fresh `checkpoint` call, the continuation message asks for one first.

## Tools

Five tools, all scoped to the goal directory. No tool takes a path. Each one maps
to a fixed file, so there is no traversal to defend against, and an assistant
with no general file tools can still be goal driven.

1. `readPlan()`
2. `writePlan({ content })`
3. `checkpoint({ summary, next })` appends to the agent log in `status.md`
4. `completeGoal({ evidence })` asks the feature to evaluate now
5. `blockGoal({ reason, needs })` ends the run when a human is needed

When `completeGoal` fails verification, the failing criteria and the output tail
come back as the tool result. The model keeps working in the same turn.

Possible later addition: `writeNote({ name, content })`, which accepts only a
bare `.md` name and writes under `<goalDir>/notes/`.

## Exits and Budgets

A bare stop is never an exit. The three exits:

- Verified complete: `completeGoal` was called and every criterion passed.
- Blocked: the model called `blockGoal`. Without this exit the loop pushes a
  stuck model forever.
- Budget: `maxContinuations` (default about 10), a wall-clock limit, and a stall
  detector (N continuations in a row with no tool calls and no progress).

Budgets are required. No default is unlimited.

Statuses: `active | met | blocked | exhausted | stalled | cancelled`.

Events: `goalSet`, `goalContinued`, `goalMet`, `goalBlocked`, `goalExhausted`.
The TUI and chatService can relay them.

A system prompt extension named `goal` holds the objective, the criteria ids,
and the status. Extensions survive fork, compaction, and thread resume. History
messages do not.

## Protecting goal.md

The agent could rewrite a criterion so that it passes. A `ts check` it writes
would also run with full container access, outside its tool permissions. Three
layers guard against this.

1. Criteria are parsed once at `load()` and held in memory. Checks run from that
   copy, never from disk. An agent with a shell tool can overwrite the file, but
   the running checks do not change. `pursue()` returns from memory, so a forged
   `status.md` cannot end a run either.
2. A content hash is taken at `load()` and compared at every checkpoint and at
   exit. On a mismatch the feature restores the file from memory and logs the
   event in `status.md`. A changed goal takes effect only through an explicit
   `goal.reload()`. On resume, a mismatch against the hash stored in `status.md`
   is reported and the caller decides.
3. Git provenance, when available. If `goal.md` is tracked and clean at
   `load()`, the feature records the commit sha in the `status.md` frontmatter.
   A result then says which exact text it was evaluated against.

Optional strict mode: `requireCommitted: true`. `load()` refuses a `goal.md`
that is untracked or dirty. At exit the feature runs
`git log <startSha>..HEAD -- goal.md` and reports any commit that touched the
file. Off by default. It suits project goals and unattended runs, and cannot
apply to inline goals.

Limits to state plainly:

- A hash proves the file is unchanged at each moment the feature checks. It does
  not prove the file was never written. A write followed by a restore between
  two checks leaves no trace. This is harmless, because checks never read the
  file from disk during a run.
- Git alone is the wrong tool for the comparison. `~/.luca/goals/` is not a
  repository, an untracked file has no reference, and an agent with a shell can
  move the index or HEAD.

## Gotchas Found in the Code

- Goal state must live on the assistant, not on the feature. Feature instances
  are cached by options, so two assistants can share one `goalDriven` instance.
  `assistant.mentalState.goal` is a fit. Its doc comment already lists "goals"
  as an intended use.
- Forks must not inherit an active goal. `fork()` clones the interceptor chains,
  so a research fork would get pushed toward the parent's goal. The `beforeStop`
  interceptor must check that it runs on the assistant that owns the goal.
- The fence helpers (`parseFenceMeta`, `transpileBlock`) live in
  `src/commands/lib/markdown-eval.ts`. A feature that imports from `commands/lib`
  points the wrong way, so that module would move to a shared lib. `sh` is not
  in its executable set, so the feature runs `sh` checks itself through `proc`.

## Open Questions

- Session providers (`claudeCode`, `openaiCodex`, `hermesAgent`) run their own
  tool loops. Not yet checked: whether they pass through the same stop seam.
- The checkpoint set is stop, evaluation, and exit. Not decided: whether
  time-based or step-based checkpoints are also wanted.
- Whether `goal.md` should be a contentbase model, so a bad document fails
  validation with a clear error at `load()`.
- The judge prompt and the shape of its verdict.
