# devcrew

One brief in, one verified change out. Codex, Claude Max and Claude Pro work the brief as a graph of units: each unit loops until a program says it is green, a gate decides what merges by how hard a mistake would be to undo, failures go back to the one unit that caused them, and fixes become rules for the next run. You approve one thing: shipping.

## Usage

```powershell
dc new "Build a CLI that converts CSV to JSON and errors on bad rows"   # current folder
dc new -Folder my-app                                                  # new folder, asks for the idea
dc new -BudgetUsd 3 -BudgetCodexTokens 500000 "..."                    # cap the run's spend
dc runs                                                                # recent runs
dc resume <run> [-Force] [-BudgetUsd n] [-BudgetCodexTokens n]          # continue a run, or reopen skipped work
dc trace <run>                                                         # nodes, attempts, gate decisions, cost
dc ship <run>                                                          # squash the run onto your branch
dc drop <run>                                                          # discard its branches and worktrees
dc consulting | dc hackathon                                           # three manual windows with roles
```

`dc`, `dcrew` and `devc` are aliases for `devcrew`. The project must be a git repository root with no uncommitted changes, or an empty folder (devcrew runs `git init`).

## Architecture

```mermaid
flowchart LR
    U([You]) -->|brief| SPEC["Spec<br/><sub>Codex, read-only</sub>"]
    SPEC -->|spec| ACC["Acceptance<br/><sub>Pro, brief only</sub>"]
    ACC -.->|"gaps: ask once or assume"| U
    ACC -->|criteria| SPLIT["Splitter<br/><sub>Codex</sub>"]
    SPLIT -->|plan| VAL["Validator<br/><sub>code node</sub>"]
    VAL -.->|"errors, bad cut"| SPLIT
    VAL --> TESTS["Checks first<br/><sub>Codex writes tests</sub>"]
    TESTS --> PRE{"Precheck<br/><sub>red for the right reason?</sub>"}
    PRE -.->|"wrong reason, max 2"| TESTS
    subgraph UNITS["Unit graph, parallel where no edge"]
        W["Worker loop<br/><sub>Max in own worktree</sub>"] --> G{"Gate<br/><sub>lane by blast radius</sub>"}
        G -.->|"return envelope, max 3"| W
    end
    PRE --> W
    G -->|merge| INT["Integration<br/><sub>checks, then Codex review</sub>"]
    INT -.->|"findings to owning unit"| W
    INT -.->|"findings about checks"| TESTS
    G -.->|"3 failures: replan unit"| SPLIT
    INT --> FIN["Walkthrough + learning<br/><sub>Pro and Max</sub>"]
    FIN -->|rules| MEM[(".devcrew/constraints.md")]
    MEM -.->|"next run: spec and splitter only"| SPLIT
    FIN --> SHIP([You approve ship])
```

The five layers, and where each lives:

