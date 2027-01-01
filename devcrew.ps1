param(
    [Parameter(Position = 0)]
    [string]$Mode,

    [Parameter(Position = 1, ValueFromRemainingArguments)]
    [string[]]$Rest,

    [string]$Folder,

    [double]$BudgetUsd,

    [long]$BudgetCodexTokens,

    [double]$BudgetTotalUsd,

    [long]$BudgetTokens,

    [double]$BudgetUsagePercent,

    [double]$BudgetUsagePoints,

    [int]$Days,

    [string[]]$Use,

    [switch]$Force,

    [switch]$Write,

    [int]$Generations,

    [string]$Tier,

    [string]$EvolveMode,

    [switch]$Promote,

    [string[]]$Accounts,

    [ValidateSet('codex', 'claude', 'claude2')]
    [string]$Session,

    [Alias('h')]
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
$cli = Join-Path $PSScriptRoot 'src\cli.mjs'

if ($Help -or !$Mode) {
    @'
Build from one brief (automatic):
  dc new "Build a timer app"     Use the current folder.
  dc new -Folder my-app          Create or use my-app and ask for the idea.
  dc new -BudgetUsd 3 -BudgetCodexTokens 500000 "..."
                                 Cap spend; no new work starts past the cap.
                                 Also -BudgetTotalUsd (all spend, Codex priced in),
                                 -BudgetTokens (all providers), -BudgetUsagePercent
                                 (ceiling on any usage window), -BudgetUsagePoints
                                 (window points one run may use per account).
  dc usage [-Days 7]             Spend per account and each account's usage windows.
  dc accounts                    Every account, on or off, with its usage and resets.
  dc accounts only max,devin     Use just these accounts from now on (off/on for one).
  dc accounts order builder devin,max
                                 Who goes first for a role (all for every role).
  dc accounts why reviewer       The order for a role and the arithmetic behind it.
  dc calibrate                   Measure each account on work with known answers, and
                                 rank accounts on the results (show: the last ones).
                                 --roles, --cases, --repeats and --fresh pass through.
  dc new -Use max,devin "..."    Use only these accounts for this one run.
  dc budget                      The budget a run would use, and where it is set.
  dc budget set usagePercent 90  Set a budget for every project (-Folder for one).
  dc budget clear usagePercent   Remove it again.
  dc runs                        List recent runs.
  dc resume <run> [-Force]       Continue a failed or interrupted run.
  dc trace <run>                 Nodes, attempts, gate decisions and cost.
  dc ship <run> [-Force]         Squash a finished run onto your branch. Refuses unless
                                 the review verdict is pass, every check is green and
                                 no integration correction failed; -Force ships even
                                 then.
  dc drop <run>                  Discard a run's branches and worktrees.
  dc accounts                    Show the accounts a run uses and who takes each role.
  dc accounts detect [-Write]    Find logged-in Codex, Claude and Devin CLIs; -Write
                                 saves them to your accounts file.

Improve devcrew itself:
  dc evolve -Generations 4 -BudgetUsd 40 [-Tier overlay|code] [-Promote]
                                 Change the harness, score each change on the
                                 benchmark's hidden checks, keep what helps.
  dc evolve status [<campaign>]  Campaigns, or one campaign's report.
  dc evolve resume <campaign>    Continue after a usage limit or a crash.
  dc evolve promote <campaign>   Apply the best candidate to devcrew.
  dc bench [--split heldout]     Score the current harness on the benchmark.
                                 Evolve also takes -EvolveMode lite|balanced|heavy and
                                 -Accounts max,devin; --minibatch, --repeats, --seed,
                                 --tasks, --split and --task pass through as written.

  Each step takes the account best suited to its role (dc accounts shows who).
  The architect writes a checkable spec and splits it into units with named
  dependencies; code validates the plan. The outsider writes acceptance
  criteria and QA scenarios from the brief alone. The tester writes the tests
  first. Builders take units in their own worktrees, in parallel across
  accounts where nothing crosses between units. Code runs each unit's checks
  and scope; the gate merges by blast radius. Checks that fail for the wrong
  reason go back to the tester first. Failures go back to their unit only,
  three tries, then the unit is replanned. The reviewer, on a different
  provider than the builders where possible, tests the merged build. An
  account that hits its usage limit hands its work to the next one. You
  approve one thing: shipping.

Open three independent sessions in the current project:
  dc consulting   codex implements, claude verifies, claude2 checks public docs.
  dc hackathon    codex builds the demo, claude tests the risky idea,
                  claude2 researches the tech or shapes the pitch.

You can use dc, dcrew, or devc anywhere you would type devcrew.
'@
    return
}

if ($Mode -in 'new', 'resume', 'trace', 'ship', 'drop', 'runs', 'accounts', 'evolve', 'bench', 'usage', 'budget', 'calibrate') {
    $nodeArgs = @($cli, $Mode) + @($Rest | Where-Object { $_ })
    if ($Folder) {
        $target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Folder)
        $nodeArgs += @('--folder', $target)
    }
    if ($PSBoundParameters.ContainsKey('BudgetUsd')) { $nodeArgs += @('--budget-usd', [string]$BudgetUsd) }
    if ($PSBoundParameters.ContainsKey('BudgetCodexTokens')) { $nodeArgs += @('--budget-codex-tokens', [string]$BudgetCodexTokens) }
    if ($PSBoundParameters.ContainsKey('BudgetTotalUsd')) { $nodeArgs += @('--budget-total-usd', [string]$BudgetTotalUsd) }
    if ($PSBoundParameters.ContainsKey('BudgetTokens')) { $nodeArgs += @('--budget-tokens', [string]$BudgetTokens) }
    if ($PSBoundParameters.ContainsKey('BudgetUsagePercent')) { $nodeArgs += @('--budget-usage-percent', [string]$BudgetUsagePercent) }
    if ($PSBoundParameters.ContainsKey('BudgetUsagePoints')) { $nodeArgs += @('--budget-usage-points', [string]$BudgetUsagePoints) }
    if ($Days) { $nodeArgs += @('--days', [string]$Days) }
    if ($Use) { $nodeArgs += @('--use', ($Use -join ',')) }
    if ($Force) { $nodeArgs += '--force' }
    if ($Write) { $nodeArgs += '--write' }
    if ($Generations) { $nodeArgs += @('--generations', [string]$Generations) }
    if ($Tier) { $nodeArgs += @('--tier', $Tier) }
    if ($EvolveMode) { $nodeArgs += @('--mode', $EvolveMode) }
    if ($Promote) { $nodeArgs += '--promote' }
    if ($Accounts) { $nodeArgs += @('--accounts', ($Accounts -join ',')) }
    & node @nodeArgs
    exit $LASTEXITCODE
}

