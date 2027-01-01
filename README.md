<a id="readme-top"></a>

<!-- PROJECT SHIELDS -->
<div align="center">

[![Contributors][contributors-shield]][contributors-url]
[![Forks][forks-shield]][forks-url]
[![Stargazers][stars-shield]][stars-url]
[![Issues][issues-shield]][issues-url]
[![MIT License][license-shield]][license-url]

</div>

<!-- PROJECT LOGO -->
<br />
<div align="center">
  <h3 align="center">devcrew</h3>

  <p align="center">
    Runs up to ten coding-agent accounts on one brief as a verified graph of units.
    <br />
    <a href="https://github.com/teddycitrus/devcrew"><strong>Explore the docs »</strong></a>
    <br />
    <br />
    <a href="https://github.com/teddycitrus/devcrew/issues/new?labels=bug">Report Bug</a>
    &middot;
    <a href="https://github.com/teddycitrus/devcrew/issues/new?labels=enhancement">Request Feature</a>
  </p>
</div>

<!-- TABLE OF CONTENTS -->
<details>
  <summary>Table of Contents</summary>
  <ol>
    <li>
      <a href="#about-the-project">About The Project</a>
      <ul>
        <li><a href="#how-it-works">How It Works</a></li>
        <li><a href="#built-with">Built With</a></li>
      </ul>
    </li>
    <li><a href="#architecture">Architecture</a></li>
    <li>
      <a href="#getting-started">Getting Started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
        <li><a href="#first-run">First Run</a></li>
      </ul>
    </li>
    <li>
      <a href="#usage">Usage</a>
      <ul>
        <li><a href="#commands">Commands</a></li>
        <li><a href="#run-and-unit-statuses">Run and Unit Statuses</a></li>
        <li><a href="#writing-a-brief">Writing a Brief</a></li>
        <li><a href="#what-happens-during-a-run">What Happens During a Run</a></li>
        <li><a href="#lanes-and-what-you-do-by-hand">Lanes and What You Do by Hand</a></li>
        <li><a href="#reading-the-report">Reading the Report</a></li>
        <li><a href="#shipping-dropping-and-resuming">Shipping, Dropping and Resuming</a></li>
        <li><a href="#manual-sessions">Manual Sessions</a></li>
      </ul>
    </li>
    <li>
      <a href="#accounts">Accounts</a>
      <ul>
        <li><a href="#detecting-your-logins">Detecting Your Logins</a></li>
        <li><a href="#the-accounts-file">The Accounts File</a></li>
        <li><a href="#how-roles-are-assigned">How Roles Are Assigned</a></li>
        <li><a href="#models">Models</a></li>
        <li><a href="#usage-windows">Usage Windows</a></li>
        <li><a href="#measured-strengths">Measured Strengths</a></li>
        <li><a href="#calibration">Calibration</a></li>
        <li><a href="#other-clis">Other CLIs</a></li>
      </ul>
    </li>
    <li>
      <a href="#self-improvement">Self-Improvement</a>
      <ul>
        <li><a href="#one-generation">One Generation</a></li>
        <li><a href="#choosing-and-promoting">Choosing and Promoting</a></li>
        <li><a href="#the-benchmark">The Benchmark</a></li>
        <li><a href="#options">Options</a></li>
      </ul>
    </li>
    <li>
      <a href="#configuration">Configuration</a>
      <ul>
        <li><a href="#nodes">Nodes</a></li>
        <li><a href="#environment-variables">Environment Variables</a></li>
      </ul>
    </li>
    <li><a href="#files-and-data">Files and Data</a></li>
    <li><a href="#troubleshooting">Troubleshooting</a></li>
    <li><a href="#limitations">Limitations</a></li>
    <li><a href="#development">Development</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#contact">Contact</a></li>
  </ol>
</details>

<!-- ABOUT THE PROJECT -->
## About The Project

One brief in, one verified change out. devcrew runs up to ten coding-agent accounts (Codex, Claude, Devin, or any CLI you point it at) on a single brief as a graph of small units, and decides which account plans, tests, builds and reviews from what each provider is good at, the plan behind each login and how much usage it has left. Each unit loops until a program says its checks are green, a gate decides what merges by how hard a mistake would be to undo, failures go back to the one unit that caused them, and fixes become rules for the next run. You approve one thing: shipping.

```powershell
dc new "a Python CLI double.py that prints twice an integer argument, exits 2 with a usage line on bad input"
```

### How It Works

- **Checks before code.** Every requirement becomes a command that exits 0 or not. Tests are written and committed before any worker starts, and each must fail first for the right reason (the feature is missing, not a broken test).
- **Units, not one big prompt.** The splitter cuts the brief into units by blast radius. Units with no shared output run in parallel, each in its own git worktree.
- **A gate, not a vibe check.** A unit merges only on evidence read in a fixed order: checks, scope, trajectory, rollback history, then a model's review.
- **Lanes by cost of a mistake.** `contained` merges on green checks, `wide` also needs a clean trajectory and a review, `hard` (migrations, data deletion, credentials, money) never runs automatically.
- **Corrections go to their source.** A failure returns only its unit, with an envelope saying what failed and why. Findings about the tests go to the test writer, because no worker may edit tests.
- **Learning.** Fixes become constraints in `.devcrew/constraints.md`, read by the spec and the splitter on later runs.
- **One approval.** Nothing reaches your branch until you run `ship`, which squashes the run into one commit.
- **One crew from many accounts.** Every step asks for a role, and the crew hands it to the best account for that role that still has usage. Each account runs the model its plan does best at that role (the most capable model for planning on a top plan, the main model for building and for a Claude account's integration review and plan split, the everyday model for notes), reads how much of its usage windows it has used from the provider and steps down or steps aside before it runs out, and is ranked partly on how it has actually done each role in your runs. Builders run in parallel across accounts, tests and reviews come from a different provider than the builders where possible, and an account that hits its limit hands its work to the next one.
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

### Built With

* [![Node.js][Node.js-badge]][Node-url]
* [![JavaScript][JavaScript-badge]][JavaScript-url]
* [![PowerShell][PowerShell-badge]][PowerShell-url]
* [![Git][Git-badge]][Git-url]

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- ARCHITECTURE -->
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
    INT -.->|"in-scope findings to owning unit"| W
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
    USAGE[("usage.json<br/>windows, resets, refused models")] -.->|"headroom, recent limits"| RANK
    RUNS[("Traces of your runs")] -.->|"measured strengths"| RANK
    CAL[("calibration.json<br/>from dc calibrate")] -.->|"calibrated strengths"| RANK
    RANK -->|"best first"| CREW
    USAGE -.->|"step down near a limit"| MODEL["Model choice<br/><sub>plan, role, headroom</sub>"]
    MODEL -->|"model per call"| CREW
    CREW -->|"read-only or workspace-write"| CX["Codex adapter<br/><sub>native schema</sub>"]
    CREW -->|"tools, allow and deny rules"| CL["Claude adapter<br/><sub>native schema, resume</sub>"]
    CREW -->|"auto or smart mode"| DV["Devin adapter<br/><sub>JSON from text, validated</sub>"]
    CREW -->|"your argument template"| CMD["Command adapter<br/><sub>JSON from text, validated</sub>"]
    CX -.->|"limit or failure"| CREW
    CL -.->|"limit or failure"| CREW
    DV -.->|"limit or failure"| CREW
    CMD -.->|"limit or failure"| CREW
    CREW -.->|"reset time, windows, refused models"| USAGE
    BUDGET["Budget<br/><sub>usagePercent, usagePoints</sub>"] -.->|"account past its cap: out of the run"| CREW
    USAGE -.->|"windows now and at run start"| BUDGET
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
3. **Harness.** `src/crew.mjs` picks the account for each call and translates the node's access (none, web, read or write) into that provider's flags; `src/harness.mjs` has one adapter per provider. It spawns the real CLI binaries (no `.cmd` shims), points each account at its own login (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), sets effort per node instead of using the global setting, uses `--strict-mcp-config` to skip MCP servers, retries once, enforces timeouts, parses structured output (Codex and Claude enforce the schema; for Devin and command accounts the harness pulls the last JSON object out of the output, checks it against the schema and sends the problems back once), meters Claude cost and tokens and Codex tokens (including subagents Codex spawns, read from its session files, and failed attempts), and appends every step to `trace.jsonl`. Claude builders get `--permission-mode acceptEdits` plus allow rules derived from their own check commands (`Bash(python:*)`, `PowerShell(python:*)`), never a global bypass; git, shells, delete commands and installers are never allowed, and deny rules block the install subcommands of allowed tools under any spelling of the tool (`python -m pip`, `.venv\Scripts\python -m pip`, `npm install`, `npx --yes` and similar). That guards the common paths; it is not a sandbox, since an allowed interpreter can still spawn a process. So the worker prompt also forbids installs, and every agent runs with pip, uv, npm, yarn, bun, cargo and go set to offline, which leaves an install that slips past the rules no index to fetch from. A Claude node with shell access is told its allowed commands and that chained commands are refused, so it does not spend turns on refusals. Interpreter and tool caches (`__pycache__`, `*.pyc`, `node_modules` and similar) go in the repository's local `.git/info/exclude`, so no harness commit picks them up. Caches the project already tracks (a committed `__pycache__`) cannot be excluded that way, and running the checks rewrites them, so before each harness commit they go back to their committed bytes unless the unit owns them. Without that, the test writer's commit made a `.pyc` file a protected check and every unit that ran the checks was returned for changing a file it does not own; `dc evolve` found this (campaign evo-20261130-190256-4d13), and on `todomigrate` it cut build attempts from 5 to 1 and the run from $7.01 to $3.05.
4. **Loop.** Inside each unit: the builder produces, code commits, code runs the unit's checks and a scope check, the gate decides. A red result goes back as an envelope (`UNIT`, `VERDICT`, `REASON`, `EVIDENCE`, `SCOPE`). The same failure twice, or three failed corrections, means the plan is the suspect, so the splitter replans that one unit (once).
5. **Graph.** The splitter cuts work by blast radius. The validator rejects edges that name nothing they consume, cycles, parallel units with overlapping files, units without checks or a lens, units that own tests, checks a headless worker could not run, automatic work waiting on the hard lane, plans where every unit owns whole folders or three or more units share one top-level folder, a check that runs the whole test suite (`npm test`, `unittest discover` and the like) while another unit's test files are in it and that unit does not finish first (run 20261130-170050-8311 held its queue unit for the README unit's tests this way), and parallel units with the same lens. The scheduler runs every unit whose inputs have merged, up to `maxParallel` at a time, and the splitter is told how many builder accounts are available so it cuts parallel units where the work truly separates.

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

