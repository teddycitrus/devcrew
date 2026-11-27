# devcrew

One brief in, one verified change out. Codex, Claude Max and Claude Pro work the brief as a graph of units: each unit loops until a program says it is green, a gate decides what merges by how hard a mistake would be to undo, failures go back to the one unit that caused them, and fixes become rules for the next run. You approve one thing: shipping.

## Usage

```powershell
dc new "Build a CLI that converts CSV to JSON and errors on bad rows"   # current folder
dc new -Folder my-app                                                  # new folder, asks for the idea
dc runs                                                                # recent runs
dc ship <run>                                                          # squash the run onto your branch
dc drop <run>                                                          # discard its branches and worktrees
dc consulting | dc hackathon                                           # three manual windows with roles
```

`dc`, `dcrew` and `devc` are aliases for `devcrew`. The project must be a git repository root with no uncommitted changes, or an empty folder (devcrew runs `git init`).

## Architecture

```mermaid
flowchart LR
    U([You]) -->|brief| SPEC["Spec<br/><sub>Codex, read-only</sub>"]
    SPEC -->|refined brief| ACC["Acceptance<br/><sub>Pro, brief only</sub>"]
    ACC -->|criteria| SPLIT["Splitter<br/><sub>Codex</sub>"]
    SPLIT -->|plan| VAL["Validator<br/><sub>code node</sub>"]
    VAL -.->|errors| SPLIT
    VAL --> TESTS["Checks first<br/><sub>Codex writes tests</sub>"]
    VAL --> SCEN["QA scenarios<br/><sub>Pro</sub>"]
    subgraph UNITS["Unit graph, parallel where no edge"]
        W["Worker loop<br/><sub>Max in own worktree</sub>"] --> G{"Gate<br/><sub>lane by blast radius</sub>"}
        G -.->|"return envelope, max 3"| W
    end
    TESTS --> W
    G -->|merge| INT["Integration<br/><sub>checks, then Codex review</sub>"]
    SCEN --> INT
    INT -.->|"findings to owning unit"| W
    G -.->|"3 failures: replan unit"| SPLIT
    INT --> FIN["Walkthrough + learning<br/><sub>Pro and Max</sub>"]
    FIN -->|rules| MEM[(".devcrew/constraints.md")]
    MEM -.->|next run| SPLIT
    FIN --> SHIP([You approve ship])
```

The five layers, and where each lives:

1. **Prompt.** Every node gets a role, the task, constraints, a definition of done and a strict JSON schema for its answer (`src/prompts.mjs`, `src/schemas.mjs`). The spec defines done as conditions a program can evaluate, never "looks good" or "the model is confident".
2. **Context.** One context per agent. A worker sees its unit, its owned files, the protected tests and the handoffs of the units it consumes, nothing else. Pro sees the brief and verified summaries only, never source. Returns resume the worker's own session and add only the envelope.
3. **Harness.** `src/harness.mjs` spawns the real CLI binaries (no `.cmd` shims), sets Codex effort per node instead of using the global setting, uses `--strict-mcp-config` to skip MCP servers, retries once, enforces timeouts, parses structured output and appends every step to `trace.jsonl`.
4. **Loop.** Inside each unit: Max produces, code commits, code runs the unit's checks and a scope check, the gate decides. A red result goes back as an envelope (`UNIT`, `VERDICT`, `REASON`, `EVIDENCE`, `SCOPE`). After three failed corrections the plan is the suspect, so the splitter replans that one unit (once).
5. **Graph.** The splitter cuts work by blast radius. The validator rejects edges that name nothing they consume, cycles, parallel units with overlapping files, units without checks, units that own tests, and automatic work waiting on the hard lane. The scheduler runs every unit whose inputs have merged, up to `maxParallel` at a time.

```mermaid
sequenceDiagram
    participant Y as You
    participant C as Codex
    participant P as Pro
    participant H as Harness (code)
    participant M as Max
    Y->>H: dc new "brief"
    H->>C: spec
    H->>P: acceptance criteria
    H->>C: split into units
    H->>H: validate plan (send back on errors)
    par checks first
        H->>C: write failing tests
    and
        H->>P: QA scenarios
    end
    loop each ready unit, in parallel
        H->>M: build unit in its worktree
        H->>H: commit, run checks, scope check
        alt red or out of scope
            H->>M: envelope, same session
        else wide lane and green
            H->>C: review diff (evidence read last)
        end
        H->>H: merge unit
    end
    H->>H: run every check on the merged build
    H->>C: test and review merged build
    C-->>H: findings per unit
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

1. Tests are written and committed before any worker starts. Workers cannot change them; a diff that touches them fails the scope check.
2. A check is green only when its command exits 0. A deterministic red check outranks a model's pass.
3. Codex's integration pass counts only if Codex actually ran a command that succeeded.
4. Gate evidence is read in order: checks, scope, trajectory (attempts and scope violations), rollback history for the lane, then the model's review.
5. Lanes: `contained` merges on green checks and clean scope. `wide` also needs a clean trajectory, a rollback rate at or below 25 percent and a passing review, otherwise it is held. `hard` (migrations, data deletion, production writes, money, credentials) never runs.
6. A failure returns its unit only, never the batch, with a scope line that fences the fix.
7. The only human step is `ship`. Shipping takes merged work only; held, failed and blocked units are listed in the report.

Limits and defaults (override in `<project>/.devcrew/config.json`):

| Setting | Default |
| --- | --- |
| Parallel Max workers | 2 |
| Attempts per unit | 3 |
| Replans per unit | 1 |
| Plan validation retries | 2 |
| Integration review rounds | 2 |
| Codex effort | medium for spec, split, tests and unit review; high for integration review |
| Max effort / Pro effort | high / medium |
| Timeouts (minutes) | Codex 25, Max 40, Pro 15, each check 10 |

Run data (trace, plan, prompts, handoffs, report, worktrees) lives in `%LOCALAPPDATA%\DevCrew\runs\<run>`. Shipping history used for rollback rates lives in `%LOCALAPPDATA%\DevCrew\projects\<hash>`. Learned constraints live in the project at `.devcrew/constraints.md` and ship with the code.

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

The end-to-end test builds a small CLI in a temporary repository with real git, worktrees, checks, gate, merges, learning and ship. Only the model calls are faked.

## License

MIT. Copyright teddycitrus.
