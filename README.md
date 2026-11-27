# devcrew

One brief in, one verified change out. devcrew runs Codex, Claude Max and Claude Pro on a single brief as a graph of small units. Each unit loops until a program says its checks are green, a gate decides what merges by how hard a mistake would be to undo, failures go back to the one unit that caused them, and fixes become rules for the next run. You approve one thing: shipping.

```powershell
dc new "a Python CLI double.py that prints twice an integer argument, exits 2 with a usage line on bad input"
```

## Contents

- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Getting Started](#getting-started)
- [Usage](#usage)
- [Configuration](#configuration)
- [Files and data](#files-and-data)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Development](#development)
- [License](#license)

## How it works

- **Checks before code.** Every requirement becomes a command that exits 0 or not. Tests are written and committed before any worker starts, and each must fail first for the right reason (the feature is missing, not a broken test).
- **Units, not one big prompt.** The splitter cuts the brief into units by blast radius. Units with no shared output run in parallel, each in its own git worktree.
- **A gate, not a vibe check.** A unit merges only on evidence read in a fixed order: checks, scope, trajectory, rollback history, then a model's review.
- **Lanes by cost of a mistake.** `contained` merges on green checks, `wide` also needs a clean trajectory and a review, `hard` (migrations, data deletion, credentials, money) never runs automatically.
- **Corrections go to their source.** A failure returns only its unit, with an envelope saying what failed and why. Findings about the tests go to the test writer, because no worker may edit tests.
- **Learning.** Fixes become constraints in `.devcrew/constraints.md`, read by the spec and the splitter on later runs.
- **One approval.** Nothing reaches your branch until you run `ship`, which squashes the run into one commit.

| Role | Account | Does |
| --- | --- | --- |
| Spec, splitter, test writer, reviewer | Codex | Writes the checkable spec, cuts units, writes failing tests, reviews the merged build |
| Workers, learning | Claude Max | Builds each unit, turns fixes into rules |
| Acceptance, QA scenarios, walkthrough | Claude Pro | Sees only the brief and verified summaries, never source or logs |
| Validator, checks, scope, gate, merges | Code | Every rule with one correct answer is a program, not a model |

When Codex or Pro hits a usage limit, Max takes over its nodes for the rest of the run, so a run keeps going on one account.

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
3. **Harness.** `src/harness.mjs` spawns the real CLI binaries (no `.cmd` shims), sets Codex effort per node instead of using the global setting, uses `--strict-mcp-config` to skip MCP servers, retries once, enforces timeouts, parses structured output, meters Claude cost and Codex tokens (including subagents Codex spawns, read from its session files, and failed attempts), and appends every step to `trace.jsonl`. Workers get `--permission-mode acceptEdits` plus allow rules derived from their own check commands (`Bash(python:*)`, `PowerShell(python:*)`), never a global bypass; git, shells, delete commands and installers are never allowed, and deny rules block the install subcommands of allowed tools under any spelling of the tool (`python -m pip`, `.venv\Scripts\python -m pip`, `npm install`, `npx --yes` and similar). That guards the common paths; it is not a sandbox, since an allowed interpreter can still spawn a process. So the worker prompt also forbids installs, and every agent runs with pip, uv, npm, yarn, bun, cargo and go set to offline, which leaves an install that slips past the rules no index to fetch from. A Claude node with shell access is told its allowed commands and that chained commands are refused, so it does not spend turns on refusals. Interpreter and tool caches (`__pycache__`, `*.pyc`, `node_modules` and similar) go in the repository's local `.git/info/exclude`, so no harness commit picks them up.
4. **Loop.** Inside each unit: Max produces, code commits, code runs the unit's checks and a scope check, the gate decides. A red result goes back as an envelope (`UNIT`, `VERDICT`, `REASON`, `EVIDENCE`, `SCOPE`). The same failure twice, or three failed corrections, means the plan is the suspect, so the splitter replans that one unit (once).
5. **Graph.** The splitter cuts work by blast radius. The validator rejects edges that name nothing they consume, cycles, parallel units with overlapping files, units without checks or a lens, units that own tests, checks a headless worker could not run, automatic work waiting on the hard lane, plans where every unit owns whole folders or three or more units share one top-level folder, and parallel units with the same lens. The scheduler runs every unit whose inputs have merged, up to `maxParallel` at a time.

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
3. A check is green only when its command exits 0. The cut validator rejects a unit check that is not one plain command (no `;`, `|`, `&&`, `$`, `@(` or braces), since the Claude CLI refuses such commands from a headless worker. In PowerShell a check that reads `$LASTEXITCODE` or has an `exit` statement decides its own result, as under `sh -c`; any other check fails on its last native command's nonzero exit code. A deterministic red check outranks a model's pass, and Codex's integration pass counts only if Codex actually ran a command that succeeded.
4. Gate evidence is read in order: checks, scope, trajectory, rollback history, then the model's review.
5. Lanes: `contained` merges on green checks and clean scope, unless similar units in this project were rolled back more than 25 percent of the time, in which case it needs a review. `wide` also needs a clean trajectory (fewer than 3 attempts, at most one scope violation, no repeated identical failure, diff within `maxDiffLines`), a rollback rate at or below 25 percent and a passing review, otherwise it is held. `hard` (migrations, data deletion, production writes, money, credentials) never runs. No other unit, integration fix, correction or replan may touch a hard-lane unit's files: the scope check fences them, and an integration finding that needs them is reported as waiting on you instead of being sent to a unit.
6. A failure returns its unit only, never the batch, with a scope line that fences the fix. An integration finding that names only test files goes back to the test writer, since no worker may change tests; the next round reruns every check. A merged unit whose integration correction fails stays merged, because its code is already on the branch, and the report flags it for you. A unit that changes nothing for its integration finding is saying the fix conflicts with checks it may not edit, so that finding goes to the test writer with the worker's reason instead of back to the unit.
7. Every verdict changes what runs next: a return gets a new envelope, a repeated failure stops the retries and replans, a hold waits for you.
8. Rollback history is per unit: a shipped unit counts as rolled back when its run was reverted or every file it changed is back to its pre-ship content. Similar past units (same lane, overlapping or same-folder ownership) are preferred over the lane as a whole.
9. Once the budget is reached no new unit, replan, correction, review or learning step starts; running units finish, and the report lists what was skipped.
10. Every node's output is saved. `dc resume <run>` reuses finished nodes, keeps merged and held units, and reopens unfinished units in their worktrees with their sessions and envelopes. A run whose process died shows as `interrupted` in `dc runs`; a run whose process is still alive cannot be resumed a second time (`-Force` overrides). Resuming with a larger budget (`dc resume <run> -BudgetUsd 10`) reopens the units and steps the old budget skipped.
11. A provider usage limit is never retried and never counts as a verdict. When Codex hits its limit, Max runs Codex's nodes for the rest of the run with the same prompt and schema (read-only tools for the spec and split, the checks' allow and deny rules for nodes that write), and a review pass from Max counts only when every harness check is green; set `codexFallback` to `pause` to wait for Codex instead. When Pro hits its limit, Max takes Pro's nodes with the same inputs (the brief and verified summaries), unless `proFallback` is `pause`. A Max limit pauses the unit, nothing new starts, and the run stops with a message to resume once the limit resets. Resume reopens paused, skipped and blocked units and units held or failed only because an agent call or review step crashed. A worker attempt that finished before an interruption is judged again rather than redone. An unfinished integration fix is dropped on resume, because the integration review runs again and its findings decide what gets fixed. Merges into the integration branch run one at a time.
12. The only human step is `ship`. Shipping takes merged work only; held, failed, blocked and skipped units are listed in the report, and when any stayed out, the commit message names only the units that shipped.
13. Nodes ignore your personal instruction files. Claude nodes run with `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and get [node-rules.md](node-rules.md) plus the project's own `CLAUDE.md` as an appended system prompt; Codex nodes get node-rules.md at the top of the prompt, ahead of any `AGENTS.md`. So Max, Pro and Codex plan the same scope, and a rule written for interactive work (push when done, add a README section, install what is missing) never reaches a node. Your global files stay as they are.

## Getting Started

### Requirements

- Windows with PowerShell 5.1 or later (the main target), or any OS with Node for the plain `node` entry point
- Node 20 or newer, and git
- The [Codex CLI](https://github.com/openai/codex) (`codex`), signed in
- The [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (`claude`), signed in to the account that runs the workers (Max in the default setup)
- A second Claude config directory for the Pro account, by default `~/.claude-2`. Sign in once with `$env:CLAUDE_CONFIG_DIR = "$HOME\.claude-2"; claude`. If you have one Claude account, set `pro.configDir` to your main config directory (see [Configuration](#configuration)) and the Pro nodes run on it.
- For `dc consulting` and `dc hackathon` only: a `claude2` command, which is `claude` with `CLAUDE_CONFIG_DIR` set to the Pro directory

devcrew has no npm dependencies.

### Install

```powershell
git clone https://github.com/teddycitrus/devcrew.git
cd devcrew
npm test
```

Then add the command to your PowerShell profile (`notepad $PROFILE`), with the path to your clone:

```powershell
function devcrew { & 'C:\path\to\devcrew\devcrew.ps1' @args }
Set-Alias dc devcrew
Set-Alias dcrew devcrew
Set-Alias devc devcrew
```

Open a new PowerShell window and run `dc -h`. Without PowerShell, call the CLI directly: `node src/cli.mjs new "..." --folder my-app`, with `--budget-usd`, `--budget-codex-tokens` and `--force` in place of the PowerShell flags.

### First run

```powershell
dc new -Folder C:\work\double "a Python CLI double.py that prints twice an integer argument, exits 2 with a usage line on bad input"
```

devcrew creates the folder, runs `git init`, prints each step as it goes, and ends with the report and a ship question. A run like this takes about 5 minutes. Say `y` to commit the result onto the branch the run started from, or `N` and decide later with `dc ship <run>` or `dc drop <run>`.

## Usage

### Commands

| Command | Run it from | What it does |
| --- | --- | --- |
| `dc new "brief"` | The project folder | Starts a run on the current folder |
| `dc new -Folder <dir> ["brief"]` | Anywhere | Creates or uses `<dir>`; asks for the brief if you leave it out |
| `dc new -BudgetUsd 3 -BudgetCodexTokens 500000 "brief"` | The project folder | Starts a run with a spend cap |
| `dc runs` | Anywhere | Lists recent runs: id, status, title, project |
| `dc trace <run>` | Anywhere | Shows the path a run took: nodes and their times, gate decisions, attempts per unit, compactions, cost, permission denials |
| `dc resume <run>` | Anywhere | Continues a crashed, interrupted or paused run, reusing every finished node |
| `dc resume <run> -BudgetUsd 10` | Anywhere | Raises the cap and reopens the work the old cap skipped |
| `dc resume <run> -Force` | Anywhere | Resumes even though the run's recorded process looks alive |
| `dc ship <run>` | Anywhere; the project must be on its base branch with no uncommitted changes | Squashes the run's merged work into one commit on your branch |
| `dc drop <run>` | Anywhere | Deletes the run's branches and worktrees; the trace and report stay |
| `dc consulting` | The project folder | Opens three windows: Codex implements, Claude verifies, Pro checks public docs |
| `dc hackathon` | The project folder | Opens three windows: Codex builds the demo, Claude proves the riskiest idea, Pro researches or drafts the pitch |
| `dc -h` | Anywhere | Prints help |

`<run>` is the id printed at the start of a run and listed by `dc runs`, for example `20261127-143007-bc02`. `dc`, `dcrew` and `devc` all work in place of `devcrew`.

### Where a run can start

The project must be the root of a git repository with no uncommitted changes, or an empty folder. devcrew never touches your working copy during a run: all work happens on the branch `devcrew/<run>` and per-unit worktrees under `%LOCALAPPDATA%\DevCrew\runs\<run>\wt`. Your branch changes only when you ship.

### Writing a brief

The brief is the only requirement source, so say what a program can check:

- Observable behavior: inputs, exact outputs, exit codes, files written.
- What counts as bad input and what happens then.
- The language, runtime and test framework, if you care which.
- What is out of scope.
- Anything that deletes or migrates data. devcrew puts that in the hard lane and leaves it to you.

Good: `a Python CLI double.py that prints twice an integer argument, exits 2 with a usage line on bad input`.
Weak: `make a cool number app`. It will run, but more of the result rests on assumptions.

### What happens during a run

1. **Spec.** Codex turns the brief into a checkable spec and a commit message.
2. **Acceptance.** Pro writes acceptance criteria from the brief alone. If it finds gaps, an interactive run asks you once: answer in one line, or press Enter to treat them as assumptions.
3. **Split.** Codex cuts the work into units with lanes, owned files, checks and dependencies. The validator sends a bad plan back, up to twice.
4. **Checks first.** Codex writes failing tests while Pro designs QA scenarios. A test that fails for the wrong reason goes back to the test writer. If a test needs a package you do not have, an interactive run asks once: install it and press Enter, or type `replace` and the test writer avoids it.
5. **Workers.** Max builds each ready unit in its own worktree, two at a time by default. Each unit gets up to 3 attempts, then one replan.
6. **Integration.** Every check runs on the merged build, then Codex tests and reviews it. Findings go back to the units that own them, or to the test writer, for up to 2 rounds.
7. **Final touches.** Pro writes a walkthrough, and Max turns accepted fixes into constraints for future runs.
8. **Report and ship.** The report prints, and an interactive run asks `Ship ... ? [y/N]`.

A run started without a terminal (from a script, CI or a background job) never asks: gaps become assumptions, a missing package means the test writer avoids it, and you ship with `dc ship <run>`.

### Lanes and what you do by hand

| Lane | Typical work | Merges when |
| --- | --- | --- |
| `contained` | A new file, a test, an isolated function | Checks are green and the diff stays in the unit's files |
| `wide` | A shared utility, a schema addition, anything many callers use | Also a clean trajectory, a rollback rate at or below 25 percent and a passing review |
| `hard` | Migrations, deleting data, production writes, credentials, money | Never. The unit is held and listed under "Waiting on hard-lane work" |

A held hard-lane unit is yours to do. Shipping takes the merged units only, so you can ship the rest and do the hard part by hand afterwards.

### Reading the report

The report prints at the end of a run and is saved as `report.md` in the run folder. Its sections:

| Section | Tells you |
| --- | --- |
| Header | The run, its branch, the review verdict, estimated Claude spend and Codex tokens, and one row per unit (lane, status, attempts, diff lines, turns, cost, reason) |
| Verified summary | What the reviewer confirmed by running commands |
| Walkthrough | How to use the result, from Pro |
| Verification by criterion | Each acceptance criterion as verified, failed or unverified, with how it was checked |
| Acceptance criteria not covered | Criteria nothing verified |
| Assumptions | Gaps nobody answered, and packages the tests had to avoid |
| Checks that fail for the wrong reason | Checks the test writer could not repair |
| Skipped | Work the budget stopped |
| Waiting on hard-lane work | Findings that need a held hard-lane unit |
| Optional polish | Reviewer suggestions that are not defects |
| New constraints | Rules learned for future runs |
| Diff | What shipping would change |

Ship when the verdict is **pass**. On **fix** or **blocked**, read the failed rows first: `dc ship` does not stop you.

### Shipping, dropping and resuming

- `dc ship <run>` needs the project on its base branch (the branch the run started from) with no uncommitted changes. It makes one commit and records the shipped units for future rollback rates. It does not push.
- `dc drop <run>` removes the run's branches and worktrees. Use it for runs you do not want.
- `dc resume <run>` continues where the run stopped. Finished nodes are read back from disk, so nothing is paid for twice.

### Manual sessions

`dc consulting` and `dc hackathon` open three PowerShell windows, one per CLI, each started with a role. They do not run the automatic pipeline; they are for working by hand with three agents. The Pro window opens in `%LOCALAPPDATA%\DevCrew\research` rather than the project, so it never sees your source.

## Configuration

Put overrides in `<project>/.devcrew/config.json`. Every key is optional; nested objects merge with the defaults.

```json
{
  "maxParallel": 3,
  "budget": { "claudeUsd": 10, "codexTokens": 1000000 },
  "codexFallback": "pause",
  "pro": { "configDir": "C:\\Users\\you\\.claude" }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `maxParallel` | `2` | Workers that run at once |
| `unitAttempts` | `3` | Attempts per unit before a replan |
| `replansPerUnit` | `1` | Replans per unit |
| `splitRetries` | `2` | Times the validator may send a plan back |
| `integrationRounds` | `2` | Integration review rounds |
| `maxDiffLines` | `600` | A wide-lane diff larger than this is an unclean trajectory |
| `budget.claudeUsd` | `25` | Cap on estimated Claude spend; `null` means no cap |
| `budget.codexTokens` | `4000000` | Cap on Codex tokens; `null` means no cap |
| `codexFallback` | `"max"` | On a Codex usage limit Max takes over; `"pause"` stops the run until you resume |
| `proFallback` | `"max"` | The same for Pro's nodes |
| `globalInstructions` | `"skip"` | Nodes ignore your global CLAUDE.md; `"keep"` loads it |
| `codex.model` | `null` | Codex model; `null` uses the CLI default |
| `codex.effort` | medium for `spec`, `split`, `tests`, `unitReview`; high for `review` | Codex reasoning effort per node |
| `max.model`, `max.effort` | `null`, `"high"` | Worker model and effort |
| `pro.model`, `pro.effort` | `null`, `"medium"` | Pro model and effort |
| `pro.configDir` | `~/.claude-2` | Claude config directory of the Pro account |
| `timeoutMinutes` | `{ "codex": 25, "max": 40, "pro": 15, "check": 10 }` | Timeouts per call and per check |

Fixed in code: wrong-reason test repairs (2) and the rollback rate limit (25 percent, `src/gate.mjs`).

The budget is in estimated API-equivalent dollars, as the Claude CLI reports them. On a Max or Pro plan your real limit is the plan's usage window, which the fallbacks handle.

## Files and data

| Path | Holds |
| --- | --- |
| `%LOCALAPPDATA%\DevCrew\runs\<run>\` | One run: `state.json`, `trace.jsonl`, `plan.json`, `report.md`, `brief.txt`, one folder per node with its prompt, answer and logs, and the worktrees in `wt\` |
| `%LOCALAPPDATA%\DevCrew\projects\<hash>\` | Shipping history per project, used for rollback rates |
| `<project>\.devcrew\constraints.md` | Learned constraints; they ship with your code |
| `<project>\.devcrew\config.json` | Your configuration |
| `node-rules.md` (this repository) | The rules every node gets in place of your personal instruction files |

## Troubleshooting

| You see | Do this |
| --- | --- |
| `Paused: ... usage limit` | Only with a fallback set to `pause`, or when Max itself hits its limit. Run `dc resume <run>` after the limit resets |
| `Skipped ...: budget` | `dc resume <run> -BudgetUsd <more>` |
| A unit `held` with `Max disputes a check` | A test is probably wrong. Read the reason, then fix the test yourself or rerun with a clearer brief |
| A unit `held` in the `hard` lane | Expected. Do that work by hand; ship the rest |
| Review verdict `fix` or `blocked` | Read "Verification by criterion" before shipping, or drop the run |
| `Check out master first` on ship | Switch the project to the base branch |
| `The project has uncommitted changes` | Commit or stash, then ship or start the run again |
| `is still running in process N` | Wait for it, or add `-Force` if that process is not devcrew |
| A run shows `interrupted` in `dc runs` | Its process died. `dc resume <run>` |

`dc trace <run>` shows where time and money went, and every node's prompt and answer are in the run folder.

## Limitations

- `dc ship` ships a run whose review verdict is not pass; it does not ask. Check the verdict first.
- A held hard-lane unit has no "mark done" command. Do the work by hand and commit it, or start a new run.
- The test writer can pin behavior that contradicts an acceptance criterion. The integration review catches it and sends it to the test writer, at the cost of a round.
- Install blocking (deny rules plus offline package managers) is not a sandbox. A package already in a local cache could still install.
- Codex still reads your `~/.codex/AGENTS.md`; devcrew's rules lead each Codex prompt and take precedence.
- The Windows PowerShell path is the tested one. On macOS and Linux checks run under `sh -c` and the `node` entry point works, but they have seen less use.
- Tested end to end on small projects (CLIs, a SQLite migration, a CSV converter), not yet on large existing codebases.

## Development

```powershell
npm test
```

The end-to-end tests build a small CLI in temporary repositories with real git, worktrees, checks, gate, merges, learning, rollback detection and ship. They also crash and resume a run, cap one by budget and reopen it with more, pause one on a usage limit, replan a unit that keeps failing, keep a unit merged when its integration correction fails, send findings about the checks back to the test writer, route a correction the worker refuses to the test writer, keep integration fixes away from hard-lane files, drop a stale integration fix on resume, and hand Codex's and Pro's nodes to Max when they hit their limits. Only the model calls are faked.

| File | Role |
| --- | --- |
| `devcrew.ps1` | PowerShell entry point and the manual session modes |
| `src/cli.mjs` | Command parsing for `new`, `resume`, `trace`, `ship`, `drop`, `runs` |
| `src/run.mjs` | The pipeline: nodes, unit loop, integration, report, ship, drop, resume |
| `src/harness.mjs` | Spawns Codex and Claude, metering, trace, node rules, offline environment |
| `src/prompts.mjs`, `src/schemas.mjs` | Every node's prompt and strict answer schema |
| `src/graph.mjs` | Plan validator, cut checks, scheduler |
| `src/gate.mjs` | Lane decisions and the return envelope |
| `src/checks.mjs` | Check runner, scope check, wrong-reason classifier, allow and deny rules |
| `src/trajectory.mjs` | Attempt history: diff size, scope violations, repeated failures |
| `src/memory.mjs` | Constraints and rollback history |
| `src/budget.mjs`, `src/codexUsage.mjs` | Spend caps and Codex subagent metering |
| `src/report.mjs` | `dc trace` summary |
| `src/git.mjs`, `src/glob.mjs`, `src/config.mjs`, `src/util.mjs` | Git helpers, ownership globs, defaults, utilities |
| `node-rules.md` | Rules every node gets |

## License

MIT. Copyright teddycitrus.