if ($Mode -notin 'consulting', 'hackathon') { throw "Unknown mode $Mode. Run dc -h." }

if ($Mode -eq 'consulting') {
    $roles = @{
        codex   = 'Own implementation and integration. Follow project guidance, verify the acceptance criteria, and report changes and test results.'
        claude  = 'Independently verify the requested behavior. Reproduce the issue, design a regression test, or review the diff. Coordinate with the implementer before editing shared files.'
        claude2 = 'Work from public sources and sanitized context supplied by the user. Check documentation, clarify acceptance criteria, or draft client-facing copy. Cite sources for technical claims.'
    }
} else {
    $roles = @{
        codex   = 'Own the runnable demo. Build the shortest end-to-end path, integrate the proven components, and verify the demo flow.'
        claude  = 'Prove the riskiest technical assumption with a small isolated example. Return the working invocation, inputs, outputs, and limitations so the implementer can integrate it.'
        claude2 = 'Research current public documentation, critique the concept against the judging rubric, or draft a 90-second demo script. Work from the brief supplied by the user.'
    }
}

if ($Session) {
    $role = $roles[$Session]
    $Host.UI.RawUI.WindowTitle = "$Session - $Mode"
    if ($Session -eq 'codex') {
        codex -c "developer_instructions='$role'"
    } else {
        & $Session --append-system-prompt $role
    }
    return
}

foreach ($command in 'codex', 'claude', 'claude2') {
    Get-Command $command -ErrorAction Stop | Out-Null
}
$project = (Get-Location -PSProvider FileSystem).ProviderPath
$shell = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh.exe' } else { 'powershell.exe' }
$research = Join-Path $env:LOCALAPPDATA 'DevCrew\research'
[System.IO.Directory]::CreateDirectory($research) | Out-Null
foreach ($command in 'codex', 'claude', 'claude2') {
    $directory = if ($command -eq 'claude2') { $research } else { $project }
    $arguments = @('-NoExit', '-File', ('"{0}"' -f $PSCommandPath), '-Mode', $Mode, '-Session', $command)
    Start-Process -FilePath (Join-Path $PSHOME $shell) -ArgumentList $arguments -WorkingDirectory $directory
}
