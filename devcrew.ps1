param(
    [Parameter(Position = 0)]
    [string]$Mode,

    [Parameter(Position = 1, ValueFromRemainingArguments)]
    [string[]]$Rest,

    [string]$Folder,

    [double]$BudgetUsd,

    [long]$BudgetCodexTokens,

    [switch]$Force,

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
  dc runs                        List recent runs.
  dc resume <run> [-Force]       Continue a failed or interrupted run.
  dc trace <run>                 Nodes, attempts, gate decisions and cost.
  dc ship <run>                  Squash a finished run onto your branch.
  dc drop <run>                  Discard a run's branches and worktrees.

  Codex writes a checkable spec. Pro writes acceptance criteria. Codex splits
  the work into units with named dependencies, and code validates the plan.
  Codex writes the tests first while Pro designs QA scenarios. Max builds each
  unit in its own worktree, in parallel where nothing crosses between units.
  Code runs each unit's checks and scope; the gate merges by blast radius.
  Checks that fail for the wrong reason go back to the test writer first.
  Failures go back to their unit only, three tries, then the unit is replanned.
  Codex tests the merged build and returns defects to the units that own them.
  Pro writes the walkthrough, Max turns fixes into rules for future runs, and
  you approve one thing: shipping.

Open three independent sessions in the current project:
  dc consulting   codex implements, claude verifies, claude2 checks public docs.
  dc hackathon    codex builds the demo, claude tests the risky idea,
                  claude2 researches the tech or shapes the pitch.

You can use dc, dcrew, or devc anywhere you would type devcrew.
'@
    return
}

if ($Mode -in 'new', 'resume', 'trace', 'ship', 'drop', 'runs') {
    $nodeArgs = @($cli, $Mode) + @($Rest | Where-Object { $_ })
    if ($Folder) {
        $target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Folder)
        $nodeArgs += @('--folder', $target)
    }
    if ($PSBoundParameters.ContainsKey('BudgetUsd')) { $nodeArgs += @('--budget-usd', [string]$BudgetUsd) }
    if ($PSBoundParameters.ContainsKey('BudgetCodexTokens')) { $nodeArgs += @('--budget-codex-tokens', [string]$BudgetCodexTokens) }
    if ($Force) { $nodeArgs += '--force' }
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