1. **Prompt.** Every node gets a role, the task, a definition of done and a strict JSON schema for its answer (`src/prompts.mjs`, `src/schemas.mjs`). The spec defines done as conditions a program can evaluate, never "looks good" or "the model is confident".
2. **Context.** One context per agent. A worker sees its unit, its owned files, the protected tests and the handoffs of the units it consumes, nothing else. Learned constraints go to the spec and the splitter, never to a worker. Pro sees the brief, verified summaries and the reviewer's per-criterion result (verified, failed or unverified, with the command it ran), never source or logs; it lists the criteria those results do not show. The first return resumes the worker's session; after two returns the worker starts a fresh session with a compact brief (unit, owned files, latest envelope).
3. **Harness.** `src/harness.mjs` spawns the real CLI binaries (no `.cmd` shims), sets Codex effort per node instead of using the global setting, uses `--strict-mcp-config` to skip MCP servers, retries once, enforces timeouts, parses structured output, meters Claude cost and Codex tokens (including subagents Codex spawns, read from its session files, and failed attempts), and appends every step to `trace.jsonl`. Workers get `--permission-mode acceptEdits` plus allow rules derived from their own check commands (`Bash(python:*)`, `PowerShell(python:*)`), never a global bypass; git, shells, delete commands and installers are never allowed, and deny rules block the install subcommands of allowed tools under any spelling of the tool (`python -m pip`, `.venv\Scripts\python -m pip`, `npm install`, `npx --yes` and similar). That guards the common paths; it is not a sandbox, since an allowed interpreter can still spawn a process, so the worker prompt also forbids installs. Interpreter and tool caches (`__pycache__`, `*.pyc`, `node_modules` and similar) go in the repository's local `.git/info/exclude`, so no harness commit picks them up.
4. **Loop.** Inside each unit: Max produces, code commits, code runs the unit's checks and a scope check, the gate decides. A red result goes back as an envelope (`UNIT`, `VERDICT`, `REASON`, `EVIDENCE`, `SCOPE`). The same failure twice, or three failed corrections, means the plan is the suspect, so the splitter replans that one unit (once).
5. **Graph.** The splitter cuts work by blast radius. The validator rejects edges that name nothing they consume, cycles, parallel units with overlapping files, units without checks or a lens, units that own tests, automatic work waiting on the hard lane, plans where every unit owns whole folders or three or more units share one top-level folder, and parallel units with the same lens. The scheduler runs every unit whose inputs have merged, up to `maxParallel` at a time.

```mermaid
sequenceDiagram
    participant Y as You
    participant C as Codex
    participant P as Pro
    participant H as Harness (code)
    participant M as Max
    Y->>H: dc new "brief"
    H->>C: spec
    H->>P: acceptance criteria and gaps
    H-->>Y: gaps? (interactive only, once)
    H->>C: split into units
    H->>H: validate plan and cut (send back on errors)
    par checks first
        H->>C: write failing tests
    and
        H->>P: QA scenarios
    end
    H->>H: run checks, classify each red
    H->>C: fix checks that fail for the wrong reason
    loop each ready unit, in parallel, while under budget
        H->>M: build unit in its worktree
        H->>H: commit, run checks, scope, diff size, failure signature
        alt red or out of scope
            H->>M: envelope (fresh session after two returns)
        else wide lane and green
            H->>H: trajectory and rollback history
            H->>C: review diff (evidence read last)
        end
        H->>H: merge unit
    end
    H->>H: run every check on the merged build
    H->>C: test and review merged build
    C-->>H: findings per unit
    H->>C: findings about the checks go to the test writer
    H->>M: return only the owning units
    par final touches
        H->>P: walkthrough and coverage
    and
        H->>M: derive constraints
    end
    H->>Y: report, ship?
    Note over Y,H: One approval squashes the run onto your branch as one commit
```

Rules the harness always applies:

