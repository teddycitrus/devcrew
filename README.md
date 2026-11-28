# devcrew

One brief in, one verified change out. devcrew runs up to ten coding-agent accounts (Codex, Claude, Devin, or any CLI you point it at) on a single brief as a graph of small units, and decides which account plans, tests, builds and reviews from what each provider is good at, the plan behind each login and how much usage it has left. Each unit loops until a program says its checks are green, a gate decides what merges by how hard a mistake would be to undo, failures go back to the one unit that caused them, and fixes become rules for the next run. You approve one thing: shipping.

```powershell
dc new "a Python CLI double.py that prints twice an integer argument, exits 2 with a usage line on bad input"
```

## Contents

- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Getting Started](#getting-started)
- [Usage](#usage)
- [Accounts](#accounts)
- [Self-improvement](#self-improvement)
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
- **One crew from many accounts.** Every step asks for a role, and the crew hands it to the best account for that role that still has usage. Builders run in parallel across accounts, tests and reviews come from a different provider than the builders where possible, and an account that hits its limit hands its work to the next one.
- **A harness that improves itself.** `dc evolve` has an improver agent change devcrew's prompts, rules and settings (and, in the code tier, its pipeline code), scores each change on benchmark briefs with hidden checks, and keeps only what holds up on held-out briefs. The improver's own strategy is one of the files it may change.

| Role | Default account | Does |
| --- | --- | --- |
| Architect | Codex | Writes the checkable spec, cuts the work into units, replans a stuck unit |
| Tester | Codex | Writes the failing tests first, repairs and revises them |
| Builder | Claude Max | Builds each unit in its own worktree |
| Reviewer | Codex | Reviews wide-lane diffs, tests and reviews the merged build |
| Outsider | Claude Pro | Acceptance criteria, QA scenarios and the walkthrough, from the brief and verified summaries only, never source or logs |
| Learner | Claude Max | Turns accepted fixes into rules for future runs |
| Improver | Claude Max | In `dc evolve`, changes the harness itself from the raw runs of earlier candidates |
| Validator, checks, scope, gate, merges | Code | Every rule with one correct answer is a program, not a model |

The default column is the crew devcrew uses when you have no accounts file. With one, each role goes to the account ranked best for it; see [Accounts](#accounts).

## Architecture

```mermaid
flowchart LR
    U([You]) -->|brief| SPEC["Spec<br/><sub>architect, read-only</sub>"]
    SPEC -->|spec| ACC["Acceptance<br/><sub>outsider, brief only</sub>"]
    ACC -.->|"gaps: ask once or assume"| U
    ACC -->|criteria| SPLIT["Splitter<br/><sub>architect</sub>"]
    SPLIT -->|plan| VAL["Validator<br/><sub>code node</sub>"]
    VAL -.->|"errors, bad cut"| SPLIT
    VAL --> TESTS["Checks first<br/><sub>tester writes tests</sub>"]
    TESTS --> PRE{"Precheck<br/><sub>red for the right reason?</sub>"}
    PRE -.->|"wrong reason, max 2"| TESTS
    subgraph UNITS["Unit graph, parallel where no edge"]
        W["Worker loop<br/><sub>builder in own worktree</sub>"] --> G{"Gate<br/><sub>lane by blast radius</sub>"}
        G -.->|"return envelope, max 3"| W
    end
    PRE --> W
    G -->|merge| INT["Integration<br/><sub>checks, then reviewer</sub>"]
    INT -.->|"findings to owning unit"| W
    INT -.->|"findings about checks"| TESTS
    G -.->|"3 failures: replan unit"| SPLIT
    INT --> FIN["Walkthrough + learning<br/><sub>outsider and learner</sub>"]
    FIN -->|rules| MEM[(".devcrew/constraints.md")]
    MEM -.->|"next run: spec and splitter only"| SPLIT
    FIN --> SHIP([You approve ship])
```

Every model call in that graph goes through the crew, which turns a role into one account:

```mermaid
flowchart LR
    NODE["Pipeline node<br/><sub>asks for a role</sub>"] -->|"role, access, prompt, schema"| CREW["Crew<br/><sub>src/crew.mjs</sub>"]
    ROSTER[("accounts.json<br/>or project config")] -->|"accounts, roles"| RANK["Ranking<br/><sub>provider, plan, weight</sub>"]
    USAGE[("usage.json<br/>limit resets")] -.->|"recent limits"| RANK
    RANK -->|"best first"| CREW
    CREW -->|"read-only or workspace-write"| CX["Codex adapter<br/><sub>native schema</sub>"]
    CREW -->|"tools, allow and deny rules"| CL["Claude adapter<br/><sub>native schema, resume</sub>"]
    CREW -->|"auto or smart mode"| DV["Devin adapter<br/><sub>JSON from text, validated</sub>"]
    CREW -->|"your argument template"| CMD["Command adapter<br/><sub>JSON from text, validated</sub>"]
    CX -.->|"usage limit"| CREW
    CL -.->|"usage limit"| CREW
    DV -.->|"usage limit"| CREW
    CREW -.->|"reset time"| USAGE
```

`dc evolve` runs the whole pipeline as the unit of evaluation, inside an outer loop that changes the harness:

```mermaid
flowchart LR
    ARCH[("Campaign archive<br/>every candidate, raw runs")] -->|"clade success counts"| SEL["Parent selection<br/><sub>Thompson over clades</sub>"]
    SEL -->|"parent commit"| WT["Candidate worktree<br/><sub>bench/ left out</sub>"]
    ARCH -->|".evolve/ evidence"| IMP["Improver<br/><sub>improver role</sub>"]
    WT --> IMP
    IMP -->|"one change, hypothesis"| VAL{"Validate<br/><sub>tier, leaks, npm test</sub>"}
    VAL -.->|"invalid: reason"| ARCH
    VAL -->|commit| SCR{"Screen<br/><sub>minibatch vs parent</sub>"}
    SCR -.->|"rejected"| ARCH
    SCR --> RUN["devcrew runs<br/><sub>search tasks</sub>"]
    BENCH[("bench/ hidden checks")] -.->|"after each run"| RUN
    RUN -->|"scores, transitions, verdict"| ARCH
    ARCH -->|"floor, Pareto, mode"| PICK["Pick + held-out check"]
    PICK -.->|"promote"| REPO[("devcrew repository")]
```

The five layers, and where each lives:

1. **Prompt.** Every node gets a role, the task, a definition of done and a strict JSON schema for its answer (`src/prompts.mjs`, `src/schemas.mjs`). The spec defines done as conditions a program can evaluate, never "looks good" or "the model is confident".
2. **Context.** One context per agent. A worker sees its unit, its owned files, the protected tests and the handoffs of the units it consumes, nothing else. Learned constraints go to the spec and the splitter, never to a worker. The outsider sees the brief, verified summaries and the reviewer's per-criterion result (verified, failed or unverified, with the command it ran), never source or logs; it lists the criteria those results do not show. The first return resumes the worker's session; after two returns the worker starts a fresh session with a compact brief (unit, owned files, latest envelope).
3. **Harness.** `src/crew.mjs` picks the account for each call and translates the node's access (none, web, read or write) into that provider's flags; `src/harness.mjs` has one adapter per provider. It spawns the real CLI binaries (no `.cmd` shims), points each account at its own login (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), sets effort per node instead of using the global setting, uses `--strict-mcp-config` to skip MCP servers, retries once, enforces timeouts, parses structured output (Codex and Claude enforce the schema; for Devin and command accounts the harness pulls the last JSON object out of the output, checks it against the schema and sends the problems back once), meters Claude cost and Codex tokens (including subagents Codex spawns, read from its session files, and failed attempts), and appends every step to `trace.jsonl`. Claude builders get `--permission-mode acceptEdits` plus allow rules derived from their own check commands (`Bash(python:*)`, `PowerShell(python:*)`), never a global bypass; git, shells, delete commands and installers are never allowed, and deny rules block the install subcommands of allowed tools under any spelling of the tool (`python -m pip`, `.venv\Scripts\python -m pip`, `npm install`, `npx --yes` and similar). That guards the common paths; it is not a sandbox, since an allowed interpreter can still spawn a process. So the worker prompt also forbids installs, and every agent runs with pip, uv, npm, yarn, bun, cargo and go set to offline, which leaves an install that slips past the rules no index to fetch from. A Claude node with shell access is told its allowed commands and that chained commands are refused, so it does not spend turns on refusals. Interpreter and tool caches (`__pycache__`, `*.pyc`, `node_modules` and similar) go in the repository's local `.git/info/exclude`, so no harness commit picks them up.
4. **Loop.** Inside each unit: the builder produces, code commits, code runs the unit's checks and a scope check, the gate decides. A red result goes back as an envelope (`UNIT`, `VERDICT`, `REASON`, `EVIDENCE`, `SCOPE`). The same failure twice, or three failed corrections, means the plan is the suspect, so the splitter replans that one unit (once).
5. **Graph.** The splitter cuts work by blast radius. The validator rejects edges that name nothing they consume, cycles, parallel units with overlapping files, units without checks or a lens, units that own tests, checks a headless worker could not run, automatic work waiting on the hard lane, plans where every unit owns whole folders or three or more units share one top-level folder, and parallel units with the same lens. The scheduler runs every unit whose inputs have merged, up to `maxParallel` at a time, and the splitter is told how many builder accounts are available so it cuts parallel units where the work truly separates.

```mermaid
sequenceDiagram
    participant Y as You
    participant C as Architect, tester, reviewer
    participant P as Outsider
    participant H as Harness and crew (code)
    participant M as Builders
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
    loop each ready unit, in parallel across builder accounts, while under budget
        H->>M: build unit in its worktree, on the account that started it
        H->>H: commit, run checks, scope, diff size, failure signature
        alt red or out of scope
            H->>M: envelope (fresh session after two returns)
        else wide lane and green
            H->>H: trajectory and rollback history
            H->>C: review diff on another account (evidence read last)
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
        H->>M: learner derives constraints
    end
    H->>Y: report, ship?
    Note over Y,H: One approval squashes the run onto your branch as one commit. An account that hits its limit hands its role to the next one.
```

Rules the harness always applies:

1. Tests are written and committed before any worker starts. Every check must fail before work begins, and fail because the feature is missing. A check that fails because its command is missing, its framework is not installed, it collects no tests, or the test file has a syntax error goes back to the test writer, twice at most. A missing package is asked about once in an interactive run (install it and press Enter to recheck); otherwise the test writer avoids it and the report lists that as an assumption.
2. Workers cannot change tests; a diff that touches them fails the scope check. A file the test writer wrote leaves every unit's owned files, so no brief lists a file as both changeable and protected.
3. A check is green only when its command exits 0. The cut validator rejects a unit check that is not one plain command (no `;`, `|`, `&&`, `$`, `@(` or braces), since the Claude CLI refuses such commands from a headless worker. In PowerShell a check that reads `$LASTEXITCODE` or has an `exit` statement decides its own result, as under `sh -c`; any other check fails on its last native command's nonzero exit code. A deterministic red check outranks a model's pass. A reviewer's pass needs evidence: from Codex, a command it ran that succeeded, read from its event log; from any other provider, every harness check green.
4. Gate evidence is read in order: checks, scope, trajectory, rollback history, then the model's review.
5. Lanes: `contained` merges on green checks and clean scope, unless similar units in this project were rolled back more than 25 percent of the time, in which case it needs a review. `wide` also needs a clean trajectory (fewer than 3 attempts, at most one scope violation, no repeated identical failure, diff within `maxDiffLines`), a rollback rate at or below 25 percent and a passing review, otherwise it is held. `hard` (migrations, data deletion, production writes, money, credentials) never runs. No other unit, integration fix, correction or replan may touch a hard-lane unit's files: the scope check fences them, and an integration finding that needs them is reported as waiting on you instead of being sent to a unit.
6. A failure returns its unit only, never the batch, with a scope line that fences the fix. An integration finding that names only test files goes back to the test writer, since no worker may change tests; the next round reruns every check. A merged unit whose integration correction fails stays merged, because its code is already on the branch, and the report flags it for you. A unit that changes nothing for its integration finding is saying the fix conflicts with checks it may not edit, so that finding goes to the test writer with the worker's reason instead of back to the unit.
7. Every verdict changes what runs next: a return gets a new envelope, a repeated failure stops the retries and replans, a hold waits for you.
8. Rollback history is per unit: a shipped unit counts as rolled back when its run was reverted or every file it changed is back to its pre-ship content. Similar past units (same lane, overlapping or same-folder ownership) are preferred over the lane as a whole.
9. Once the budget is reached no new unit, replan, correction, review or learning step starts; running units finish, and the report lists what was skipped.
10. Every node's output is saved. `dc resume <run>` reuses finished nodes, keeps merged and held units, and reopens unfinished units in their worktrees with their sessions and envelopes. A run whose process died shows as `interrupted` in `dc runs`; a run whose process is still alive cannot be resumed a second time (`-Force` overrides). Resuming with a larger budget (`dc resume <run> -BudgetUsd 10`) reopens the units and steps the old budget skipped.
11. A provider usage limit is never retried and never counts as a verdict. The account is marked down for the rest of the run, its reset time (read from the provider's message, an hour when it gives none) goes to `usage.json`, and the next account ranked for that role takes the call with the same prompt, schema and access. A unit whose builder hits its limit moves to another builder with a self-contained brief instead of a session resume. Only when no account for a role has usage left, or `fallback` is `pause`, does the unit pause: nothing new starts, and the run stops with a message to resume once a limit resets. A limit remembered from an earlier run only sends that account to the back of the line, so a resume still tries it. A call that fails for a reason of the account's own (a refused tool call, no usable answer after its retry, a crash or timeout) moves to the next account for that role without marking a limit, that account goes last for that kind of node for the rest of the run, and each account is tried at most once per call. Resume reopens paused, skipped and blocked units and units held or failed only because an agent call or review step crashed. A worker attempt that finished before an interruption is judged again rather than redone. An unfinished integration fix is dropped on resume, because the integration review runs again and its findings decide what gets fixed. Merges into the integration branch run one at a time.
12. The only human step is `ship`. Shipping takes merged work only; held, failed, blocked and skipped units are listed in the report, and when any stayed out, the commit message names only the units that shipped.
13. Nodes ignore your personal instruction files. Claude nodes run with `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and get [node-rules.md](node-rules.md) plus the project's own `CLAUDE.md` as an appended system prompt; Codex, Devin and command nodes get node-rules.md at the top of the prompt, ahead of any `AGENTS.md`. So every account plans the same scope, and a rule written for interactive work (push when done, add a README section, install what is missing) never reaches a node. Your global files stay as they are.
14. Independence: the tester and the integration reviewer come from a different provider than the main builder, and a unit's review comes from a different account and, where possible, provider than the one that built it. A unit stays on the account that started it, so its session can resume. An account limited to some roles (`"roles": ["outsider"]`) is never used for anything else, not even as a fallback.

## Getting Started

### Requirements

- Windows with PowerShell 5.1 or later (the main target), or any OS with Node for the plain `node` entry point
- Node 20 or newer, and git
- At least one signed-in coding-agent CLI: the [Codex CLI](https://github.com/openai/codex) (`codex`), the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (`claude`), the Devin CLI (`devin`), or any CLI that can read a prompt from a file (see [Other CLIs](#other-clis)). Each extra login adds capacity; up to ten are used.
- Without an accounts file devcrew uses the default crew, which needs `codex`, `claude` signed in to the account that builds, and a second Claude config directory for the outsider at `~/.claude-2`. Run `dc accounts detect -Write` to use whatever you have instead.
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

Open a new PowerShell window and run `dc -h`, then `dc accounts detect -Write` to save the logins devcrew finds (see [Accounts](#accounts)). Without PowerShell, call the CLI directly: `node src/cli.mjs new "..." --folder my-app`, with `--budget-usd`, `--budget-codex-tokens`, `--force` and `--write` in place of the PowerShell flags.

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
| `dc accounts` | Anywhere, or the project folder to include its config | Lists the accounts a run would use and who takes each role, best first |
| `dc accounts detect` | Anywhere | Finds signed-in Codex, Claude and Devin CLIs and reads each plan, never a token |
| `dc accounts detect -Write` | Anywhere | Adds what it found to your accounts file, keeping fields you set by hand |
| `dc evolve` | Anywhere | Starts a self-improvement campaign on devcrew itself; see [Self-improvement](#self-improvement) |
| `dc evolve status [<campaign>]` | Anywhere | Lists campaigns, or prints one campaign's report |
| `dc evolve resume <campaign>` | Anywhere | Continues a campaign a usage limit or crash stopped |
| `dc evolve promote <campaign> [<candidate>]` | Anywhere; the devcrew repository must be clean | Applies the best, or a named, candidate to devcrew |
| `dc evolve drop <campaign>` | Anywhere | Removes a campaign's branches and worktrees; its history stays |
| `dc bench [--split heldout] [--task <id>]` | Anywhere | Runs benchmark tasks on the current harness and prints their hidden-check results |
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

devcrew first prints the crew: which account takes each role.

1. **Spec.** The architect turns the brief into a checkable spec and a commit message.
2. **Acceptance.** The outsider writes acceptance criteria from the brief alone. If it finds gaps, an interactive run asks you once: answer in one line, or press Enter to treat them as assumptions.
3. **Split.** The architect cuts the work into units with lanes, owned files, checks and dependencies. The validator sends a bad plan back, up to twice.
4. **Checks first.** The tester writes failing tests while the outsider designs QA scenarios. A test that fails for the wrong reason goes back to the test writer. If a test needs a package you do not have, an interactive run asks once: install it and press Enter, or type `replace` and the test writer avoids it.
5. **Builders.** Each ready unit goes to the least-loaded builder account and runs in its own worktree; `maxParallel` defaults to about two per builder account. Each unit gets up to 3 attempts, then one replan.
6. **Integration.** Every check runs on the merged build, then the reviewer tests and reviews it. Findings go back to the units that own them, or to the test writer, for up to 2 rounds.
7. **Final touches.** The outsider writes a walkthrough, and the learner turns accepted fixes into constraints for future runs.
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
| Header | The run, its branch, the review verdict, estimated Claude spend and Codex tokens, and one row per unit (lane, status, the account that built it, attempts, diff lines, turns, cost, reason) |
| Crew | Each account that took calls: provider, calls, cost, tokens, and whether it hit its limit |
| Verified summary | What the reviewer confirmed by running commands |
| Walkthrough | How to use the result, from the outsider |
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

`dc consulting` and `dc hackathon` open three PowerShell windows, one per CLI, each started with a role. They do not run the automatic pipeline; they are for working by hand with three agents. They use the default trio. The Pro window opens in `%LOCALAPPDATA%\DevCrew\research` rather than the project, so it never sees your source.

## Accounts

devcrew can use up to ten coding-agent logins at once, of any mix of providers. You list them once; every run ranks them per role and picks who plans, tests, builds, reviews and writes the outsider's documents.

### Detecting your logins

```powershell
dc accounts detect          # what is signed in on this machine
dc accounts detect -Write   # save it to your accounts file
dc accounts                 # who takes each role now
```

Detection reads only which plan a login has, never a token:

| Provider | Where it looks | Plan from |
| --- | --- | --- |
| Codex | `CODEX_HOME`, else `~/.codex/auth.json` | The ChatGPT plan claim in the login (plus, pro, business and so on), or `api` for an API key |
| Claude | Every `~/.claude` and `~/.claude-<name>` folder with a `.credentials.json` | The subscription type and rate-limit tier (pro, max, max20) |
| Devin | `%APPDATA%\devin\credentials.toml` | Not stored locally; set `plan` yourself |

It also names other agent CLIs it finds on PATH (opencode, cursor-agent, gemini, aider), which you can add as command accounts. A plan it cannot read is ranked as a mid-tier plan until you set it.

### The accounts file

The file is `%LOCALAPPDATA%\DevCrew\accounts.json` (`~/.devcrew/accounts.json` elsewhere, or `$DEVCREW_HOME`). A project can carry its own list as `accounts` (and `roles`) in `.devcrew/config.json`, which then replaces the file for that project.

```json
{
  "accounts": [
    { "id": "codex", "provider": "codex", "plan": "plus", "label": "Codex" },
    { "id": "max", "provider": "claude", "plan": "max", "label": "Max" },
    { "id": "pro", "provider": "claude", "plan": "pro", "label": "Pro", "configDir": "~/.claude-2", "roles": ["outsider"] },
    { "id": "devin", "provider": "devin", "plan": "max", "label": "Devin" }
  ],
  "roles": {
    "architect": ["codex", "max"],
    "tester": ["codex", "max"],
    "reviewer": ["codex", "max"],
    "builder": ["max", "devin"],
    "outsider": ["pro", "max"],
    "learner": ["max"]
  }
}
```

This is the default crew with Devin added as a second builder. `dc accounts` prints, for this file:

```text
Roles, best first:
  architect  codex, max, devin
  tester     codex, max, devin
  reviewer   codex, max, devin
  builder    max, devin  (up to 4 units at once)
  outsider   pro, max, codex, devin
  learner    max, codex, devin
```

`roles` is optional. Without it every role is ranked by score alone, which is the usual setup for many accounts.

| Field | Meaning |
| --- | --- |
| `id` | Short name used in `roles`, the trace and the report. Letters, digits, `.`, `-`, `_` |
| `provider` | `codex`, `claude`, `devin` or `command` |
| `plan` | The plan behind the login; sets the account's tier (below) |
| `label` | Name in progress messages and the report |
| `model` | Model passed to the CLI; leave it out for the CLI's default |
| `configDir` | Claude only: the `CLAUDE_CONFIG_DIR` of this login. Leave it out for `~/.claude` |
| `home` | Codex only: the `CODEX_HOME` of this login. Leave it out for `~/.codex` |
| `roles` | Restricts the account to these roles, also as a fallback. Use it for an account that must never see source |
| `weight` | Multiplies the account's scores (default 1). Raise it to favor an account, lower it to save one |
| `concurrency` | Units this account builds at once (default 2) |
| `enabled` | `false` keeps the entry but leaves it out; at most ten may be enabled |
| `command`, `args` | Command accounts only; see [Other CLIs](#other-clis) |

### How roles are assigned

Each provider starts with a strength per role, 0 to 10:

| Provider | Architect | Tester | Reviewer | Builder | Outsider | Learner |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | 9 | 9 | 9 | 7 | 6 | 6 |
| Claude | 8 | 7 | 8 | 9 | 8 | 8 |
| Devin | 5 | 6 | 6 | 7 | 5 | 5 |
| Command | 4 | 4 | 4 | 4 | 4 | 4 |

The plan sets a tier from 0 to 1. Claude: max20 1.0, max 0.9, enterprise 0.9, team 0.8, pro 0.6, free 0.3. Codex: pro 1.0, enterprise 0.9, api 0.9, business, team and edu 0.8, plus 0.6, free 0.3. Devin: max and enterprise 0.9, teams 0.8, pro 0.7, core 0.5, free 0.4. Unknown plans count as 0.6.

1. Heavy roles (architect, tester, reviewer, builder) score `strength x (0.5 + 0.5 x tier) x weight`, so a bigger plan does the expensive work.
2. Light roles (outsider, learner) score `strength x (1.2 - 0.6 x tier) x weight`, so a smaller plan writes the documents and premium usage is saved.
3. Each limit hit in the last 24 hours lowers an account's scores by 15 percent, up to three hits.
4. Accounts named in `roles` for a role are its pool, in that order, and independence may reorder only within it; the other accounts `dc accounts` lists after them take the role only when every named one is down or limited.
5. Builders form a pool: the accounts named in `roles.builder`, or, without that list, every account scoring at least half the best builder. Each unit goes to the pool account with the most score per unit it is already building, so parallel units spread across accounts. Accounts outside the pool build only when the whole pool is out of usage.
6. `maxParallel: "auto"` runs up to two units per pool account, between 2 and 8 at once.

With ten mixed accounts and no `roles`, that puts the strongest Codex login on the spec and the cut, the strongest Claude login at the head of the builder pool, Codex on tests and review (a different provider than the builders), and the smallest Claude plan on acceptance criteria and the walkthrough.

### Several logins of one provider

Each login needs its own config folder. Sign in once per folder:

```powershell
$env:CLAUDE_CONFIG_DIR = "$HOME\.claude-3"; claude auth login; Remove-Item Env:CLAUDE_CONFIG_DIR
$env:CODEX_HOME = "$HOME\.codex-2"; codex login; Remove-Item Env:CODEX_HOME
```

Then add them with `configDir` or `home`. `dc accounts detect` finds extra Claude folders by itself. Two Claude entries signed in to the same account share one usage pool; devcrew warns about that at the start of a run. devcrew does not give Devin a separate config folder, so every `devin` entry uses the login the Devin CLI already has.

### Other CLIs

A `command` account runs any agent CLI that can take its prompt from a file. `command` is the program and its arguments, with `{prompt_file}`, `{cwd}` and `{model}` filled in; `args` adds arguments by access level (`none`, `web`, `read`, `write`). The CLI runs in the node's working directory, and its output must end with the JSON answer, which the prompt asks for and the harness checks against the schema. For opencode:

```json
{
  "id": "opencode", "provider": "command", "plan": "pro",
  "command": ["opencode", "run", "--archived", "--file", "{prompt_file}", "Do the task in the attached file and answer as it says."],
  "args": { "write": ["--auto"] }
}
```

A command account has no allow or deny rules from devcrew; what it may run is up to that CLI's own permissions.

## Self-improvement

`dc evolve` improves devcrew's own harness. An improver agent changes the harness, devcrew runs the changed version on a benchmark of briefs, checks it never saw decide each run, and only changes that help survive. The improver's own strategy is part of what it may change, so the loop can also get better at improving.

```powershell
dc evolve -Generations 4 -BudgetUsd 40       # search for a better harness
dc evolve status                             # campaigns and their best candidates
dc evolve status <campaign>                  # one campaign's report
dc evolve promote <campaign>                 # apply the best candidate to this repository
dc bench                                     # score the current harness
```

### One generation, end to end

```mermaid
sequenceDiagram
    participant E as evolve.mjs
    participant G as git
    participant I as Improver
    participant B as bench.mjs
    participant D as devcrew run
    E->>E: Thompson draw over clades picks parent
    E->>G: worktree of parent, bench/ excluded
    E->>I: rules, proposer.md, .evolve/ evidence
    I-->>E: one change plus hypothesis and expected fixes
    E->>E: validate tier, size, leaks, overlay, syntax
    E->>G: commit on evolve/<campaign>/<cid>
    loop screening batch, then the rest of search
        E->>B: runTask(task, candidate worktree)
        B->>D: devcrew new in a fresh repo, DEVCREW_EVAL=1
        D-->>B: integration branch, cost, trace
        B->>B: copy hidden/ in, run hidden checks
        B-->>E: pass or fail per check, cost
    end
    E->>E: transitions vs parent, verdict, INDEX.md
    Note over E: after the last generation, floor + Pareto + mode pick,<br/>held-out check against the start, promote if it holds
```

### What it may change

| Tier | Files | Checked by |
| --- | --- | --- |
| `overlay` (default) | `harness/config.json` (bounded run settings), `harness/steering.json` (guidance per node kind), `harness/proposer.md` (the improver's strategy), `node-rules.md` | Each file loads, every value is in range |
| `code` | The overlay, plus `src/prompts.mjs`, `src/run.mjs`, `src/crew.mjs`, `src/accounts.mjs`, `src/trajectory.mjs`, `src/memory.mjs`, `src/graph.mjs` | The above, every changed module parses, and `npm test` passes |

Never changed by a candidate, whatever the tier: the evolve loop, the benchmark runner and tasks, the overlay's bounds, the gate, the check runner, the harness adapters, the budget, config loading, the CLI, the tests and `package.json`. `harness/config.json` accepts only `unitAttempts` (1 to 5), `replansPerUnit` (0 to 2), `splitRetries` (0 to 3), `integrationRounds` (0 to 3), `maxDiffLines` (100 to 3000), `maxParallel` and `effort`; anything else is dropped with a warning at the start of every run. A project's own `.devcrew/config.json` still overrides the overlay.

### One generation

1. **Pick a parent.** Each candidate's clade (itself and every candidate built from it) has a count of hidden-check successes and failures on the search tasks. A Thompson draw from each clade's Beta distribution picks the parent, with a temperature that rises each generation, so early generations explore and later ones build on lineages that keep producing better harnesses. This is the Huxley-Godel Machine's productivity estimate, not the parent's own score.
2. **Lay out the evidence.** A git worktree of the parent is checked out without `bench/`. Its `.evolve/` folder holds `INDEX.md` (every candidate's hypothesis, verdict, the tasks it fixed and broke, score and cost, and a pass or fail grid per task, where `pass*` or `fail*` marks a run in which an account hit its limit and another account took its work), the full record of the parent's lineage, the frontier and the latest candidates (intent, outcome, patch and the raw devcrew run of every benchmark task: trace, report, state and each node's request and answer), and the reports of your recent real runs. Raw runs, not summaries: Meta-Harness found summaries lose the detail that explains a failure.
3. **Propose one change.** The improver (the `improver` role, Claude first by default) gets the rules, `harness/proposer.md` and the evidence, and makes one falsifiable change tagged `capability` (a setting, a rule, a mechanism) or `steering` (guidance text). The first third of the generations asks for capability changes, the rest for steering or refinement. It answers with its hypothesis, the evidence it read, and the tasks it expects to flip.
4. **Validate.** Code discards the candidate if it changed a file outside its tier, changed nothing, exceeds 300 changed lines, names a benchmark task or repeats a line of a hidden check, leaves the overlay unloadable, breaks a module's syntax, or (code tier) fails `npm test`. The reason goes into the history.
5. **Screen.** The candidate runs on a small batch: the parent's failing search tasks plus one it passes. It goes on only if its summed score beats the parent's on that batch, or ties it at least 10 percent cheaper.
6. **Score.** The rest of the search tasks run. Every task is a full devcrew run of the brief in a fresh repository; afterwards the hidden checks are copied in and run against the run's integration branch. A task passes only if every hidden check is green and the run reached its report; a run that failed keeps half its check score and records the node that failed.
7. **Record.** Each task is labeled fixed, regressed, confounded, still failing or still passing against the parent, and the hypothesis gets a verdict: supported, refuted, mixed, cheaper or uncertain. A single unpredicted flip is uncertain, because one run per task is noisy (raise `--repeats` to vote over several). Each result keeps which account answered each node and any fallbacks from its trace, and a flip where either run fell through to another account is confounded: it counts as neither fixed nor regressed for the verdict.

### Choosing and promoting

- The Pareto frontier is every fully scored candidate no other candidate beats on both score (mean share of hidden checks passed) and cost (estimated dollars per task, Codex tokens priced at $1.50 per million).
- Candidates scoring below the starting harness are dropped (the floor). Among the rest, `--mode` picks the one closest to the ideal point with weights on score and cost: `heavy` 2 to 1 (the default), `balanced` 1 to 1, `lite` 1 to 2.
- The pick and the starting harness then run on the held-out tasks, which no selection step has seen. The pick is promotable only if it beats the start on search (higher score, or at least 10 percent cheaper) and does at least as well held out.
- `dc evolve promote <campaign>` fast-forwards this repository to the candidate, or cherry-picks its lineage when the repository has moved on, and never pushes. Start with `-Promote` to promote automatically when the pick qualifies.
- A usage limit during a campaign pauses it; `dc evolve resume <campaign>` continues without rerunning scored work.

### The benchmark

`bench/` holds six small tasks with no dependencies: four for search (`slugify`, `wordfreq`, `roman`, `intervals`) and two held out (`tempconv`, `semver`), in Python and Node, each in its own group so held-out tasks share nothing with search tasks. Each has a precise brief, and hidden checks split into named groups for partial credit. Every hidden check passes against a reference solution written from its brief alone. Add a task by creating a folder:

```text
bench/<id>/task.json     { "id", "group", "split": "search" | "heldout", "brief", "checks": [{ "name", "command" }], "budgetUsd"? }
bench/<id>/seed/         optional starting files, committed before the run
bench/<id>/hidden/       copied in only after the run, never shown to an agent
```

`--tasks <dir>` points a campaign or `dc bench` at another benchmark. Benchmark runs use only your builder accounts (Max and Devin in a typical roster) for every role, unless `--accounts` names others. A real task run costs about $0.50 to $1 in estimated Claude spend and 300k to 400k Codex tokens, and takes about five minutes.

### Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--generations` (`-Generations`) | 4 | Candidates to propose |
| `--budget-usd` (`-BudgetUsd`) | 40 | Cap on estimated Claude spend for the whole campaign |
| `--budget-codex-tokens` (`-BudgetCodexTokens`) | 6000000 | Cap on Codex tokens for the whole campaign |
| `--tier` (`-Tier`) | `overlay` | `overlay` or `code` |
| `--mode` (`-EvolveMode`) | `heavy` | Final pick weights: `lite`, `balanced`, `heavy` |
| `--minibatch` | 2 | Tasks in the screening batch |
| `--repeats` | 1 | Runs per task; the majority decides pass, the mean decides score |
| `--tasks` | `bench/` | Benchmark folder |
| `--accounts` (`-Accounts`) | your builder pool | Accounts benchmark runs may use. Builders get the whole list, every other role its first account, so a campaign does not spend your test, review and outsider accounts |
| `--seed` | 1 | Seed for parent selection |
| `--promote` (`-Promote`) | off | Promote the pick when it qualifies |

Per-task spend is capped at $3 by default (`budgetUsd` in a task overrides it).

### Where the design comes from

- [Meta-Harness](https://arxiv.org/abs/2603.28052): the proposer reads the full history of earlier harnesses, with raw traces on a filesystem, rather than summaries; a Pareto frontier over accuracy and cost; held-out evaluation only at the end.
- [AutoSaddler](https://arxiv.org/abs/2608.23041): capability and steering patches, phased; a screening batch before a wider evaluation; fixed, regressed, still failing and still passing per task; patches that must be general.
- [Causal Improvement Graph](https://arxiv.org/abs/2610.05039): each change as a falsifiable hypothesis with its evidence, intervention and outcome, and verdicts kept per hypothesis.
- [Huxley-Godel Machine](https://arxiv.org/abs/2510.21614): parents chosen by clade productivity with Thompson sampling, so an improvement to the improver is judged by its descendants.
- [HarnessPro](https://arxiv.org/abs/2610.26770): a floor at the starting harness's score and a final pick by weighted distance over performance and cost, in lite, balanced and heavy modes.
- [A Self-Improving Coding Agent](https://arxiv.org/abs/2504.15228): a coding agent that edits its own code, scored by a utility that counts cost and time as well as benchmark score.
- [Darwin Godel Machine](https://arxiv.org/abs/2505.22954): an open archive of every candidate, and evaluation functions hidden from the agent, since visible ones were gamed.

## Configuration

Put overrides in `<project>/.devcrew/config.json`. Every key is optional; nested objects merge with the defaults.

```json
{
  "maxParallel": 3,
  "budget": { "claudeUsd": 10, "codexTokens": 1000000 },
  "fallback": "pause",
  "effort": { "review": "xhigh", "builder": "medium" }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `accounts`, `roles` | none | This project's own account list and role order, in place of your accounts file; see [Accounts](#accounts) |
| `maxParallel` | `"auto"` | Units that run at once; `"auto"` is about two per builder account, 2 to 8 |
| `unitAttempts` | `3` | Attempts per unit before a replan |
| `replansPerUnit` | `1` | Replans per unit |
| `splitRetries` | `2` | Times the validator may send a plan back |
| `integrationRounds` | `2` | Integration review rounds |
| `maxDiffLines` | `600` | A wide-lane diff larger than this is an unclean trajectory |
| `budget.claudeUsd` | `25` | Cap on estimated Claude spend; `null` means no cap |
| `budget.codexTokens` | `4000000` | Cap on Codex tokens; `null` means no cap |
| `fallback` | `"next"` | On a usage limit the next account ranked for the role takes over; `"pause"` stops the run until you resume |
| `globalInstructions` | `"skip"` | Nodes ignore your global CLAUDE.md; `"keep"` loads it |
| `effort` | medium for `spec`, `split`, `replan`, `tests`, `unitReview`, `outsider`, `learn`; high for `review` and `builder` | Reasoning effort per node, passed to Codex and Claude whichever account runs the node |
| `timeoutMinutes` | architect, tester, reviewer 25; builder 40; outsider, learner 15; check 10 | Timeouts per call by role, and per check |

Settings from devcrew 2 still work and map onto roles: `codex.effort.*` sets the same node keys, `max.effort` sets `builder` and `learn`, `pro.effort` sets `outsider`, `timeoutMinutes.codex`, `.max` and `.pro` set the roles those accounts filled, and `codexFallback` or `proFallback` set to `"pause"` still pause on that account's limit. Without an accounts file, `codex.model`, `max.model`, `pro.model` and `pro.configDir` configure the default crew.

Fixed in code: wrong-reason test repairs (2) and the rollback rate limit (25 percent, `src/gate.mjs`).

The budget is in estimated API-equivalent dollars, as the Claude CLI reports them. On a subscription plan your real limit is the plan's usage window, which the crew handles by moving work between accounts.

## Files and data

| Path | Holds |
| --- | --- |
| `%LOCALAPPDATA%\DevCrew\runs\<run>\` | One run: `state.json`, `trace.jsonl`, `plan.json`, `report.md`, `brief.txt`, one folder per node with its prompt, answer and logs, and the worktrees in `wt\` |
| `%LOCALAPPDATA%\DevCrew\projects\<hash>\` | Shipping history per project, used for rollback rates |
| `<project>\.devcrew\constraints.md` | Learned constraints; they ship with your code |
| `<project>\.devcrew\config.json` | Your configuration |
| `%LOCALAPPDATA%\DevCrew\accounts.json` | Your accounts and role order |
| `%LOCALAPPDATA%\DevCrew\usage.json` | When each account last hit its usage limit and when that limit resets |
| `%LOCALAPPDATA%\DevCrew\evolve\<campaign>\` | One campaign: `state.json`, `INDEX.md`, `report.md`, and per candidate its intent, outcome, patch, improver call and the raw run of every benchmark task |
| `harness/` (this repository) | The overlay evolve tunes: `config.json`, `steering.json`, `proposer.md` |
| `bench/` (this repository) | The benchmark: briefs, seeds and hidden checks |
| `node-rules.md` (this repository) | The rules every node gets in place of your personal instruction files |

## Troubleshooting

| You see | Do this |
| --- | --- |
| `Paused: ... usage limit` | Every account for a role is out of usage, or `fallback` is `pause`. Run `dc resume <run>` after a limit resets, or add an account |
| `X hit its usage limit, so Y takes its ... work` | Expected. The run continues on Y; the report's Crew table shows it |
| `Warning: A and B share a login` | Sign B in to its own account in its config folder, or drop one entry |
| `no account can take ... work` | Every account is restricted away from that role. Widen `roles` on one account |
| An account is ranked wrong | Set its `plan`, or its `weight`, and check with `dc accounts` |
| `Skipped ...: budget` | `dc resume <run> -BudgetUsd <more>` |
| A unit `held` because the builder disputes a check | A test is probably wrong. Read the reason, then fix the test yourself or rerun with a clearer brief |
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
- Codex still reads your `~/.codex/AGENTS.md` and Devin its `~/.config/devin/AGENTS.md`; devcrew's rules lead each prompt and take precedence.
- A Devin builder runs in Devin's `smart` mode: edits are approved and commands pass Devin's own safety check, not devcrew's allow and deny rules. A command account likewise runs under its CLI's permissions. The scope check and the gate still judge every diff.
- Devin and command accounts report no cost or tokens, so the budget does not count them.
- Role strengths and plan tiers are starting points, not measurements. Adjust with `weight`, `roles` and `plan`.
- Ten-account runs are covered by the end-to-end tests with faked agents; real runs have used Codex, two Claude logins and Devin together.
- Evolve is expensive: every candidate costs several full devcrew runs. Six benchmark tasks are a small sample, one run per task is noisy (use `--repeats`), and a gain on six small briefs may not carry to large codebases. The held-out check guards against the worst of it, not all of it.
- Hidden checks are kept from the improver and from every run's agents by being absent from what they are given (the candidate checkout leaves `bench/` out, checks are copied in only after a run, and patches are scanned for benchmark text). That is not a sandbox: an agent that went looking on disk could find the repository's `bench/` folder. In the code tier, candidate code itself runs the benchmark.
- The Windows PowerShell path is the tested one. On macOS and Linux checks run under `sh -c` and the `node` entry point works, but they have seen less use.
- Tested end to end on small projects (CLIs, a SQLite migration, a CSV converter), not yet on large existing codebases.

## Development

```powershell
npm test
```

The end-to-end tests build a small CLI in temporary repositories with real git, worktrees, checks, gate, merges, learning, rollback detection and ship. They also crash and resume a run, cap one by budget and reopen it with more, pause one on a usage limit, replan a unit that keeps failing, keep a unit merged when its integration correction fails, send findings about the checks back to the test writer, route a correction the worker refuses to the test writer, keep integration fixes away from hard-lane files, drop a stale integration fix on resume, hand Codex's and Pro's nodes to Max when they hit their limits, and run one brief on ten accounts of four providers (roles by strength and plan, a limit that falls through, reviews kept off the builders' provider). Only the model calls are faked. `test/accounts.test.mjs` covers ranking, detection on a fake home folder, roster validation, reset-time parsing, the crew's fallback, spreading and pinning, schema checks on text answers, and a command account run against a real stand-in CLI. `test/evolve.test.mjs` runs whole campaigns on a throwaway devcrew repository with real git worktrees: a helpful change survives and is promoted, a change to the gate and a change naming a task are discarded, a regression stops at screening, the improver never sees `bench/`, a usage limit pauses and resumes without rescoring, and the budget stops new work. It also covers clade counts, Thompson selection, the floor, the modes, overlay bounds and the shipped benchmark.

| File | Role |
| --- | --- |
| `devcrew.ps1` | PowerShell entry point and the manual session modes |
| `src/cli.mjs` | Command parsing for `new`, `resume`, `trace`, `ship`, `drop`, `runs`, `accounts` |
| `src/evolve.mjs` | The self-improvement loop: archive, parent selection, validation, screening, scoring, verdicts, Pareto pick, held-out check, promotion |
| `src/bench.mjs` | Benchmark loading, one scored devcrew run per task, leak terms |
| `src/overlay.mjs` | Loads `harness/` with strict bounds and adds per-node guidance to prompts |
| `src/accounts.mjs` | Roster, provider strengths, plan tiers, ranking, builder pool, detection, usage memory |
| `src/crew.mjs` | Turns a role request into a call on one account: picking, spreading, pinning, independence, limit fallthrough |
| `src/run.mjs` | The pipeline: nodes, unit loop, integration, report, ship, drop, resume |
| `src/harness.mjs` | Adapters for Codex, Claude, Devin and command accounts, metering, trace, node rules, offline environment |
| `src/prompts.mjs`, `src/schemas.mjs` | Every node's prompt and strict answer schema, and the schema check for text answers |
| `src/graph.mjs` | Plan validator, cut checks, scheduler |
| `src/gate.mjs` | Lane decisions and the return envelope |
| `src/checks.mjs` | Check runner, scope check, wrong-reason classifier, allow and deny rules |
| `src/trajectory.mjs` | Attempt history: diff size, scope violations, repeated failures |
| `src/memory.mjs` | Constraints and rollback history |
| `src/budget.mjs`, `src/codexUsage.mjs` | Spend caps and Codex subagent metering |
| `src/report.mjs` | `dc trace` summary |
| `src/git.mjs`, `src/glob.mjs`, `src/config.mjs`, `src/util.mjs` | Git helpers, ownership globs, defaults, utilities |
| `node-rules.md` | Rules every node gets (part of the overlay evolve may change) |
| `harness/`, `bench/` | The evolve overlay and the benchmark |

## License

MIT. Copyright teddycitrus.