1. Tests are written and committed before any worker starts. Every check must fail before work begins, and fail because the feature is missing. A check that fails because its command is missing, its framework is not installed, it collects no tests, or the test file has a syntax error goes back to the test writer, twice at most. So does a test file a unit's check runs that refers to a file which does not exist yet and which only a unit not finished before it writes (in run 20261129-040504-2b87 the parser unit's tests asserted on the CLI file the next unit wrote, so the parser was held and its work rebuilt). A missing package is asked about once in an interactive run (install it and press Enter to recheck); otherwise the test writer avoids it and the report lists that as an assumption.
2. Workers cannot change tests; a diff that touches them fails the scope check. A file the test writer wrote leaves every unit's owned files, so no brief lists a file as both changeable and protected.
3. A check is green only when its command exits 0. The cut validator rejects a unit check that is not one plain command (no `;`, `|`, `&&`, `$`, `@(` or braces), since the Claude CLI refuses such commands from a headless worker. On Windows a check that is a `node` or `python` command with plain arguments starts that program directly, which skips about half a second of PowerShell start-up and gives the same result; every other check runs in PowerShell. In PowerShell a check that reads `$LASTEXITCODE` or has an `exit` statement decides its own result, as under `sh -c`; any other check fails on its last native command's nonzero exit code. A check that runs out of time before any work and again after it gets one run at three times the limit, and keeps that limit for the rest of the run if it finishes (after two such runs in vain it is taken to hang), so a slow suite is not held against the builder. A deterministic red check outranks a model's pass. A reviewer's pass needs evidence: from Codex or Claude, a command it ran that succeeded, read from its event log; from any other provider, every harness check green.
4. Gate evidence is read in order: checks, scope, trajectory, rollback history, then the model's review.
5. Lanes: `contained` merges on green checks and clean scope, unless similar units in this project were rolled back more than 25 percent of the time, in which case it needs a review. `wide` also needs a clean trajectory (fewer than 3 attempts, at most one scope violation, no repeated identical failure, diff within `maxDiffLines`), a rollback rate at or below 25 percent and a passing review, otherwise it is held. `hard` (migrations, data deletion, production writes, money, credentials) never runs. No other unit, integration fix, correction or replan may touch a hard-lane unit's files: the scope check fences them, and an integration finding that needs them is reported as waiting on you instead of being sent to a unit. A builder that disputes a red check is not asked to try it again: in all ten recorded cases up to 2026-12-02 the second attempt came back with the same red check. The unit is held on the first dispute (on the second when something other than a check returned it) and gets one more chance once the graph is done: its branch is merged onto the integrated build, its checks run there, and it stays merged only if its diff is in scope, every check is green and its lane's gate passes on that evidence (a wide unit is reviewed); otherwise the merge is undone. The units it blocked then run. In run 20261130-170050-8311 a finished unit held this way was rebuilt by an integration fix unit instead. A dispute still open after that is about the check itself, so it goes to the test writer with the request and the acceptance criteria. The writer works in a scratch copy of the integrated build with the disputed units merged in, so it can read the code and see the check fail; only its changes to tests and to files no unit owns are brought back, and a builder's own edit to a check is put back first. The writer fixes a check that contradicts itself or the request and leaves a correct one alone. If any check changes, each held unit gets one more try on the new checks. In run 20261202-080819-f4d2 a test that expected a lone CR in the output, and also asserted that no output contains a CR, held the only unit, and the task failed. A unit still held after the ruling goes back to its builder with the ruling and a fresh set of attempts. Each unit gets one ruling, and after it a dispute no longer holds the unit, so disputing is not a way out of the work.
6. A failure returns its unit only, never the batch, with a scope line that fences the fix. An integration finding that names only test files goes back to the test writer, since no worker may change tests; the next round reruns every check. A merged unit whose integration correction fails stays merged, because its code is already on the branch, and the report flags it for you. A unit that changes nothing for its integration finding is saying the fix conflicts with checks it may not edit, so that finding goes to the test writer with the worker's reason instead of back to the unit.
7. Every review finding, of one unit or of the merged build, names its basis: an acceptance criterion, a statement in the request, a project constraint or existing behavior, a defect on input the request covers, or `beyond` (overflow, huge or adversarial inputs, precision limits, formats nobody asked for). A `beyond` finding is never sent back for fixing; it goes to the report's optional polish, and a `fix` verdict with only such findings counts as a pass, which still needs a command that succeeded. So a later round cannot reopen correct work over edge cases outside the request. A unit review that returns work on a `beyond` basis counts as a pass the same way: run 20261130-145123-74cf returned a finished unit over an id of more than 4300 digits, which cost a fix unit and two more review rounds.
8. Every verdict changes what runs next: a return gets a new envelope, a repeated failure stops the retries and replans, a hold waits for you.
9. Rollback history is per unit: a shipped unit counts as rolled back when its run was reverted or every file it changed is back to its pre-ship content. Similar past units (same lane, overlapping or same-folder ownership) are preferred over the lane as a whole.
10. Once a spend cap is reached (estimated Claude dollars, Codex tokens, all estimated dollars with Codex tokens priced in, or all tokens) no new unit, replan, correction, review or learning step starts; running units finish, and the report lists what was skipped. A usage cap acts per account instead: an account past `usagePercent` of any usage window, past its own `maxUsagePercent`, or `usagePoints` above where its windows stood when the run began takes no more work in the run, and a role left with no account pauses the run like a usage limit.
11. Every node's output is saved. `dc resume <run>` reuses finished nodes, keeps merged and held units, and reopens unfinished units in their worktrees with their sessions and envelopes. A run whose process died shows as `interrupted` in `dc runs`; a run whose process is still alive cannot be resumed a second time (`-Force` overrides). Resuming with a larger budget (`dc resume <run> -BudgetUsd 10`) reopens the units and steps the old budget skipped.
12. A provider usage limit is never retried and never counts as a verdict. The account is marked down for the rest of the run, its reset time (read from the provider's message, an hour when it gives none) goes to `usage.json`, and the next account ranked for that role takes the call with the same prompt, schema and access. A unit whose builder hits its limit moves to another builder with a self-contained brief instead of a session resume. Only when no account for a role has usage left, or `fallback` is `pause`, does the unit pause: nothing new starts, and the run stops with a message to resume once a limit resets. A limit remembered from an earlier run only sends that account to the back of the line, so a resume still tries it. Paid extra usage is the exception, since a Claude login with it turned on keeps answering past its plan and bills the card on file: the first `rate_limit_event` with `isUsingOverage` stops the call at once, the account is out until its window resets (in this run and the next), and an account known to have extra usage on is out of the run at 99 percent of a plan window instead of only going last. `extraUsage: "allow"` turns this off. A call that fails for a reason of the account's own (a refused tool call, no usable answer after its retry, a crash or timeout) moves to the next account for that role without marking a limit, and after a timeout the retry and the next account are told to continue from the files already in the worktree, that account goes last for that kind of node for the rest of the run, and each account is tried at most once per call. Resume reopens paused, skipped and blocked units and units held or failed only because an agent call or review step crashed. A worker attempt that finished before an interruption is judged again rather than redone. An unfinished integration fix is dropped on resume, because the integration review runs again and its findings decide what gets fixed. Merges into the integration branch run one at a time.
13. The only human step is `ship`. Shipping takes merged work only; held, failed, blocked and skipped units are listed in the report, and when any stayed out, the commit message names only the units that shipped.
14. Nodes ignore your personal instruction files. Claude nodes run with `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `--disable-slash-commands` (your personal skills and commands are about 5k tokens of every session's opening) and get [node-rules.md](node-rules.md) plus the project's own `CLAUDE.md` and `.claude/CLAUDE.md` as an appended system prompt; Codex nodes get node-rules.md at the top of the prompt, ahead of any `AGENTS.md`; Devin and command nodes get node-rules.md and the project's `CLAUDE.md` at the top of the prompt. So every account plans the same scope, and a rule written for interactive work (push when done, add a README section, install what is missing) never reaches a node. Your global files stay as they are. `globalInstructions: "keep"` turns all of this off.
15. The test writer may change checks after work has started, for a dispute or a review finding, and each such revision is checked in turn. On the tree as it was before any work, with the revised tests in place, every check that was red then must still be red. If one passes there, it would pass with none of the work done, so the revision is undone and the disputing unit stays held for you. A revision that stands is listed in the report, and the integration reviewer is told which test files changed.
16. Independence: the tester and the integration reviewer come from a different provider than the main builder, and a unit's review comes from a different account and, where possible, provider than the one that built it. A unit stays on the account that started it, so its session can resume. An account limited to some roles (`"roles": ["outsider"]`) is never used for anything else, not even as a fallback.

Hard limits, with the config key where one exists:

| Limit | Value | Set by |
| --- | --- | --- |
| Enabled accounts | 10 | Fixed |
| Units at once | about two per builder account, 2 to 8 | `maxParallel` |
| Attempts per unit, then replans | 3, then 1 | `unitAttempts`, `replansPerUnit` |
| Plan sent back by the validator | 2 times | `splitRetries` |
| Wrong-reason test repairs | 2 | Fixed |
| Correction rounds after the integration review | 2 | `integrationRounds` |
| Wide-lane diff before the trajectory is unclean | 600 lines | `maxDiffLines` |
| Rollback rate a lane tolerates | 25 percent | Fixed (`src/gate.mjs`) |
| Run budget | $25 estimated Claude spend, 4,000,000 Codex tokens; no cap on all spend, all tokens or usage windows | `budget` |
| Price of Codex tokens in the all-in figure | $1.50 per million | `codexUsdPerMTok` |
| Call timeouts | architect, tester, reviewer 25 min; builder 40; outsider, learner 15; improver 45; each check 10 | `timeoutMinutes` |
| Retries per agent call on the same account | 1 | Fixed |
| Reset time when a limit message names none | 1 hour | Fixed |
| Limit hits that lower an account's score | up to 3 in the last 24 hours, 15 percent each | Fixed |
| Project files listed to the architect | first 300 | Fixed |

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- GETTING STARTED -->
## Getting Started

### Prerequisites

- Windows with PowerShell 5.1 or later (the main target), or any OS with Node for the plain `node` entry point
- Node 20 or newer, and git
- At least one signed-in coding-agent CLI: the [Codex CLI](https://github.com/openai/codex) (`codex`), the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (`claude`), the Devin CLI (`devin`), or any CLI that can read a prompt from a file (see [Other CLIs](#other-clis)). Each extra login adds capacity; up to ten are used.
- Without an accounts file devcrew uses the default crew, which needs `codex`, `claude` signed in to the account that builds, and a second Claude config directory for the outsider at `~/.claude-2`. Run `dc accounts detect -Write` to use whatever you have instead.
- For `dc consulting` and `dc hackathon` only: a `claude2` command, which is `claude` with `CLAUDE_CONFIG_DIR` set to the Pro directory

devcrew has no npm dependencies.

### Installation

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

Open a new PowerShell window and run `dc -h`, then `dc accounts detect -Write` to save the logins devcrew finds (see [Accounts](#accounts)).

Without PowerShell, call the CLI directly, or run `npm link` in the clone to get a `devcrew` command (the `bin` entry in `package.json`):

```sh
node src/cli.mjs -h
node src/cli.mjs accounts detect --write
node src/cli.mjs new --folder my-app "a Python CLI double.py that prints twice an integer argument"
```

The PowerShell flags map onto the node flags: `-Folder` is `--folder`, `-BudgetUsd` is `--budget-usd`, `-BudgetCodexTokens` is `--budget-codex-tokens`, `-BudgetTotalUsd` is `--budget-total-usd`, `-BudgetTokens` is `--budget-tokens`, `-BudgetUsagePercent` is `--budget-usage-percent`, `-BudgetUsagePoints` is `--budget-usage-points`, `-Days` is `--days`, `-Force` is `--force`, `-Write` is `--write`, `-Generations` is `--generations`, `-Tier` is `--tier`, `-EvolveMode` is `--mode`, `-Promote` is `--promote`, and `-Accounts a,b` is `--accounts a,b`. Flags with no PowerShell name (`--minibatch`, `--repeats`, `--seed`, `--tasks`, `--split`, `--task`) pass through `dc` as written, for example `dc evolve --repeats 2`.

### First Run

```powershell
dc new -Folder C:\work\double "a Python CLI double.py that prints twice an integer argument, exits 2 with a usage line on bad input"
```

devcrew creates the folder, runs `git init` and an empty first commit, prints each step as it goes, and ends with the report and a ship question. The start looks like this with the default crew:

```text
Run 20261127-143007-bc02
Project: C:\work\double (base branch master)
Trace and handoffs: C:\Users\you\AppData\Local\DevCrew\runs\20261127-143007-bc02
Crew (default): architect Codex, tester Codex, reviewer Codex, builder Max, outsider Pro, learner Max, improver Max.
Codex is writing the spec.
```

A run like this takes about 5 minutes. It ends with `Ship devcrew/<run> into master as "<message>"? [y/N]`. Say `y` to commit the result onto the branch the run started from, or `N` and decide later with `dc ship <run>` or `dc drop <run>`.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- USAGE -->
## Usage

### Commands

| Command | Run it from | What it does |
| --- | --- | --- |
| `dc new "brief"` | The project folder | Starts a run on the current folder |
| `dc new -Folder <dir> ["brief"]` | Anywhere | Creates or uses `<dir>`; asks for the brief if you leave it out |
| `dc new -BudgetUsd 3 -BudgetCodexTokens 500000 "brief"` | The project folder | Starts a run with a spend cap |
| `dc new --folder <dir> "brief"` | Anywhere | The same through the node flag, which `dc` passes through |
| `dc new -BudgetTotalUsd 8 -BudgetUsagePercent 90 "brief"` | The project folder | Caps all estimated spend at $8 and keeps every account under 90 percent of each usage window |
| `dc new -BudgetUsagePoints 15 "brief"` | The project folder | Lets the run use at most 15 points of any account's usage window |
| `dc runs` | Anywhere | Lists the 15 most recent runs: id, status, title, project |
| `dc trace <run>` | Anywhere | Shows the path a run took: nodes and their times, gate decisions, attempts per unit, compactions, cost, permission denials |
| `dc resume <run>` | Anywhere | Continues a crashed, interrupted or paused run, reusing every finished node |
| `dc resume <run> -BudgetUsd 10` | Anywhere | Raises the cap and reopens the work the old cap skipped |
| `dc resume <run> -Force` | Anywhere | Resumes even though the run's recorded process looks alive |
| `dc ship <run>` | Anywhere; the run must be finished and the project on its base branch with no uncommitted changes | Squashes the run's merged work into one commit on your branch; refuses unless the review verdict is `pass`, every check is green on the merged build and no integration correction failed |
| `dc ship <run> -Force` | The same | Ships despite the review verdict or a failed integration correction |
| `dc drop <run>` | Anywhere | Deletes the run's branches and worktrees; the trace and report stay |
| `dc accounts` (or `dc accounts list`) | Anywhere, or the project folder to include its config | Lists every account, on or off, with each usage window and when it resets, and any login that is signed out, since when, with the command that signs it in again; then who takes each role, best first |
| `dc accounts -Folder <dir>` | Anywhere | The same for the project in `<dir>` |
| `dc accounts detect` | Anywhere | Finds signed-in Codex, Claude and Devin CLIs and reads each plan, never a token |
| `dc accounts detect -Write` | Anywhere | Adds what it found to your accounts file, keeping fields you set by hand |
| `dc accounts off codex` | Anywhere | Turns accounts off (comma-separated ids); runs skip them until `dc accounts on codex` |
| `dc accounts only max,devin` | Anywhere | Turns on just these accounts and the rest off |
| `dc accounts order builder devin,max` | Anywhere | Sets who goes first for a role; `all` sets every role, `auto` goes back to ranking by plan and strengths |
| `dc accounts why reviewer` | Anywhere, or the project folder to include its config | Shows the order for a role and the arithmetic behind each account's score, and says when your accounts file decides instead |
| `dc calibrate` | Anywhere | Measures each account as reviewer, tester and builder on work with known answers and ranks accounts on the results; see [Calibration](#calibration) |
| `dc calibrate --roles reviewer --accounts codex,max --repeats 3 --fresh` | Anywhere | Narrows the roles and accounts (`--cases calc` narrows the cases), does every job three times, and replaces earlier results as the new ones come in |
| `dc calibrate show` | Anywhere | Prints the last results |
| `dc new -Use max,devin "<brief>"` | The project folder | Uses only these accounts for this run, even ones turned off; `dc resume <run> -Use ...` changes it |
| `dc usage` | Anywhere | Spend per account over the last 7 days (runs, calls, Claude cost and tokens, Codex tokens, estimated total), real runs and benchmark runs apart, and each account's usage windows now |
| `dc usage -Days 30` | Anywhere | The same over 30 days |
| `dc budget` | The project folder | The budget a run there would use, and whether each key comes from the defaults, your settings or the project |
| `dc budget set usagePercent 90` | Anywhere | Sets a budget key for every project, in `<data root>\config.json`; `none` means no cap |
| `dc budget set usd 10 -Folder <dir>` | Anywhere | Sets it in that project's `.devcrew\config.json` instead |
| `dc budget clear usagePercent` | Anywhere | Removes a key you set, so the default applies again |
| `dc evolve -Generations 4 -BudgetUsd 40` | Anywhere | Starts a self-improvement campaign on devcrew itself; see [Self-improvement](#self-improvement) for every flag |
| `dc evolve status` | Anywhere | Lists campaigns: id, status, generation, best candidate |
| `dc evolve status <campaign>` | Anywhere | Prints a finished campaign's report, or an unfinished one's status |
| `dc evolve resume <campaign>` | Anywhere | Continues a campaign a usage limit or crash stopped |
| `dc evolve promote <campaign>` | Anywhere; the devcrew repository must be clean | Applies the best candidate to devcrew |
| `dc evolve promote <campaign> c0003` | Anywhere; the devcrew repository must be clean | Applies a named candidate instead |
| `dc evolve drop <campaign>` | Anywhere | Removes a campaign's branches and worktrees; its history stays |
| `dc bench` | Anywhere | Runs every benchmark task on this checkout's harness and prints the hidden-check results |
| `dc bench --split heldout --task semver -BudgetUsd 2 -Accounts max` | Anywhere | Narrows the tasks, caps each task's spend (default $3, or the task's own `budgetUsd`) and picks the accounts; `--tasks <dir>` uses another benchmark |
| `dc consulting` | The project folder | Opens three windows: Codex implements, Claude verifies, Pro checks public docs |
| `dc hackathon` | The project folder | Opens three windows: Codex builds the demo, Claude proves the riskiest idea, Pro researches or drafts the pitch |
| `dc -h` | Anywhere | Prints help |

`<run>` is the id printed at the start of a run and listed by `dc runs`, for example `20261127-143007-bc02` (date, time, four random hex digits). `<campaign>` is the id printed by `dc evolve` and listed by `dc evolve status`, for example `evo-20261128-061155-c9e9`; candidates are `c0000` (the starting harness), `c0001` and so on. `dc`, `dcrew` and `devc` all work in place of `devcrew`.

`dc runs` prints one line per run:

```text
20261127-143007-bc02  awaiting-approval  Double an integer CLI  C:\work\double
```

`dc trace <run>` prints the path the run took:

```text
Nodes (14 run, 0 reused from cache):
  01-spec                      41.2s
  02-acceptance                22.9s
  ...
Gate decisions:
  cli #1: return. python -m unittest tests.test_double failed
  cli #2: merge. Contained lane: checks green and diff in scope.
Attempts per unit: cli 2
Context compactions: 0
Permission denials: none
Estimated Claude spend: $0.6120. Codex tokens: 318402.
```

### Run and Unit Statuses

| Run status | Means | Next step |
| --- | --- | --- |
| `running` | The run's process is working on it | Wait |
| `interrupted` | Shown by `dc runs` for a running run whose process is gone | `dc resume <run>` |
| `failed` | An error stopped the run, or a usage limit paused it (the message says which) | `dc resume <run>`, or `dc drop <run>` |
| `awaiting-approval` | The report is written | `dc ship <run>` or `dc drop <run>` |
| `shipped` | Squashed onto your branch; branches and worktrees removed | None |
| `dropped` | Branches and worktrees removed without shipping | None |

| Unit status | Means |
| --- | --- |
| `merged` | On the integration branch; ships with the run |
| `held` | Stopped by the gate, a hard lane, or a disputed check; waits for you |
| `failed` | Used its attempts and its replan, or crashed |
| `replaced` | Replanned into new units, which take its place in the graph |
| `blocked` | Waits on a unit that failed, was held, blocked or skipped |
| `skipped` | Not started because the budget was reached or a limit paused the run |
| `paused` | Stopped by a usage limit |

A resume reopens `skipped`, `blocked` and `paused` units, and `held` or `failed` units whose agent call or review step crashed.

### Where a Run Can Start

The project must be the root of a git repository with no uncommitted changes, or an empty folder (devcrew runs `git init` there). A repository with no commits gets an empty first commit. devcrew never touches your working copy during a run: all work happens on the branch `devcrew/<run>`, per-unit branches `devcrew/<run>-<unit>`, and worktrees under `%LOCALAPPDATA%\DevCrew\runs\<run>\wt`. The only change it makes to your repository's files is adding cache patterns to `.git/info/exclude`. Your branch changes only when you ship.

### Writing a Brief

The brief is the only requirement source, so say what a program can check:

- Observable behavior: inputs, exact outputs, exit codes, files written.
- What counts as bad input and what happens then.
- The language, runtime and test framework, if you care which.
- What is out of scope.
- Anything that deletes or migrates data. devcrew puts that in the hard lane and leaves it to you.

Good: `a Python CLI double.py that prints twice an integer argument, exits 2 with a usage line on bad input`.
Weak: `make a cool number app`. It will run, but more of the result rests on assumptions.

### What Happens During a Run

devcrew first prints the crew (which account takes each role), any account that goes last because it hit a limit in an earlier run, any account that was signed out last time (with the command that signs it in again; the run still tries it), and any harness overlay entry it ignored. With two or more Claude accounts it warns when two of them are signed in to the same login.

1. **Spec.** The architect turns the brief into a checkable spec and a commit message.
2. **Acceptance.** The outsider writes acceptance criteria from the brief alone. If it finds gaps, an interactive run asks you once: answer in one line, or press Enter to treat them as assumptions.
3. **Split.** The architect cuts the work into units with lanes, owned files, checks and dependencies. The validator sends a bad plan back, up to twice.
4. **Checks first.** The tester writes failing tests while the outsider designs QA scenarios. A test that fails for the wrong reason goes back to the test writer. If a test needs a package you do not have, an interactive run asks once: install it and press Enter, or type `replace` and the test writer avoids it.
5. **Builders.** Each ready unit goes to the least-loaded builder account and runs in its own worktree; `maxParallel` defaults to about two per builder account. Each unit gets up to 3 attempts, then one replan.
6. **Integration.** Every check runs on the merged build, then the reviewer tests and reviews it. Findings go back to the units that own them, or to the test writer, for up to 2 rounds.
7. **Final touches.** The outsider writes a walkthrough, and the learner turns accepted fixes into constraints for future runs.
8. **Report and ship.** The report prints, followed by a `Needs you:` line naming units that are held, failed, blocked, skipped or paused, or whose integration correction failed, and a warning when the review verdict is not pass. An interactive run then asks `Ship ... ? [y/N]`.

A run started without a terminal (from a script, CI or a background job) never asks: gaps become assumptions, a missing package means the test writer avoids it, and you ship with `dc ship <run>`, which needs `-Force` when the review did not pass or an integration correction failed.

### Lanes and What You Do by Hand

| Lane | Typical work | Merges when |
| --- | --- | --- |
| `contained` | A new file, a test, an isolated function | Checks are green and the diff stays in the unit's files |
| `wide` | A shared utility, a schema addition, anything many callers use | Also a clean trajectory, a rollback rate at or below 25 percent and a passing review |
| `hard` | Migrations, deleting data, production writes, credentials, money | Never. The unit is held and listed under "Waiting on hard-lane work" |

A held hard-lane unit is yours to do. Shipping takes the merged units only, so you can ship the rest and do the hard part by hand afterwards.

### Reading the Report

The report prints at the end of a run and is saved as `report.md` in the run folder. Its sections:

| Section | Tells you |
| --- | --- |
| Header | The run, its branch, the review verdict, estimated Claude spend and Codex tokens, all estimated spend and all tokens, and one row per unit (lane, status, the account that built it, attempts, diff lines, turns, cost, reason) |
| Crew | Each account that took calls: provider, models, calls, cost, tokens (Codex tokens for Codex, Claude tokens with cached input for Claude), and whether it hit its limit or reached its usage budget |
| Spend | The caps in force, and per account its usage windows at the start of the run and now, and the points they rose in this run |
| Verified summary | What the reviewer confirmed by running commands |
| Walkthrough | How to use the result, from the outsider |
| Verification by criterion | Each acceptance criterion as verified, failed or unverified, with how it was checked |
| Acceptance criteria not covered | Criteria nothing verified |
| Assumptions | Gaps nobody answered, and packages the tests had to avoid |
| Checks that fail for the wrong reason | Checks the test writer could not repair |
| Checks changed after work started | Test files the test writer revised for a dispute or a review finding, and why. Read these before shipping |
| Skipped | Work the budget stopped |
| Waiting on hard-lane work | Findings that need a held hard-lane unit |
| Optional polish | Reviewer suggestions that are not defects |
| New constraints | Rules learned for future runs |
| Diff | What shipping would change |

The review verdict is one of:

| Verdict | Means |
| --- | --- |
| `pass` | The reviewer found the requirements met, with evidence (rule 3 above) |
| `fix` | The reviewer found defects the correction rounds did not clear |
| `blocked` | A missing prerequisite kept the reviewer from verifying, or it said pass without evidence |
| `checks green, review skipped` or `checks red, review skipped` | The budget ran out before the integration review |
| `none` | The run never reached the integration review |

Ship when the verdict is **pass**. On anything else, read the failed rows first: `dc ship <run>` refuses until you add `-Force`.

### Shipping, Dropping and Resuming

- `dc ship <run>` needs a run in `awaiting-approval`, and the project on its base branch (the branch the run started from) with no uncommitted changes. It squashes the merged units into one commit with the spec's message, or `added <units>, left <units> unshipped` when some units stayed out, records the shipped units for future rollback rates, and removes the run's branches and worktrees. It does not push.
- `dc ship <run>` never asks. It refuses, and changes nothing, unless the review verdict is `pass`, every check is green on the merged build and no unit's integration correction failed. The refusal shows the verdict, the red checks, the units whose correction failed, and the command that overrides it: `dc ship <run> -Force` (`devcrew ship <run> --force`). The run must still be finished, and the project clean and on its base branch.
- At the end of an interactive run, answering `y` or `yes` to the ship question ships the run even when `dc ship <run>` would need `-Force`, because the warnings print before the question. Any other answer leaves the run in `awaiting-approval`.
- `dc drop <run>` removes the run's branches and worktrees and records the drop in the project's history. The run folder, trace and report stay. Use it for runs you do not want.
- `dc resume <run>` continues where the run stopped. Finished nodes are read back from disk, so nothing is paid for twice. Resuming a finished run only prints its report again, unless a larger budget reopens skipped work. A shipped or dropped run cannot be resumed.

### Manual Sessions

```powershell
cd C:\work\my-app
dc consulting
dc hackathon
```

`dc consulting` and `dc hackathon` open three PowerShell windows, one per CLI, each started with a role (`codex` with `developer_instructions`, `claude` and `claude2` with `--append-system-prompt`). They do not run the automatic pipeline; they are for working by hand with three agents. They always use the `codex`, `claude` and `claude2` commands, whatever your accounts file says, and stop if one is missing. The `claude2` window opens in `%LOCALAPPDATA%\DevCrew\research` rather than the project, so it never sees your source.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- ACCOUNTS -->
## Accounts

devcrew can use up to ten coding-agent logins at once, of any mix of providers. You list them once; every run ranks them per role and picks who plans, tests, builds, reviews and writes the outsider's documents.

### Detecting Your Logins

```powershell
dc accounts detect          # what is signed in on this machine
dc accounts detect -Write   # save it to your accounts file
dc accounts                 # who takes each role now
```

Detection reads only which plan a login has, never a token:

| Provider | Where it looks | Plan from |
| --- | --- | --- |
| Codex | `auth.json` in `CODEX_HOME`, else `~/.codex` | The ChatGPT plan claim in the login (plus, pro, business and so on), or `api` for an API key |
| Claude | Every `~/.claude` and `~/.claude-<name>` folder with a `.credentials.json` | The subscription type and rate-limit tier (pro, max, max20) |
| Devin | `%APPDATA%\devin\credentials.toml` | Not stored locally; set `plan` yourself. Detection sets `model` to `swe-2-1` |

Calls to Codex, Claude and Devin run on these logins only. Their environment drops `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY` and `CODEX_API_KEY`, since Claude Code prefers an API key to its login and a key left in the shell would move a run onto pay-as-you-go billing. Command accounts and the project's checks keep the full environment.

A provider counts only when its CLI is on PATH. Detected ids are `codex`, `devin`, and for Claude `max` for any Max plan, the plan name otherwise, or `claude` when the plan is unknown, with `-2`, `-3` added for repeats; a Claude folder other than `~/.claude` becomes `configDir`. It also names other agent CLIs it finds on PATH (opencode, cursor-agent, gemini, aider), which you can add as command accounts. A plan it cannot read shows as `unknown` and is ranked as a mid-tier plan until you set it.

```text
Found:
  codex      codex   plan plus
  max        claude  plan max
  pro        claude  plan pro, config ~\.claude-2
  devin      devin   plan unknown
A plan marked unknown cannot be read from its login. Set "plan" for it in the accounts file so it is ranked right.

Run devcrew accounts detect --write to save these to C:\Users\you\AppData\Local\DevCrew\accounts.json.
```

`-Write` merges into an existing file: an account matches by id, or by provider and folder, and only fields that are empty in your file are filled in. Then it prints the roster as `dc accounts` would.

### The Accounts File

The file is `%LOCALAPPDATA%\DevCrew\accounts.json` (`~/.devcrew/accounts.json` elsewhere, or `accounts.json` in `$DEVCREW_HOME`). The roster comes from the first of these that exists:

1. `accounts` (and optionally `roles`) in the project's `.devcrew/config.json`, which replaces the file for that project.
2. Your accounts file. A `roles` key in the project's config still overrides the file's order, role by role.
3. The default crew (Codex, Max, Pro at `~/.claude-2`). A project `roles` key overrides its order too. The default crew uses only the accounts each role names, with no fallback beyond them.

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
Accounts (C:\Users\you\AppData\Local\DevCrew\accounts.json):
  codex  codex    plan plus
  max    claude   plan max
  pro    claude   plan pro, only outsider, config C:\Users\you\.claude-2
  devin  devin    plan max

Roles, best first (model in brackets):
  architect  codex [gpt-6.2-astra], max [fable], devin
  tester     codex [gpt-6.2-astra], max [opus], devin
  reviewer   codex [gpt-6.2-astra], max [fable], devin
  builder    max [opus], devin  (up to 4 units at once)
  outsider   pro [sonnet], max [sonnet], codex [gpt-6-luna], devin
  learner    max [sonnet], codex [gpt-6-luna], devin
  improver   max [fable], codex [gpt-6.2-astra], devin

Measured in your recent runs (1.00x is the average for the role):
  codex  architect  1.04x  (15 of 16 good)
  max    builder    0.99x  (26 of 34 good)
```

An account still inside a limit window shows `limited until about <time>` on its line, and ranks lower. Once a provider has reported usage, the line shows it (`used 5h 2%, week 70%`), and a model the login refused shows as `cannot use <model>`. A role line lists up to four accounts, then `+N`.

A login that was signed out at its last call shows `signed out since <time>` under its account, with the command that signs it in again: PowerShell form on Windows, sh form elsewhere, with the account's `configDir` or `home` set. A command account says to sign in again with its own CLI, and an account that is turned off shows only the time. This does not change the account's rank; its next successful call clears it.

`roles` is optional, and may name any of `architect`, `tester`, `reviewer`, `builder`, `outsider`, `learner` and `improver`. Without it every role is ranked by score alone, which is the usual setup for many accounts.

| Field | Meaning |
| --- | --- |
| `id` | Short name used in `roles`, the trace and the report. Up to 40 letters, digits, `.`, `-`, `_`; unique. Defaults to the provider name |
| `provider` | Required: `codex`, `claude`, `devin` or `command` |
| `plan` | The plan behind the login; sets the account's tier (below) |
| `tier` | A number from 0 to 1 that replaces the plan's tier |
| `label` | Name in progress messages and the report. Defaults to the provider name, plus the id when they differ |
| `model` | Model passed to the CLI; leave it out for the CLI's default |
| `configDir` | Claude only: the `CLAUDE_CONFIG_DIR` of this login. Leave it out for `~/.claude`. `~` expands |
| `home` | Codex only: the `CODEX_HOME` of this login. Leave it out for `~/.codex`. `~` expands |
| `roles` | Restricts the account to these roles, also as a fallback. Use it for an account that must never see source |
| `weight` | Multiplies the account's scores (default 1). Raise it to favor an account, lower it to save one |
| `models` | A model per role (`{ "builder": "opus" }`), or per weight (`{ "heavy": "opus", "light": "haiku" }`), over the plan's choice; `false` lets the CLI pick. See [Models](#models) |
| `concurrency` | Units this account builds before the crew prefers a less busy builder (default 2, at least 1). Counts at most 2 toward `maxParallel: "auto"` |
| `enabled` | `false` keeps the entry but leaves it out; at most ten may be enabled. `dc accounts on`, `off` and `only` set it |
| `command`, `args` | Command accounts only; see [Other CLIs](#other-clis) |

A role list skips accounts that are turned off, and a list left with none falls back to ranking by strength. A roster that fails these rules (an unknown provider or role, a duplicate id, a role naming an account the file does not have, more than ten enabled, none enabled) stops the run with a message naming the problem.

### Choosing Accounts for Now

`dc accounts` shows every account with its usage and resets, and any login that is signed out, so you can see which plan is running low and which login needs you:

```text
Accounts (C:\Users\you\AppData\Local\DevCrew\accounts.json):
  on   codex  codex    plan plus
              usage: week 84% (resets Wed, Dec 2, 10:00 p.m.), as of Sat, Nov 28, 8:26 p.m.
  on   max    claude   plan max
              usage: 5h 85% (resets 1:00 p.m.), week 92% (resets 12:00 p.m.), as of 10:18 a.m.
  on   devin  devin    plan max
              usage: none reported yet
```

Then turn accounts off until they reset, or keep only the ones you want:

```powershell
dc accounts off codex              # runs skip Codex until you turn it back on
dc accounts only max,devin         # the same, naming who stays on
dc accounts on codex               # back on after its window resets
dc accounts order builder devin,max   # Devin builds first, Max second
dc accounts order all auto         # back to ranking every role by plan and strengths
dc new -Use max "Add a --json flag" # one run on Max alone, the file unchanged
```

Each command writes your accounts file (the default crew is written out first if you have none) and prints the new list. The settings keep the rest of each entry, so turning an account back on restores it as it was. At least one account stays on. A project whose `.devcrew/config.json` lists its own `accounts` ignores the file; the commands say so when run there. `-Use` is saved with the run, so a resume uses the same accounts unless you pass `-Use` again. Benchmark runs (`dc bench`, `dc evolve`) choose their accounts with `--accounts` instead.

### How Roles Are Assigned

Each provider starts with a guessed strength per role, 0 to 10. [Calibration](#calibration) replaces the guess for reviewer, tester and builder with what your own accounts did:

| Provider | Architect | Tester | Reviewer | Builder | Outsider | Learner | Improver |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Codex | 9 | 9 | 9 | 7 | 6 | 6 | 8 |
| Claude | 8 | 7 | 8 | 9 | 8 | 8 | 9 |
| Devin | 5 | 6 | 6 | 7 | 5 | 5 | 5 |
| Command | 4 | 4 | 4 | 4 | 4 | 4 | 3 |

The plan sets a tier from 0 to 1 (case and punctuation in the plan name are ignored). Claude: max20 1.0, max, max5, enterprise and api 0.9, team 0.8, pro 0.6, free 0.3. Codex: pro 1.0, enterprise and api 0.9, business, team and edu 0.8, plus 0.6, free 0.3. Devin: max and enterprise 0.9, teams and team 0.8, pro 0.7, core 0.5, free 0.4. Unknown plans, and every command account without a `tier`, count as 0.6.

1. Heavy roles (architect, tester, reviewer, builder, improver) score `strength x (0.5 + 0.5 x tier) x weight`, so a bigger plan does the expensive work.
2. Light roles (outsider, learner) score `strength x (1.2 - 0.6 x tier) x weight`, so a smaller plan writes the documents and premium usage is saved.
3. Where `dc calibrate` measured the account in the role, its calibrated strength replaces the one in the table. The score is multiplied by the account's [measured strength](#measured-strengths) for the role (0.7 to 1.3, 1 without data) and by its headroom: 1 while every usage window is at most 75 percent used, falling to 0.35 at 100 percent (see [Usage windows](#usage-windows)). An account at 97 percent or more of any window goes to the back of the line, like one at its limit.
4. Each limit hit in the last 24 hours lowers an account's scores by 15 percent, up to three hits.
5. Accounts named in `roles` for a role are its pool, in that order, and independence may reorder only within it; the other accounts `dc accounts` lists after them take the role only when every named one is down or limited.
6. Builders form a pool: the accounts named in `roles.builder`, or, without that list, every account scoring at least half the best builder. Each unit goes to the pool account with the most score per unit it is already building, so parallel units spread across accounts. Accounts outside the pool build only when the whole pool is out of usage.
7. `maxParallel: "auto"` runs up to two units per pool account, between 2 and 8 at once.

With ten mixed accounts and no `roles`, that puts the strongest Codex login on the spec and the cut, the strongest Claude login at the head of the builder pool, Codex on tests and review (a different provider than the builders), and the smallest Claude plan on acceptance criteria and the walkthrough.

### Models

Every call runs on a model the crew picks for that account and role, unless the account sets `model` (always that model) or `models` (per role, or `heavy` and `light`). The ladder per provider has four models: the most capable one, the main one for bulk work, the strong everyday one, and the light one.

| Provider | Most capable | Main | Everyday | Light |
| --- | --- | --- | --- | --- |
| Claude | `fable` | `opus` | `sonnet` | `sonnet` |
| Codex | The model its list calls "most capable", or the `model` in that login's `config.toml` | The everyday model, or the `config.toml` model | The model its list calls "go-to" | The model its list calls "fast and affordable" |

Claude names are Claude Code's aliases for the newest model of each family. Codex models come from `models_cache.json` in the login's `CODEX_HOME`, which the Codex CLI keeps for the models that login may use; hidden, legacy and retiring models are left out. Devin and command accounts run their CLI's default unless you set `model`.

| Plan tier | Architect, reviewer, improver | Builder, tester | Outsider, learner |
| --- | --- | --- | --- |
| 0.85 and up (Claude max, max20, enterprise, api; Codex pro, enterprise, api; Devin max) | Most capable | Main | Light |
| 0.5 to 0.85 (pro, plus, team, business, unknown) | Main | Main | Light |
| Below 0.5 (free) | Everyday | Everyday | Light |

One exception, found by `dc evolve`: a Claude account doing the integration review runs the main model where the table gives it the most capable one, unless `model` or `models.reviewer` (or `models.heavy`) is set. The review runs only after every check is green and judges by running commands. In campaign evo-20261129-100703-47fb this kept every hidden check passing and cut review cost to 0.41 of before and whole-run cost to 0.72 (0.73 on the held-out tasks).

A second, from campaign evo-20261129-225615-e9c2: split and replan, which cut an already written spec into units whose file ownership the gate checks, also run the main model on a Claude account, unless `model` or `models.architect` (or `models.heavy`) is set. The spec keeps the most capable model. Every hidden check still passed on all 13 tasks then; the plan stage cost 0.83 of before on search and 0.85 held out, and the whole run 0.97 over every task.

An account with any usage window at 80 percent or more steps down one rung (most capable to main, main to everyday), and heavy roles never go below the everyday model. A model a login refuses (Claude answers `model_not_found`, Codex says the model is not supported or available) is saved in `usage.json`, the same account retries at once on its next model, and later runs skip it. With nothing left, the CLI's default runs. The report's Crew table lists the models each account ran, and `dc accounts` shows each pick in brackets. Benchmark runs choose by plan alone, so `dc evolve` compares harnesses and not how full your usage windows were. For the same reason a benchmark run never moves work off the accounts it was given: an account at 97 percent of a window is out of the run, no account outside a role's list covers it, and a role left with no account pauses the run, which pauses the campaign until the window resets.

### Usage Windows

Both main providers report how much of each usage window an account has used, so the crew knows before a limit hits:

- Claude Code reports it with every call (devcrew runs it with `--output-format stream-json`, whose `rate_limit_event` lines give the 5-hour and weekly windows).
- Codex writes it into its session files. devcrew reads the session of each call, and when it loads the roster it reads the newest session of each Codex login, so your interactive Codex use counts too.

Add `"maxUsagePercent": 90` to an account to keep devcrew from taking it past 90 percent of any window, whatever the run's budget says; the lower of the two applies.

The numbers go to `usage.json` and lower an account's score past 75 percent, step its model down at 80 percent, and send it to the back of the line at 97 percent; when a call crosses that line during a run the crew says so and moves the next work elsewhere. A window that has reset no longer counts. A limit hit still works as before: the account is out for the run and its reset time is saved. A login that is gone or expired (`Failed to authenticate`, `OAuth session expired`, `Not logged in`, `401 Unauthorized` and the like) is treated the same way, except that no limit or reset time is saved, only when it was found signed out (`signedOutAt`), so the next run still tries the account in its normal place. A benchmark run never scores a run that failed this way: it pauses, and the campaign pauses with it, whatever the candidate's own harness made of the error, since the check reads the run's trace. Devin and command accounts report no windows, so only their limit hits count.

### Measured Strengths

The provider strengths above are a starting point. devcrew also reads the traces of your 60 most recent real runs (benchmark runs are left out) and counts, for each account and role:

| Role | A good outcome | A bad outcome |
| --- | --- | --- |
| builder | The gate merged a unit attempt | The gate returned it, unless the builder disputed the check that was red (see below) |
| architect | The validator accepted the plan | It sent the plan back |
| tester | The tests passed the "fails for the right reason" precheck | They failed it, or a dispute showed a check it wrote was wrong |
| every role | For reviewer, outsider, learner and improver, an answered call | A call that failed for the account's own reason (crash, refused tool call, no usable answer, timeout) and moved to another account |

A disputed check is settled before anyone is blamed for it. If the test writer then changes the check, the fault counts against the account that wrote it. If it keeps the check, the builder's returns count after all. If the unit merges once other units have, or nobody rules, they count against no one.

Usage limits and refused models never count. Each account's rate starts as eight outcomes at the role's average, so a few runs move it little, and its multiplier is that rate over the role's average, between 0.7 and 1.3. It compares accounts with each other: an account alone in a role stays at 1. `dc accounts` lists every multiplier backed by at least three outcomes. `measuredStrengths: false` in a project's config turns it off.

### Calibration

The strengths in the table are guesses, and your runs can test only some of them: an account that never gets a role builds no record in it, and a reviewer's record shows whether it answered, not whether it was right. `dc calibrate` gives every account the same work with known answers:

| Role | The work | What counts |
| --- | --- | --- |
| reviewer | Reviews a build with its planted bugs, and the correct build | Each bug a finding names, and passing the correct build. One finding counts for one bug. The rate is the mean of the two shares, so neither passing everything nor rejecting everything scores well |
| tester | Writes tests from the brief alone | Each planted bug its tests catch. Tests that reject the correct build, or pass before any work, count for nothing |
| builder | Builds from the brief | Each hidden check and each bug's probe that passes |

The cases are in `bench/calibration/`: three benchmark briefs (an expression calculator, a ledger CLI, and retries, keys and rate limits for a job queue), each with a correct build and five or six bugs. Every bug breaks a sentence of the brief, passes the tests the reviewer is told are green, and has a probe that fails with it and passes without it; `npm test` proves all of that. Calls use the prompts, models and effort of a real run.

1. An account's rate is compared only with accounts that did the same cases. Together they share out the average of their own guesses in proportion to their rates, so hard cases do not sink a measured account below one nobody measured, and an account measured alone keeps its guess.
2. The guess still counts as eight outcomes against the 17 to 33 a role measures.
3. Results belong to the model that did the work (for a top Claude plan that is the main model in all three roles). A new Codex model or another plan puts the account back on its guess until you calibrate again. Claude's names stand for the newest model of a family, so after a new Claude release run `dc calibrate --fresh` yourself.
4. An account that hits its usage limit stops there and keeps what it did; the next `dc calibrate` runs only what is missing, or what an edited case made out of date. A role counts once every job in it is done.
5. An unusable answer counts against the account. A crash or a timeout is left ungraded.
6. When a reviewer does not pass a correct build, its line says why; for tests that reject one, the suite is kept under `written` in that job's log folder. Read the reason before you trust the score: if it is right, the case is wrong. Fix the build and run `dc calibrate` again.

Results are in `<data root>\calibration.json`, the prompts and answers in `<data root>\calibration\<time>\`. The other roles have no answer to grade, so they keep the guess. Calibration changes scores, not your accounts file: a `roles` list still decides the order, tests and reviews still go to a different provider than the builder first, and the summary names an account that builds as well as your listed builders but is not one of them. `measuredStrengths: false` turns this off too.

### Several Logins of One Provider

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

`{prompt_file}` is `prompt.txt` in the node's run folder, and `{model}` is empty when the account sets no `model`. The access level each node asks for is in [Nodes](#nodes). Output that mentions a usage limit, `out of credits`, `insufficient credits` or a quota that is exceeded, reached or exhausted counts as a usage limit; a stderr line with `rejected a tool call` counts as a refused tool call. A command account reports no cost or tokens. It has no allow or deny rules from devcrew; what it may run is up to that CLI's own permissions.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- SELF-IMPROVEMENT -->
## Self-Improvement

`dc evolve` improves devcrew's own harness. An improver agent changes the harness, devcrew runs the changed version on a benchmark of briefs, checks it never saw decide each run, and only changes that help survive. The improver's own strategy is part of what it may change, so the loop can also get better at improving.

```powershell
dc evolve -Generations 4 -BudgetUsd 40       # search for a better harness
dc evolve status                             # campaigns and their best candidates
dc evolve status <campaign>                  # one campaign's report
dc evolve resume <campaign>                  # continue after a usage limit or crash
dc evolve promote <campaign>                 # apply the best candidate to this repository
dc evolve drop <campaign>                    # remove its branches and worktrees
dc bench                                     # score the current harness
```

Run it from a clone you can commit to: candidates are branches of this repository, and promoting moves its checked-out branch.

### Generation Sequence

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

### What It May Change

| Tier | Files | Checked by |
| --- | --- | --- |
| `overlay` (default) | Anything under `harness/`: `config.json` (bounded run settings), `steering.json` (guidance per node kind), `proposer.md` (the improver's strategy); and `node-rules.md` | Each file loads, every value is in range |
| `code` | The overlay, plus `src/prompts.mjs`, `src/run.mjs`, `src/crew.mjs`, `src/accounts.mjs`, `src/trajectory.mjs`, `src/memory.mjs`, `src/graph.mjs` | The above, every changed module parses, and `npm test` passes |

Never changed by a candidate, whatever the tier: the evolve loop, the benchmark runner and tasks, the overlay's bounds, the gate, the check runner, the harness adapters, the budget, config loading, the git helpers, the CLI and `devcrew.ps1`, the tests and `package.json`.

`harness/config.json` accepts only these keys; anything else, or a value out of range, is dropped with a warning at the start of every run:

| Key | Accepted values |
| --- | --- |
| `unitAttempts` | 1 to 5 |
| `replansPerUnit` | 0 to 2 |
| `splitRetries` | 0 to 3 |
| `integrationRounds` | 0 to 3 |
| `maxDiffLines` | 100 to 3000 |
| `maxParallel` | `"auto"` or 1 to 8 |
| `effort` | An object of node keys (see [Configuration](#configuration)), each `low`, `medium`, `high` or `xhigh` |

`harness/steering.json` maps a node kind (`spec`, `split`, `replan`, `tests`, `tests-fix`, `tests-revise`, `unit`, `unit-review`, `review`, `acceptance`, `scenarios`, `walkthrough`, `learn`) to guidance, as text or a list of lines of at most 4000 characters, appended to that node's prompt under "Harness guidance for this step". In both files, keys starting with `_` are comments. A project's own `.devcrew/config.json` still overrides the overlay.

```json
{
  "unitAttempts": 4,
  "effort": { "tests": "high" }
}
```

```json
{
  "spec": ["Turn every exit code the brief names into its own definition-of-done item."]
}
```

### One Generation

A campaign first scores its starting harness on every search task. When an earlier finished campaign already scored a candidate on every task, with no run falling through to another account and every account its runs used still in the benchmark roster, and nothing a run can see differs between that candidate's commit and the new start, its scores and raw runs are reused instead. "Nothing a run can see" means every changed line is in the tests, the README, `harness/proposer.md` or `src/evolve.mjs`, or is a blank or `//` comment line in a module; any other change, `node-rules.md` and the benchmark included, scores the start again. After a promotion and a docs or test commit, the next campaign spends its whole budget on new candidates.

1. **Pick a parent.** Each candidate's clade (itself and every candidate built from it) has a count of hidden-check successes and failures on the search tasks. A Thompson draw from each clade's Beta distribution picks the parent, with a temperature that rises each generation, so early generations explore and later ones build on lineages that keep producing better harnesses. This is the Huxley-Godel Machine's productivity estimate, not the parent's own score.
2. **Lay out the evidence.** A git worktree of the parent is checked out without `bench/`. Its `.evolve/` folder holds `INDEX.md` (every candidate's hypothesis, verdict, the tasks it fixed and broke, score and cost, where the cost went (mean dollars per task for plan, tests, build, unit review, review and docs, with review rounds, build attempts and gate returns), and a pass or fail grid per task, where `pass*` or `fail*` marks a run in which an account hit its limit and another account took its work), the full record of the parent's lineage, the frontier and the four latest candidates (intent, outcome, patch and the raw devcrew run of every benchmark task: trace, report, state and each node's request and answer), and in `real-runs/` the reports of your five most recent real runs (benchmark runs are left out). Raw runs, not summaries: Meta-Harness found summaries lose the detail that explains a failure.
3. **Propose one change.** The improver (the `improver` role, ranked from the devcrew repository's own roster, so Max then Codex with the default crew) runs with write access in the worktree, effort `effort.improve` and a 45 minute timeout. It gets the rules, `harness/proposer.md` and the evidence, and makes one falsifiable change tagged `capability` (a setting, a rule, a mechanism) or `steering` (guidance text). The first third of the generations (rounded up) asks for capability changes, the rest for steering or refinement. It answers with its kind, hypothesis, the evidence it read, the change, the tasks it expects to flip, and the risk. A usage limit on the improver pauses the campaign; any other failure discards the candidate.
4. **Validate.** Code discards the candidate if it changed a file outside its tier, changed nothing, exceeds 300 changed lines, names a benchmark task (as a whole word, so `wrapped` does not count for `wrap`), `bench/`, `hidden_test` or a line of a hidden check, leaves the overlay unloadable, breaks a module's syntax, or (code tier) fails `npm test`. The improver's checkout leaves `bench/` out, so the suite runs after the improver is done with the benchmark checked back out, and `bench/` is removed again before scoring. The reason goes into the history. A valid change is committed on the branch `evolve/<campaign>/<candidate>`.
5. **Screen.** The candidate runs on a small batch: the parent's failing search tasks plus one it passes, picked by a shuffle seeded with the campaign seed and the candidate, so candidates of a parent that passes everything are not all screened on the same tasks. It goes on only if its summed score beats the parent's on that batch, or ties it at least 10 percent cheaper in total and cheaper on every batch task, or ties it with the stages it named in `target_stages` at least 15 percent cheaper on every batch task and the batch total no more than 10 percent up. A candidate whose change shows only on some tasks (one repository shape, say) names them in `target_tasks`: they take all but one place in the batch and its cost is judged on them, while the remaining task must keep its score and come out no more than 25 percent dearer. After its full scoring, the candidate and the starting harness each run the named tasks until they have two runs there, since one run of a task with returns can swing by half.
6. **Score.** The rest of the search tasks run. Every task is a full devcrew run of the brief in a fresh temporary repository, with `DEVCREW_EVAL=1` and a 45 minute limit; afterwards the hidden checks are copied in and run against the run's integration branch, 5 minutes each. A task passes only if every hidden check is green and the run reached its report; a run that failed keeps half its check score and records the node that failed. A task run that fails for infrastructure reasons is retried once; one paused by a usage limit is not scored and pauses the campaign. Each benchmark run is dropped after scoring.
7. **Record.** Each task is labeled fixed, regressed, confounded, still failing or still passing against the parent, and the hypothesis gets a verdict: supported, refuted, mixed, cheaper or uncertain. A single unpredicted flip is uncertain, because one run per task is noisy (raise `--repeats` to vote over several). Cost is noisier still: the same harness on the same task has cost $1.07 and $1.68, or $2.47 and $1.30, in two campaigns. So `cheaper` is judged per task, never on the mean: over tasks both candidates ran with the same outcome and no account fallback, there must be at least four, the child must be cheaper on all but one in five of them, and the geometric mean of its cost ratios must be 0.85 or lower. A whole run varies too much to show a real cut in one stage (one candidate cut the test stage by 40 percent on both screened tasks while review noise made one total dearer), so the improver names the stages it expects to cut in `target_stages` before it is scored. Those stages alone then go through the same per-task test, and the whole run must still be cheaper on the whole (geometric mean ratio below 1), so a cut in one stage cannot hide a rise in another. `outcome.json` keeps both sets of ratios. Each result keeps which account answered each node and any fallbacks from its trace. A node other than a build that answered on an account other than its role's first one counts as a fallback too, whatever moved it, so a run done partly on another account never passes as the harness's own result. A flip where either run fell through to another account is confounded: it counts as neither fixed nor regressed for the verdict.

### Choosing and Promoting

- The Pareto frontier is every fully scored candidate no other candidate beats on both score (mean share of hidden checks passed) and cost (estimated dollars per task, Codex tokens priced at $1.50 per million).
- Candidates scoring below the starting harness are dropped (the floor), and so is any candidate that only ties it on score without being cheaper per task by the same test as the `cheaper` verdict; a lower mean cost alone never qualifies. Among the rest, `--mode` picks the one closest to the ideal point with weights on score and cost: `heavy` 2 to 1 (the default), `balanced` 1 to 1, `lite` 1 to 2.
- The pick and the starting harness then run on the held-out tasks, which no selection step has seen. The pick is promotable only if it beats the start on search (a higher score, or cheaper per task as above) and does at least as well held out; a pick that wins on whole-run cost must also be cheaper on the held-out tasks (geometric mean ratio below 1). A targeted fix wins on cost when every task it named costs at most 0.75 of the starting harness, averaged over two runs a side, with no loss of score, and the search tasks it did not name stay level (geometric mean ratio at most 1.05 over at least four); held out it must keep its score and cost no more than 10 percent more. One that won on its named stages must have those stages cheaper held out, the whole run no more than 10 percent dearer held out (four whole runs are mostly noise, the same allowance screening gives), and the whole run cheaper over the search and held-out tasks together. The report shows all three ratios.
- One run of a task is one draw, so a task where the pick and the starting harness disagree is run again until each side has three runs, and the majority settles it. A higher score on search counts as a win only once every such task is settled; the reruns must leave the held-out check its budget, and a win too dear to settle is not promotable. Held out, only a task the pick did worse on runs again, for two tasks at most, even past the budget. A run that fell through to another account is never settled by reruns. The report lists the passes on each side. In campaign evo-20261202-081425-3761 one unlucky held-out run turned down a candidate that two reruns by hand both passed.
- `dc evolve promote <campaign>` fast-forwards this repository to the candidate, or cherry-picks its lineage when the repository has moved on, and never pushes. It refuses `c0000`, a dirty repository, and a lineage that does not apply cleanly. Start with `-Promote` to promote automatically when the pick qualifies.
- The budget stops new generations early enough to leave room for the held-out check: two runs per held-out task, at the mean cost of the runs so far. The held-out check always finishes once started, and a pick is promotable only when both it and the starting harness were scored on every held-out task.
- A usage limit during a campaign pauses it; `dc evolve resume <campaign>` continues without rerunning scored work. A candidate interrupted while the improver was working is proposed again; one interrupted while being scored finishes first.
- The campaign stops starting new task runs once its spend reaches `--budget-usd` or `--budget-codex-tokens`, then picks from what it scored.
- A campaign starts from the repository's last commit; uncommitted changes are noted and left out.

`dc evolve status` lists campaigns, newest first:

```text
evo-20261128-071417-37ce  running    gen 2/3  best -
evo-20261128-061155-c9e9  finished   gen 2/2  best c0002  promoted c0002
```

A campaign is `running`, `paused`, `failed`, `finished` or `dropped`. `dc evolve status <campaign>` prints the report of a finished one (starting harness and best candidate on search and held-out, the lineage, whether it is promotable) or one line for an unfinished one. Candidates in `INDEX.md` are `proposing`, `screening`, `evaluating`, `evaluated`, `rejected` (lost at screening) or `invalid` (discarded at validation, or the improver failed).

### The Benchmark

`bench/` holds eighteen tasks with no dependencies: thirteen for search (`slugify`, `wordfreq`, `roman`, `intervals`, `calc`, `ledger`, `csvsel`, `shopcodes`, `todomigrate`, `invoicer`, `jobqueue`, `stockroom`, `gridcalc`) and five held out (`tempconv`, `semver`, `wrap`, `logsum`, `eventstats`), in Python and Node, each in its own group so held-out tasks share nothing with search tasks. The first six are short single-function briefs. `calc` (an expression grammar with truncating division), `ledger` (a stateful CLI with exit codes and integer cents), `csvsel` (a CSV parser and a CLI over it, with byte-exact output) and `wrap` (greedy wrapping with paragraphs and split words) are harder and get a $5 cap each. Seven start from an existing codebase in `seed/` and change it, the way most real briefs do: `shopcodes` adds discount codes across a Node cart, receipt and CLI; `todomigrate` adds priorities and due dates to a Python to-do CLI with a new file format that must migrate old files without losing data, the seed's own test pins the list order the brief changes, and the seed tracks its `__pycache__` the way some real repositories do; `logsum` adds time, status and top-path reports to a Node log summarizer; `jobqueue` adds retries with backoff, per-key ordering, a start-rate limit and an idle promise to a Node job queue, checked against a fake clock for the exact moment each attempt starts; `eventstats` makes a quadratic Python statistics CLI handle 400,000 lines in under 10 seconds while printing exactly what it printed before (nearest-rank percentiles, case-sensitive status, the header rule), checked against the old code as an oracle, and adds a `--since` filter. `invoicer` is an audit instead: its README is an exact specification and the code breaks it in seven quiet places (rounding of negative halves, tax charged before the discount, the sign of small negative amounts, an exclusive report end date, the order of tied totals, and CSV quotes and line breaks), but the brief names none of them, so it fails a harness that fixes what it is told and does not check the rest. `stockroom` goes further: its brief gives only the symptoms staff report (stocktakes off at sites on local time, orders refused that the report shows as available, partial returns of pack products) for a Python stock CLI whose README is the specification. The causes sit in several modules: times compared as strings in both the sort and the `--at` cut-off, reservation expiry applied only in the report, and returns converted with the shipment's unit in both the ledger and the return limit. Fixing expiry exposes a further bug, an expired reservation named in `ship --ref` counted twice. Each partial fix still fails its check group. The current harness passes it, so it guards against a cheaper change that makes reviews less thorough rather than adding score signal. The same holds for `jobqueue` (passed after 4 build attempts and 2 returns), `eventstats` (passed first try) and `stockroom` (passed with 2 build attempts, $5.23). These seven get an $8 cap each, since review on a changed codebase costs more. `gridcalc` is the largest greenfield brief: a command-line spreadsheet from a two-page `SPEC.md` with a formula grammar, type coercion, error propagation, cycles, rounding on the shortest decimal, number display, and fill that rewrites references but not text literals, checked in ten groups (a 100,000-cell reference chain included). An independent implementation written from the spec alone passed all ten, so each check follows from the spec. The harness passed it too, in one unit and one build attempt for $7.51, so it guards cheaper harnesses (a lighter builder model, say) rather than adding score signal. It gets a $10 cap. Each of them has a hidden check that everything the seed did still works, and only that check passes on the untouched seed. Each has a precise brief, and hidden checks split into named groups for partial credit. Every hidden check passes against a reference solution written from its brief alone. Add a task by creating a folder:

```text
bench/<id>/task.json     { "id", "group"?, "split": "search" | "heldout", "brief", "checks": [{ "name", "command" }], "budgetUsd"? }
bench/<id>/seed/         optional starting files, committed before the run
bench/<id>/hidden/       copied in only after the run, never shown to an agent
```

`id`, `brief` and `checks` are required, `split` must be `search` or `heldout`, and `group` defaults to the id. A held-out task may not share a group with a search task. Each check command runs from the project root after `hidden/` is copied in. For example, `bench/roman/task.json`:

```json
{
  "id": "roman",
  "group": "numerals",
  "split": "search",
  "brief": "A Python module roman.py with to_roman(n) and from_roman(s). ...",
  "checks": [
    { "name": "roman encode", "command": "python -m unittest hidden_test_roman.Encode" },
    { "name": "roman decode", "command": "python -m unittest hidden_test_roman.Decode" },
    { "name": "roman rejects", "command": "python -m unittest hidden_test_roman.Rejects" }
  ]
}
```

`--tasks <dir>` points a campaign or `dc bench` at another benchmark. Benchmark runs write their own `.devcrew/config.json` into the temporary repository, so they use only the accounts in your `roles.builder` list (every enabled account when there is no such list; Max alone with the default crew), or the ones `--accounts` names. Builders get the whole list and every other role its first account, and account `roles` restrictions do not apply. In real campaign runs on Max and Devin, a task run cost $1.19 to $2.61 in estimated Claude spend, used no Codex tokens, and took 3 to 5 minutes. On the four harder tasks, one `dc bench` run each with the harness promoted from `evo-20261128-071417-37ce` passed every hidden check at $1.54 to $2.65 and 4 to 8 minutes per task.

`dc bench` prints one line per task and a total:

```text
roman (search)...
  pass: 3/3 hidden checks, $0.71, 342118 Codex tokens, 296s, run 20261128-101502-9a3c
1/1 tasks pass, mean score 1.00, $0.71 estimated.
```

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
| `--accounts` (`-Accounts`) | your `roles.builder` list, else every enabled account | Accounts benchmark runs may use, comma-separated. Builders get the whole list, every other role its first account, so a campaign does not spend your test, review and outsider accounts |
| `--seed` | 1 | Seed for parent selection |
| `--promote` (`-Promote`) | off | Promote the pick when it qualifies |
| `--wait-hours` | off | When a usage window pauses the campaign and resets within this many hours, wait for the reset and go on, so a campaign runs unattended through 5-hour windows. A lost login or a later reset (a weekly window, an account's `maxUsagePercent`) stays a pause. Also on `evolve resume` |

Flags without a PowerShell name pass through `dc` as written: `dc evolve -Generations 6 --minibatch 3 --repeats 2 -Accounts max,devin`.

Fixed in code: per-task spend is capped at $3 (`budgetUsd` in a task overrides it), a patch may change at most 300 lines, the improver reads the five latest real-run reports and what the three latest finished campaigns tried (each candidate's change, verdict and per-task stage costs against its parent, under "Earlier campaigns" in its INDEX.md, with their intent, outcome and patch files), and Codex tokens are priced at $1.50 per million for cost comparisons.

### Where the Design Comes From

- [Meta-Harness](https://arxiv.org/abs/2603.28052): the proposer reads the full history of earlier harnesses, with raw traces on a filesystem, rather than summaries; a Pareto frontier over accuracy and cost; held-out evaluation only at the end.
- [AutoSaddler](https://arxiv.org/abs/2608.23041): capability and steering patches, phased; a screening batch before a wider evaluation; fixed, regressed, still failing and still passing per task; patches that must be general.
- [Causal Improvement Graph](https://arxiv.org/abs/2610.05039): each change as a falsifiable hypothesis with its evidence, intervention and outcome, and verdicts kept per hypothesis.
- [Huxley-Godel Machine](https://arxiv.org/abs/2510.21614): parents chosen by clade productivity with Thompson sampling, so an improvement to the improver is judged by its descendants.
- [HarnessPro](https://arxiv.org/abs/2610.26770): a floor at the starting harness's score and a final pick by weighted distance over performance and cost, in lite, balanced and heavy modes.
- [A Self-Improving Coding Agent](https://arxiv.org/abs/2504.15228): a coding agent that edits its own code, scored by a utility that counts cost and time as well as benchmark score.
- [Darwin Godel Machine](https://arxiv.org/abs/2505.22954): an open archive of every candidate, and evaluation functions hidden from the agent, since visible ones were gamed.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONFIGURATION -->
## Configuration

Put overrides in `<project>/.devcrew/config.json`, or settings for every project in `<data root>\config.json` (`dc budget set` writes there). Every key is optional; nested objects merge with the defaults. Settings apply in this order, later ones winning: the defaults, the harness overlay in `harness/config.json`, your settings for every project, then the project's file. Benchmark runs skip your settings, so every candidate runs on the same ones. The budget flags on `dc new` override `budget` for that run, and the run keeps them on resume.

```json
{
  "maxParallel": 3,
  "budget": { "claudeUsd": 10, "codexTokens": 1000000, "usagePercent": 90 },
  "fallback": "pause",
  "effort": { "review": "xhigh", "builder": "medium" },
  "timeoutMinutes": { "builder": 60 }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `accounts` | none | This project's own account list, in place of your accounts file; see [Accounts](#accounts) |
| `roles` | none | Role order for this project, over the accounts file or the default crew |
| `maxParallel` | `"auto"` | Units that run at once; `"auto"` is about two per builder account, 2 to 8 |
| `unitAttempts` | `3` | Attempts per unit before a replan |
| `replansPerUnit` | `1` | Replans per unit |
| `splitRetries` | `2` | Times the validator may send a plan back |
| `integrationRounds` | `2` | Integration review rounds |
| `maxDiffLines` | `600` | A wide-lane diff larger than this is an unclean trajectory |
| `budget.claudeUsd` | `25` | Cap on estimated Claude spend; `null` means no cap |
| `budget.codexTokens` | `4000000` | Cap on Codex tokens; `null` means no cap |
| `budget.usd` | `null` | Cap on all estimated spend: Claude dollars plus Codex tokens at `codexUsdPerMTok` |
| `budget.tokens` | `null` | Cap on all tokens: Codex tokens plus every token Claude reports, cached input included |
| `budget.usagePercent` | `null` | No account goes past this percent of any usage window; an account's own `maxUsagePercent` can set it lower |
| `budget.usagePoints` | `null` | No account's usage window rises more than this many percentage points in one run, measured from where it stood when the run began (a resume measures from the same point) |
| `codexUsdPerMTok` | `1.5` | Dollars per million Codex tokens, for the all-in figures |
| `measuredStrengths` | `true` | Rank accounts on `dc calibrate` results and on how they did each role in your recent runs; `false` uses the provider strengths alone. See [Measured strengths](#measured-strengths) and [Calibration](#calibration) |
| `fallback` | `"next"` | On a usage limit or a failed call, the next account ranked for the role takes over; `"pause"` keeps work on its account, so a limit pauses the run until you resume and a failed call is not handed on |
| `extraUsage` | `"stop"` | A Claude login with paid extra usage turned on stops before it bills past its plan (see rule 12); `"allow"` lets runs spend it |
| `globalInstructions` | `"skip"` | Nodes run on node-rules.md and the project's CLAUDE.md, not your global CLAUDE.md; `"keep"` drops node-rules.md and lets each CLI load its usual instruction files |
| `effort` | medium for `spec`, `split`, `replan`, `tests`, `unitReview`, `outsider`, `learn`; high for `review`, `builder` and `improve` | Reasoning effort per node key (see [Nodes](#nodes)): `low`, `medium`, `high` or `xhigh`. Passed to Codex and Claude whichever account runs the node; Devin and command accounts ignore it |
| `timeoutMinutes` | architect, tester, reviewer 25; builder 40; outsider, learner 15; improver 45; check 10 | Timeouts per call by role, and per check, counted in time the computer was awake, so a machine that sleeps mid-call does not time it out on waking. A call that edits files is told its limit. One that times out is tried once more, then moves to the next account, and each of those continues from the files already there |

Settings from devcrew 2 still work and map onto roles: `codex.effort.*` sets the same node keys, `max.effort` sets `builder` and `learn`, `pro.effort` sets `outsider`, `timeoutMinutes.codex` sets architect, tester and reviewer, `timeoutMinutes.max` sets builder and learner, `timeoutMinutes.pro` sets outsider. `codexFallback: "pause"` pauses on any Codex account's limit, and `proFallback: "pause"` pauses on a limit during outsider work. Without an accounts file, `codex.model`, `max.model`, `pro.model` and `pro.configDir` configure the default crew; `codex.model` also applies to any Codex account without its own `model`. New keys win over these when both are set.

The dollar caps are in estimated API-equivalent dollars, as the Claude CLI reports them. On a subscription plan your real limit is the plan's usage window: `usagePercent` and `usagePoints` cap that directly, and the crew moves work between accounts as each one reaches its cap. A usage cap only knows what a provider reported, so an account that has not reported windows yet is measured from its first report in the run. Devin and command accounts report no spend or windows, so they never count toward the budget.

### Nodes

Every model call is one node. Its kind picks the role, the access it gets and its `effort` key; the kind is also the key for `harness/steering.json`.

| Node kind | Role | Access | Effort key |
| --- | --- | --- | --- |
| `spec`, `split`, `replan` | architect | read | `spec`, `split`, `replan` |
| `tests`, `tests-fix`, `tests-revise` | tester | write | `tests` |
| `unit` | builder | write | `builder` |
| `unit-review` | reviewer | read | `unitReview` |
| `review` | reviewer | write, in a scratch checkout | `review` |
| `acceptance` | outsider | web | `outsider` |
| `scenarios`, `walkthrough` | outsider | none | `outsider` |
| `learn` | learner | none | `learn` |
| `improve` | improver | write | `improve` |

Access maps onto each provider:

| Access | Codex | Claude | Devin | Command |
| --- | --- | --- | --- | --- |
| none | `--sandbox read-only` | `--tools ""` | `--permission-mode auto` | `args.none` |
| web | `--sandbox read-only` | `--tools WebSearch,WebFetch` | `--permission-mode auto` | `args.web` |
| read | `--sandbox read-only` | `--tools Read,Glob,Grep` | `--permission-mode auto` | `args.read` |
| write | `--sandbox workspace-write` | `--tools Read,Glob,Grep,Edit,Write,Bash` (plus PowerShell on Windows) for tests, units and review, all tools for the improver; `--permission-mode acceptEdits`, allow and deny rules from the checks | `--permission-mode smart` | `args.write` |

The short write list is from campaign evo-20261202-081425-3761: the CLI's default set (subagent, skill, scheduling, workflow and web tools with their listings) made every writing session open at about 37k tokens, and the short list opens at about 16k. It passed all 13 search tasks at 0.81 of the starting harness's cost, cheaper on 12.

### Environment Variables

| Variable | Effect |
| --- | --- |
| `DEVCREW_HOME` | Data root in place of `%LOCALAPPDATA%\DevCrew` (Windows) or `~/.devcrew` |
| `LOCALAPPDATA` | Base of the Windows data root, and of the manual sessions' research folder |
| `CODEX_HOME` | Where detection looks for the Codex login, and where Codex subagent sessions are read for metering |
| `APPDATA` | Where detection looks for the Devin login |
| `DEVCREW_EVAL` | `1` marks a run as a benchmark run, so evolve never reads it as a real run. Set by the benchmark runner |
| `DEVCREW_ALLOW_SLEEP` | `1` lets the computer idle into sleep during `new`, `resume`, `bench` and `evolve`. By default a helper holds the system's keep-awake request (`SetThreadExecutionState` on Windows, `caffeinate -i` on macOS, `systemd-inhibit` on Linux) until devcrew exits, because a laptop that idles into standby cuts the network and stalls every call in flight (run 20261201-195339-494b stood still for 49 minutes). Closing the lid still sleeps it |
| `DEVCREW_KEEP_DISPLAY` | `1` also keeps the display on, for machines whose idle standby starts when the screen turns off |

devcrew removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY` and `CODEX_API_KEY` from Codex, Claude and Devin calls, and sets these for the agents it starts: `CLAUDE_CONFIG_DIR` and `CODEX_HOME` per account, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` for Claude unless `globalInstructions` is `"keep"`, and offline switches for package managers (`PIP_NO_INDEX`, `UV_OFFLINE`, `npm_config_offline`, `YARN_ENABLE_OFFLINE_MODE`, `BUN_CONFIG_OFFLINE`, `CARGO_NET_OFFLINE`, `GOPROXY=off`).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- FILES AND DATA -->
## Files and Data

The data root is `%LOCALAPPDATA%\DevCrew` on Windows, `~/.devcrew` elsewhere, or `$DEVCREW_HOME`.

| Path | Holds |
| --- | --- |
| `<data root>\runs\<run>\` | One run: `state.json`, `trace.jsonl`, `plan.json`, `report.md`, `brief.txt`, `checks\` (the scripts of checks that ran in PowerShell), one folder per node with its prompt, answer and logs, and the worktrees in `wt\` (`_integration`, one per unit, `_review-<round>` while a review runs, `_ruling` while the test writer settles a dispute) |
| `<data root>\projects\<hash>\history.jsonl` | Ship and drop events per project, used for rollback rates. The hash is from the project's path |
| `<data root>\accounts.json` | Your accounts and role order |
| `<data root>\config.json` | Your settings for every project, under each project's own; `dc budget set` writes its `budget` |
| `<data root>\calibration.json`, `<data root>\calibration\<time>\` | What `dc calibrate` measured per account and role, and the prompts and answers of each time it ran |
| `<data root>\usage.json` | Per account: when it last hit its usage limit, when that limit resets, its hits in the last 7 days, the usage windows its provider last reported (`windows`, `windowsAt`), models its login refused (`unavailableModels`), and since when its login has been signed out (`signedOutAt`, removed by the next successful call) |
| `<data root>\evolve\<campaign>\` | One campaign: `state.json`, `INDEX.md`, `report.md`, `trace.jsonl` (the improver's calls), `wt\`, and per candidate in `candidates\<candidate>\` its `intent.json`, `outcome.json`, `patch.diff`, `improver\` call and, under `tasks\<task>\`, the task's `result.json`, logs and raw devcrew run in `run\` |
| `%LOCALAPPDATA%\DevCrew\research\` | Working folder of the `claude2` window in the manual sessions |
| `<project>\.devcrew\constraints.md` | Learned constraints; they ship with your code |
| `<project>\.devcrew\config.json` | Your configuration |
| `<project>\.git\info\exclude` | Cache patterns devcrew adds (`__pycache__/`, `*.py[cod]`, `.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/`, `.coverage`, `node_modules/`, `.DS_Store`) |
| `harness/` (this repository) | The overlay evolve tunes: `config.json`, `steering.json`, `proposer.md` |
| `bench/` (this repository) | The benchmark: briefs, seeds and hidden checks; `bench/calibration/` holds the cases of `dc calibrate` |
| `node-rules.md` (this repository) | The rules every node gets in place of your personal instruction files |

Node folders in a run are named by step: `01-spec`, `02-acceptance`, `03-split-<n>`, `04-tests`, `04-scenarios`, `04-tests-fix-<n>`, `unit-<unit>-<attempt>` and `unit-<unit>-<attempt>-review`, `replan-<unit>`, `05-review-<round>`, `05-tests-revise-<round>`, `05-tests-dispute-<round>`, `05-tests-dispute` and `05-tests-ruling-<n>` (disputes settled before the integration review), `06-walkthrough`, `06-learn`. Each holds `request.txt` and the provider's raw output: `events.jsonl`, `answer.json` and `schema.json` for Codex; `result.json` (Claude's stream-json output, which ends with the result) and `rules.md` for Claude; `prompt.txt` and `stdout.log` for Devin and command accounts; `handoff.txt` (the answer) for all but Codex; `stderr.log` for all. Finished steps a resume reuses (everything except unit attempts, reviews and test revisions) also have `output.json`.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- TROUBLESHOOTING -->
## Troubleshooting

| You see | Do this |
| --- | --- |
| `Paused: ... usage limit` | Every account for a role is out of usage, or `fallback` is `pause`. Run `dc resume <run>` after a limit resets, or add an account |
| `X hit its usage limit, so Y takes its ... work` | Expected. The run continues on Y; the report's Crew table shows it |
| `X is nearly out of usage (... percent of a window used), so other accounts go first` | Expected. X still takes work nothing else can; `dc accounts` shows its windows |
| `X cannot use <model>, so it retries on <model>` | Expected the first time. The refused model is saved in `usage.json`; delete it from `unavailableModels` there once your plan includes it |
| `Warning: A and B share a login` | Sign B in to its own account in its config folder, or drop one entry |
| `no account can take ... work` | Every account is restricted away from that role. Widen `roles` on one account |
| An account is ranked wrong | Set its `plan`, or its `weight`, and check with `dc accounts` |
| `Skipped ...: budget` | `dc resume <run> -BudgetUsd <more>` |
| A unit `held` because the builder disputes a check | The test writer could not settle it, or its revision was undone because the check would have passed with no work done. Read the reason, then fix the test yourself or rerun with a clearer brief |
| A unit `held` in the `hard` lane | Expected. Do that work by hand; ship the rest |
| Review verdict `fix` or `blocked` | Read "Verification by criterion", then ship with `dc ship <run> -Force` or drop the run |
| `Check out master first (you are on ...)` on ship | Switch the project to the base branch |
| `Run ... is failed. Finish it with devcrew resume ... first.` on ship | Only a finished run ships. Resume it, or drop it |
| `The project has uncommitted changes` | Commit or stash, then ship or start the run again |
| `... is not the root of a git repository` | Run devcrew from the repository root, or `git init` and commit your files first |
| `is still running in process N` | Wait for it, or add `-Force` if that process is not devcrew |
| A run shows `interrupted` in `dc runs` | Its process died. `dc resume <run>` |
| `The plan still fails validation` | The splitter could not cut the brief into valid units. Make the brief more concrete (files, behavior) and start a new run |
| `Harness overlay: ...; ignored.` at the start of a run | An entry in `harness/config.json` or `steering.json` is out of bounds. Fix or remove it |
| `The accounts list is empty`, `Two accounts share the id ...`, `Role ... names ..., which is not an enabled account` | Fix `accounts.json` (or the project's `accounts`), then check with `dc accounts` |
| `The benchmark run of ... paused` or `The improver could not run` | A usage limit: `dc evolve resume <campaign>` after it resets. A signed-out login: sign that CLI in again (for Claude, `claude` then `/login`), then resume |
| `... is signed out, so ... takes its ... work` during a run | The login expired. The sign-out is saved in `usage.json`, and `dc accounts` shows it with the command that signs the account in again. Run that before the next run, which still tries the account either way; its next successful call clears the sign-out |
| `The devcrew repository has uncommitted changes` on promote | Commit or stash in the devcrew clone, then promote |
| `... does not apply on top of the current devcrew commit` | The repository moved on in a way that conflicts. Start a new campaign from the current commit |
| `No run named ...` or `No evolve campaign named ...` | Check the id with `dc runs` or `dc evolve status` |

`dc trace <run>` shows where time and money went, and every node's prompt and answer are in the run folder.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- LIMITATIONS -->
## Limitations

- `dc ship <run>` does not ask. It refuses a run whose review verdict is not `pass`, that has a red check on the merged build or that has a failed integration correction, and `-Force` overrides all of them at once. Read the report before using it.
- A held hard-lane unit has no "mark done" command. Do the work by hand and commit it, or start a new run.
- A reviewer can mislabel a finding's basis. One labeled `defect` that is really beyond the request still gets a fix round, and one labeled `beyond` that is a real defect only reaches the report's optional polish.
- The check on revised tests catches one that no longer needs the work, not one that merely asks for less. Read "Checks changed after work started" in the report before shipping.
- The test writer can pin behavior that contradicts an acceptance criterion. The integration review catches it and sends it to the test writer, at the cost of a round.
- Install blocking (deny rules plus offline package managers) is not a sandbox. A package already in a local cache could still install.
- Codex still reads your `~/.codex/AGENTS.md` and Devin its `~/.config/devin/AGENTS.md`; devcrew's rules lead each prompt and take precedence.
- A Devin builder runs in Devin's `smart` mode: edits are approved and commands pass Devin's own safety check, not devcrew's allow and deny rules. A command account likewise runs under its CLI's permissions. The scope check and the gate still judge every diff.
- Devin and command accounts report no cost or tokens, so the budget does not count them.
- Provider strengths and plan tiers are starting points. Measured strengths adjust them from your runs, but only from four signals (gate merges, plan validation, test prechecks, settled disputes) plus call failures, within 0.7 to 1.3, and only once an account has a few runs in a role. `weight`, `roles` and `plan` still override.
- Calibration rests on three small programs and, without `--repeats`, one try at each job, so a gap of one or two bugs between accounts is noise. It grades reviewer, tester and builder only. A finding counts as naming a bug when its words match patterns kept with the case, which an unusual phrasing could miss.
- The model ladder names Claude's aliases and reads Codex's model list, but which model is best for a role is a judgment, not a measurement. Pin your own with `model` or `models`.
- Usage windows come from Claude and Codex only. Devin and command accounts still count only limit hits.
- Ten-account runs are covered by the end-to-end tests with faked agents; real runs have used Codex, two Claude logins and Devin together.
- Evolve is expensive: every candidate costs several full devcrew runs. Thirteen benchmark tasks are a small sample, one run per task is noisy (use `--repeats`), and a gain on small briefs and seeds may not carry to large codebases. The per-task cost test needs at least four like-for-like tasks, so a real cost saving smaller than about 15 percent will not register. The held-out check guards against the worst of it, not all of it.
- Hidden checks are kept from the improver and from every run's agents by being absent from what they are given (the candidate checkout leaves `bench/` out, checks are copied in only after a run, and patches are scanned for benchmark text). That is not a sandbox: an agent that went looking on disk could find the repository's `bench/` folder. In the code tier, candidate code itself runs the benchmark.
- The Windows PowerShell path is the tested one. On macOS and Linux checks run under `sh -c` and the `node` entry point works, but they have seen less use.
- Tested end to end on small projects (CLIs, a SQLite migration, a CSV converter), not yet on large existing codebases.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- DEVELOPMENT -->
## Development

```powershell
npm test
```

`npm test` runs `node --test` over `test/*.test.mjs`; temp folders the tests make are removed when each file finishes (set `DEVCREW_KEEP_TMP=1` to keep them). The end-to-end tests in `test/pipeline*.test.mjs` (their shared kit is `test/pipeline.mjs`; they are split over four files so they run side by side) build a small CLI in temporary repositories with real git, worktrees, checks, gate, merges, learning, rollback detection and ship. They also crash and resume a run, cap one by budget and reopen it with more, pause one on a usage limit, replan a unit that keeps failing, keep a unit merged when its integration correction fails, send findings about the checks back to the test writer, route a correction the worker refuses to the test writer, keep integration fixes away from hard-lane files, drop a stale integration fix on resume, hand Codex's and Pro's nodes to Max when they hit their limits, and run one brief on ten accounts of four providers (roles by strength and plan, a limit that falls through, reviews kept off the builders' provider). Only the model calls are faked. `test/accounts.test.mjs` covers ranking, detection on a fake home folder, roster validation, reset-time parsing, the crew's fallback, spreading and pinning, schema checks on text answers, and a command account run against a real stand-in CLI. `test/evolve.test.mjs` runs whole campaigns on a throwaway devcrew repository with real git worktrees: a helpful change survives and is promoted, a change to the gate and a change naming a task are discarded, a regression stops at screening, the improver never sees `bench/`, a usage limit pauses and resumes without rescoring, and the budget stops new generations while leaving room for the full held-out check. A code-tier change is validated in a real worktree with its test command run as given and the benchmark back in place only for that run. It also covers clade counts, Thompson selection, the floor, the modes, overlay bounds and the shipped benchmark. `test/bench.test.mjs` covers provenance from the trace, run scoring, the benchmark roster and leak matching; `test/graph.test.mjs` the plan validator, scheduler, gate and envelope; `test/layers.test.mjs` the wrong-reason classifier, trajectory, rollback rates, budget, compaction, cut checks, allow and deny rules, offline environment and node rules; `test/calibrate.test.mjs` the calibration cases (every planted bug against every probe), grading, limits and crashes midway, the strengths results give, and `dc accounts why`; `test/signedout.test.mjs` remembering and showing a signed-out login; `test/ship.test.mjs` the shipping guard and its override through the real CLI and launcher; `test/schemas.test.mjs` JSON extraction from text answers; `test/models.test.mjs` the model ladder per plan and role, step-down near a limit and refused models, usage windows from Claude stream lines and Codex session files, headroom in the ranking, measured strengths from run traces, and benchmark runs that keep models steady. No test reads this machine's Codex home.

| File | Role |
| --- | --- |
| `devcrew.ps1` | PowerShell entry point and the manual session modes |
| `src/cli.mjs` | Command parsing for `new`, `resume`, `trace`, `ship`, `drop`, `runs`, `accounts`, `calibrate`, `usage`, `budget`, `evolve`, `bench` |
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
| `src/models.mjs` | The model ladder per provider and the pick per plan, role and headroom |
| `src/limits.mjs` | Usage windows from Claude's stream output and Codex's rate limits |
| `src/measure.mjs` | Measured strengths per account and role from the traces of your runs |
| `src/calibrate.mjs` | `dc calibrate`: loads the cases, plants the bugs, runs and grades each job |
| `src/calibration.mjs` | Calibration results and the strengths they give |
| `src/budget.mjs`, `src/codexUsage.mjs` | Spend caps, Codex subagent metering and Codex usage windows from its session files |
| `src/report.mjs` | `dc trace` summary |
| `src/spend.mjs` | `dc usage`: spend per account across runs, real and benchmark apart, and usage windows now |
| `src/awake.mjs` | Keeps the computer awake while a run, benchmark or campaign works |
| `src/git.mjs`, `src/glob.mjs`, `src/config.mjs`, `src/util.mjs` | Git helpers and the cache excludes, ownership globs, defaults and devcrew 2 key mapping, data root and utilities |
| `node-rules.md` | Rules every node gets (part of the overlay evolve may change) |
| `harness/`, `bench/` | The evolve overlay and the benchmark |

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONTRIBUTING -->
## Contributing

Contributions are welcome. Fork the repo, create a feature branch, and open a pull request.

```sh
git checkout -b feature/your-feature
git commit -m "Add your feature"
git push origin feature/your-feature
```

Please run the tests first:

```sh
npm test
```

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- LICENSE -->
## License

Distributed under the MIT License. Copyright teddycitrus. See `LICENSE` for more information.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONTACT -->
## Contact

Project Link: [https://github.com/teddycitrus/devcrew](https://github.com/teddycitrus/devcrew)

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- MARKDOWN LINKS & BADGES -->
[contributors-shield]: https://img.shields.io/github/contributors/teddycitrus/devcrew.svg?style=for-the-badge&cacheSeconds=60
[contributors-url]: https://github.com/teddycitrus/devcrew/graphs/contributors
[forks-shield]: https://img.shields.io/github/forks/teddycitrus/devcrew.svg?style=for-the-badge&cacheSeconds=60
[forks-url]: https://github.com/teddycitrus/devcrew/network/members
[stars-shield]: https://img.shields.io/github/stars/teddycitrus/devcrew.svg?style=for-the-badge&cacheSeconds=60
[stars-url]: https://github.com/teddycitrus/devcrew/stargazers
[issues-shield]: https://img.shields.io/github/issues/teddycitrus/devcrew.svg?style=for-the-badge&cacheSeconds=60
[issues-url]: https://github.com/teddycitrus/devcrew/issues
[license-shield]: https://img.shields.io/github/license/teddycitrus/devcrew.svg?style=for-the-badge&cacheSeconds=60
[license-url]: https://github.com/teddycitrus/devcrew/blob/master/LICENSE

[Node.js-badge]: https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white
[Node-url]: https://nodejs.org/
[JavaScript-badge]: https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black
[JavaScript-url]: https://developer.mozilla.org/en-US/docs/Web/JavaScript
[PowerShell-badge]: https://img.shields.io/badge/PowerShell-5391FE?style=for-the-badge&logo=powershell&logoColor=white
[PowerShell-url]: https://learn.microsoft.com/en-us/powershell/
[Git-badge]: https://img.shields.io/badge/Git-F05032?style=for-the-badge&logo=git&logoColor=white
[Git-url]: https://git-scm.com/