1. Tests are written and committed before any worker starts. Every check must fail before work begins, and fail because the feature is missing. A check that fails because its command is missing, its framework is not installed, it collects no tests, or the test file has a syntax error goes back to the test writer, twice at most. A missing package is asked about once in an interactive run (install it and press Enter to recheck); otherwise the test writer avoids it and the report lists that as an assumption.
2. Workers cannot change tests; a diff that touches them fails the scope check. A file the test writer wrote leaves every unit's owned files, so no brief lists a file as both changeable and protected.
3. A check is green only when its command exits 0. The cut validator rejects a unit check that is not one plain command (no `;`, `|`, `&&`, `# devcrew

One brief in, one verified change out. Codex, Claude Max and Claude Pro work the brief as a graph of units: each unit loops until a program says it is green, a gate decides what merges by how hard a mistake would be to undo, failures go back to the one unit that caused them, and fixes become rules for the next run. You approve one thing: shipping.

## Usage

```powershell
dc new "Build a CLI that converts CSV to JSON and errors on bad rows"   # current folder
dc new -Folder my-app                                                  # new folder, asks for the idea
dc new -BudgetUsd 3 -BudgetCodexTokens 500000 "..."                    # cap the run's spend
dc runs                                                                # recent runs
dc resume <run> [-Force] [-BudgetUsd n] [-BudgetCodexTokens n]          # continue a run, or reopen skipped work
dc trace <run>                                                         # nodes, attempts, gate decisions, cost
dc ship <run>                                                          # squash the run onto your branch
dc drop <run>                                                          # discard its branches and worktrees
dc consulting | dc hackathon                                           # three manual windows with roles
```

`dc`, `dcrew` and `devc` are aliases for `devcrew`. The project must be a git repository root with no uncommitted changes, or an empty folder (devcrew runs `git init`).

## Architecture

```mermaid
flowchart LR
    U([You]) -->|brief| SPEC["Spec<br/><sub>Codex, read-only</sub>"]
    SPEC -->|spec| ACC["Acceptance<br/><sub>Pro, brief only</sub>"]
    ACC -.->|"gaps: ask once or assume"| U
    ACC -->|criteria| SPLIT["Splitter<br/><sub>Codex</sub>"]
    SPLIT -->|plan| VAL["Validator<br/><sub>code node</sub>"]
    VAL -.->|"errors, bad cut"| SPLIT
    VAL --> TESTS["Checks first<br/><sub>Codex writes tests</sub>"]
    TESTS --> PRE{"Precheck<br/><sub>red for the right reason?</sub>"}
    PRE -.->|"wrong reason, max 2"| TESTS
    subgraph UNITS["Unit graph, parallel where no edge"]
        W["Worker loop<br/><sub>Max in own worktree</sub>"] --> G{"Gate<br/><sub>lane by blast radius</sub>"}
        G -.->|"return envelope, max 3"| W
    end
    PRE --> W
    G -->|merge| INT["Integration<br/><sub>checks, then Codex review</sub>"]
    INT -.->|"findings to owning unit"| W
    INT -.->|"findings about checks"| TESTS
    G -.->|"3 failures: replan unit"| SPLIT
    INT --> FIN["Walkthrough + learning<br/><sub>Pro and Max</sub>"]
    FIN -->|rules| MEM[(".devcrew/constraints.md")]
    MEM -.->|"next run: spec and splitter only"| SPLIT
    FIN --> SHIP([You approve ship])
```

The five layers, and where each lives:

1. **Prompt.** Every node gets a role, the task, a definition of done and a strict JSON schema for its answer (`src/prompts.mjs`, `src/schemas.mjs`). The spec defines done as conditions a program can evaluate, never "looks good" or "the model is confident".
2. **Context.** One context per agent. A worker sees its unit, its owned files, the protected tests and the handoffs of the units it consumes, nothing else. Learned constraints go to the spec and the splitter, never to a worker. Pro sees the brief, verified summaries and the reviewer's per-criterion result (verified, failed or unverified, with the command it ran), never source or logs; it lists the criteria those results do not show. The first return resumes the worker's session; after two returns the worker starts a fresh session with a compact brief (unit, owned files, latest envelope).
3. **Harness.** `src/harness.mjs` spawns the real CLI binaries (no `.cmd` shims), sets Codex effort per node instead of using the global setting, uses `--strict-mcp-config` to skip MCP servers, retries once, enforces timeouts, parses structured output, meters Claude cost and Codex tokens (including subagents Codex spawns, read from its session files, and failed attempts), and appends every step to `trace.jsonl`. Workers get `--permission-mode acceptEdits` plus allow rules derived from their own check commands (`Bash(python:*)`, `PowerShell(python:*)`), never a global bypass; git, shells, delete commands and installers are never allowed, and deny rules block the install subcommands of allowed tools under any spelling of the tool (`python -m pip`, `.venv\Scripts\python -m pip`, `npm install`, `npx --yes` and similar). That guards the common paths; it is not a sandbox, since an allowed interpreter can still spawn a process, so the worker prompt also forbids installs. Interpreter and tool caches (`__pycache__`, `*.pyc`, `node_modules` and similar) go in the repository's local `.git/info/exclude`, so no harness commit picks them up.
4. **Loop.** Inside each unit: Max produces, code commits, code runs the unit's checks and a scope check, the gate decides. A red result goes back as an envelope (`UNIT`, `VERDICT`, `REASON`, `EVIDENCE`, `SCOPE`). The same failure twice, or three failed corrections, means the plan is the suspect, so the splitter replans that one unit (once).
5. **Graph.** The splitter cuts work by blast radius. The validator rejects edges that name nothing they consume, cycles, parallel units with overlapping files, units without checks or a lens, units that own tests, automatic work waiting on the hard lane, plans where every unit owns whole folders or three or more units share one top-level folder, and parallel units with the same lens. The scheduler runs every unit whose inputs have merged, up to `maxParallel` at a time.

```mermaid
sequenceDiagram
    participant Y as You
    participant C as Codex
    participant P as Pro
    participant H as Harness (code)
    participant M as Max
    Y->>H: dc new "brief"
    H->>C: spec
    H->>P: acceptance criteria and gaps
    H-->>Y: gaps? (interactive only, once)
    H->>C: split into units
    H->>H: validate plan and cut (send back on errors)
    par checks first
        H->>C: write failing tests
    and
        H->>P: QA scenarios
    end
    H->>H: run checks, classify each red
    H->>C: fix checks that fail for the wrong reason
    loop each ready unit, in parallel, while under budget
        H->>M: build unit in its worktree
        H->>H: commit, run checks, scope, diff size, failure signature
        alt red or out of scope
            H->>M: envelope (fresh session after two returns)
        else wide lane and green
            H->>H: trajectory and rollback history
            H->>C: review diff (evidence read last)
        end
        H->>H: merge unit
    end
    H->>H: run every check on the merged build
    H->>C: test and review merged build
    C-->>H: findings per unit
    H->>C: findings about the checks go to the test writer
    H->>M: return only the owning units
    par final touches
        H->>P: walkthrough and coverage
    and
        H->>M: derive constraints
    end
    H->>Y: report, ship?
    Note over Y,H: One approval squashes the run onto your branch as one commit
```

Rules the harness always applies:

1. Tests are written and committed before any worker starts. Every check must fail before work begins, and fail because the feature is missing. A check that fails because its command is missing, its framework is not installed, it collects no tests, or the test file has a syntax error goes back to the test writer, twice at most. A missing package is asked about once in an interactive run (install it and press Enter to recheck); otherwise the test writer avoids it and the report lists that as an assumption.
2. Workers cannot change tests; a diff that touches them fails the scope check. A file the test writer wrote leaves every unit's owned files, so no brief lists a file as both changeable and protected.
, `@(` or braces), since the Claude CLI refuses such commands from a headless worker. In PowerShell a check that reads `$LASTEXITCODE` or has an `exit` statement decides its own result, as under `sh -c`; any other check fails on its last native command's nonzero exit code. A deterministic red check outranks a model's pass, and Codex's integration pass counts only if Codex actually ran a command that succeeded.
4. Gate evidence is read in order: checks, scope, trajectory, rollback history, then the model's review.
5. Lanes: `contained` merges on green checks and clean scope, unless similar units in this project were rolled back more than 25 percent of the time, in which case it needs a review. `wide` also needs a clean trajectory (fewer than 3 attempts, at most one scope violation, no repeated identical failure, diff within `maxDiffLines`), a rollback rate at or below 25 percent and a passing review, otherwise it is held. `hard` (migrations, data deletion, production writes, money, credentials) never runs. No other unit, integration fix, correction or replan may touch a hard-lane unit's files: the scope check fences them, and an integration finding that needs them is reported as waiting on you instead of being sent to a unit.
6. A failure returns its unit only, never the batch, with a scope line that fences the fix. An integration finding that names only test files goes back to the test writer, since no worker may change tests; the next round reruns every check. A merged unit whose integration correction fails stays merged, because its code is already on the branch, and the report flags it for you.
7. Every verdict changes what runs next: a return gets a new envelope, a repeated failure stops the retries and replans, a hold waits for you.
8. Rollback history is per unit: a shipped unit counts as rolled back when its run was reverted or every file it changed is back to its pre-ship content. Similar past units (same lane, overlapping or same-folder ownership) are preferred over the lane as a whole.
9. Once the budget is reached no new unit, replan, correction, review or learning step starts; running units finish, and the report lists what was skipped.
10. Every node's output is saved. `dc resume <run>` reuses finished nodes, keeps merged and held units, and reopens unfinished units in their worktrees with their sessions and envelopes. A run whose process died shows as `interrupted` in `dc runs`; a run whose process is still alive cannot be resumed a second time (`-Force` overrides). Resuming with a larger budget (`dc resume <run> -BudgetUsd 10`) reopens the units and steps the old budget skipped.
11. A provider usage limit is never retried and never counts as a verdict. When Codex hits its limit, Max runs Codex's nodes for the rest of the run with the same prompt and schema (read-only tools for the spec and split, the checks' allow and deny rules for nodes that write), and a review pass from Max counts only when every harness check is green; set `codexFallback` to `pause` to wait for Codex instead. When Pro hits its limit, Max takes Pro's nodes with the same inputs (the brief and verified summaries), unless `proFallback` is `pause`. A Max limit pauses the unit, nothing new starts, and the run stops with a message to resume once the limit resets. Resume reopens paused, skipped and blocked units and units held or failed only because an agent call or review step crashed. A worker attempt that finished before an interruption is judged again rather than redone. An unfinished integration fix is dropped on resume, because the integration review runs again and its findings decide what gets fixed. Merges into the integration branch run one at a time.
12. The only human step is `ship`. Shipping takes merged work only; held, failed, blocked and skipped units are listed in the report, and when any stayed out, the commit message names only the units that shipped.

Limits and defaults (override in `<project>/.devcrew/config.json`):

| Setting | Default |
| --- | --- |
| Parallel Max workers | 2 |
| Attempts per unit | 3 |
| Replans per unit | 1 |
| Plan validation retries | 2 |
| Wrong-reason test repairs | 2 |
| Integration review rounds | 2 |
| Wide-lane diff limit | 600 lines |
| Rollback rate limit | 25 percent |
| Run budget | $25 Claude, 4,000,000 Codex tokens |
| Codex effort | medium for spec, split, tests and unit review; high for integration review |
| Codex or Pro usage limit | Max takes over its nodes (`codexFallback: max`, `proFallback: max`) |
| Max effort / Pro effort | high / medium |
| Timeouts (minutes) | Codex 25, Max 40, Pro 15, each check 10 |

Run data (state, trace, node outputs, prompts, handoffs, report, worktrees) lives in `%LOCALAPPDATA%\DevCrew\runs\<run>`. Shipping history used for rollback rates lives in `%LOCALAPPDATA%\DevCrew\projects\<hash>`. Learned constraints live in the project at `.devcrew/constraints.md` and ship with the code.

## Getting Started

Requirements: Node 20 or newer, git, and the `codex`, `claude` and `claude2` commands (`claude2` is `claude` with `CLAUDE_CONFIG_DIR` set to `~/.claude-2`, signed in to the Pro account).

Add to your PowerShell profile:

```powershell
function devcrew { & 'C:\Users\johnm\coding\devcrew\devcrew.ps1' @args }
Set-Alias dc devcrew
Set-Alias dcrew devcrew
Set-Alias devc devcrew
```

Run the tests:

```powershell
npm test
```

The end-to-end tests build a small CLI in temporary repositories with real git, worktrees, checks, gate, merges, learning, rollback detection and ship. They also crash and resume a run, cap one by budget and reopen it with more, pause one on a usage limit, replan a unit that keeps failing, keep a unit merged when its integration correction fails, send findings about the checks back to the test writer, drop a stale integration fix on resume, and hand Codex's nodes to Max when Codex hits its limit. Only the model calls are faked.

## License

MIT. Copyright teddycitrus.
