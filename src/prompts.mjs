import { list, isWindows } from './util.mjs'

// Layer 1 (prompt): every node gets a role, the task, its constraints, a definition of done
// and the output shape. Layer 2 (context): every node gets only the inputs it consumes.

const PLAIN = 'Each unit check is one plain command with no ;, |, &&, $, @( or braces, because a headless worker may run only plain commands. Put any assertion logic in a test file and have the check run it.'

export const SHELL = isWindows
  ? 'Check commands run from the repository root in Windows PowerShell 5.1 (powershell.exe -File). Use commands that work there, for example `python -m pytest tests/test_x.py -q`, `node --test`, `npm test`. A check passes only when it exits 0. ' + PLAIN
  : 'Check commands run from the repository root with sh -c. A check passes only when it exits 0. ' + PLAIN

const GREEN_RULES = `A check is something a program can evaluate.
GREEN: the test suite exits 0. GREEN: the CLI prints the exact expected output. GREEN: the file parses.
NOT A CHECK: the output looks good. NOT A CHECK: the model is confident. NOT A CHECK: no errors were raised.`

const LANES = `Lanes, by what a mistake costs to undo:
- contained: reversible and contained. A copy change, a test, an isolated function with coverage. Merges automatically when its checks pass.
- wide: reversible but wide. A shared utility, a schema addition, anything many callers touch. Merges after checks, a clean trajectory and a review.
- hard: hard to reverse. Migrations, deleting user data, production writes, credentials, moving money. Never runs automatically; a person does it.`

function constraintBlock(constraints) {
  return constraints.length
    ? `Constraints learned from accepted work in earlier runs. Apply them:\n${list(constraints)}`
    : 'No constraints from earlier runs yet.'
}

export function spec({ brief, constraints, files }) {
  return `You are the spec writer for an automated build. Another engineer will build from your spec without asking questions, and a program will judge the result.

Read the repository in the working directory for its conventions (language, test runner, layout). Do not implement anything.

Rules:
- Keep every explicit requirement from the user's request. Do not drop or soften any.
- Label assumptions. Leave choices open when several implementations satisfy the user.
- Scope the first runnable version. Put the rest under out of scope in main_prompt.
- definition_of_done lists conditions a program can evaluate.
${GREEN_RULES}
- global_checks are commands that verify the finished project end to end. Each must exit 0 only when the project is correct. ${SHELL}
- pro_goal goes to a separate account that never sees source code, secrets or private repository contents. Write it for a product reviewer.
- commit_message is one line, at most 72 characters, lowercase, in the form "added x, fixed y", using only the verbs that apply.

${constraintBlock(constraints)}

Repository files (truncated):
${files || '(empty repository)'}

The user's request:
${brief}

Return:
- title: at most six words.
- main_prompt: the refined brief. Purpose, user, inputs and outputs, user flows, constraints, failure behavior, out of scope.
- max_goal: the implementer's goal. Deliverable, constraints, definition of done.
- pro_goal: the product reviewer's goal. Who the user is, which acceptance questions matter, priorities.
- definition_of_done, global_checks, assumptions, commit_message as above.`
}

export function acceptance({ brief, specOut }) {
  return `You are the product reviewer for a build you cannot see. You get the brief only, never the code.

Original request:
${brief}

Refined brief:
${specOut.main_prompt}

Your goal:
${specOut.pro_goal}

Return:
- criteria: observable acceptance criteria. Mark each "requirement" when the user asked for it and "suggestion" otherwise. Each one must be checkable by running the product.
- journey: the main user journey in one or two sentences.
- tradeoff: the most important scope tradeoff.
- gaps: ambiguities or missing requirements in the refined brief. Empty if none.`
}

export function split({ specOut, criteria, constraints, files, previousErrors, previousPlan, builders = '' }) {
  const retry = previousErrors?.length
    ? `\n\nYour previous plan was rejected by the validator. Fix exactly these problems and keep the rest:\n${list(previousErrors)}\n\nPrevious plan:\n${JSON.stringify(previousPlan, null, 2)}`
    : ''
  return `You are the splitter. You decide which units of work exist, what each owns, what runs in parallel and what waits. You do not write code.

How to cut:
- A unit is one bounded job with one input and one output. Cut by blast radius, not by folder, so each unit sees something the others cannot.
- An edge means the next unit reads the previous unit's output. For every edge, name in "consumes" exactly what crosses (a function signature, a module path, a schema, a file format). If you cannot name it, there is no edge, and both units run in parallel. "And then" is not an edge.
- owns lists the files or globs a unit may change. Units that can run in parallel must not own overlapping files.
- Each unit has its own checks, written before any work starts. They must fail now and pass once the unit is done. Prefer test commands that target the unit's own test file.
${GREEN_RULES}
- test_files lists every test file a separate step will write before workers start, so each check command has something to run. Units must not own test files.
- handoff says what a unit exports for its dependents.
- Merging, sorting, deduplicating and diffing are done by the harness in code. Do not create units for them.
- Use one unit for small projects. Use at most six.${builders ? `\n- Capacity: ${builders} Independent units run at the same time on different accounts, so cut parallel units where the work truly separates. Never split only to use capacity.` : ''}
${LANES}
${SHELL}

${constraintBlock(constraints)}

Refined brief:
${specOut.main_prompt}

Implementer goal:
${specOut.max_goal}

Definition of done:
${list(specOut.definition_of_done)}

Acceptance criteria:
${list(criteria)}

Repository files (truncated):
${files || '(empty repository)'}${retry}

Return units, test_files and a short rationale for the cut.`
}

export function replan({ unit, envelopes, specOut, constraints, existingIds }) {
  return `You are the splitter. A unit failed its checks three times in a row. When a unit fails three corrections, the problem is in the plan that produced it, not in the worker. Replace this one unit with a better cut.

Failed unit:
${JSON.stringify(unit, null, 2)}

Returns it received, in order:
${envelopes.join('\n\n')}

Refined brief:
${specOut.main_prompt}

${constraintBlock(constraints)}

Rules:
- Return 1 to 3 replacement units. Use new ids that are not in: ${existingIds.join(', ')}.
- Replacements may depend on each other and on units in that list. Name what crosses on every edge.
- Keep ownership within the failed unit's files unless the evidence shows the cut itself was wrong.
- No new tests will be written. Reuse existing check commands, and return test_files empty.
- If a check is wrong, a replacement may own a fix to the code under test, never the test file.
${LANES}
${SHELL}

Return units, test_files (empty unless new tests are needed) and a rationale.`
}

export function tests({ specOut, criteria, plan }) {
  return `You write the checks before anyone builds. Write the condition first, so something can fail the work while nobody is watching.

Create the test files listed below so that every unit's check commands run and currently fail because the feature is missing. A failure caused by a syntax error or a missing test file does not count. Test observable behavior from the acceptance criteria and the definition of done. Do not implement features. Change only test files and the minimum test configuration needed to run them.

Run every check command after writing the tests and report each outcome.

Test files to create:
${list(plan.test_files)}

Units and their checks:
${plan.units.map(u => `- ${u.id}: ${u.goal}\n  checks: ${u.checks.map(c => c.command).join(' ; ')}`).join('\n')}

Definition of done:
${list(specOut.definition_of_done)}

Acceptance criteria:
${list(criteria)}

${SHELL}

Return the files you wrote, each check command's outcome, and notes.`
}

export function scenarios({ brief, specOut, criteria }) {
  return `You are an independent QA designer. You cannot see the code. Design black-box scenarios a tester will run against the finished product.

Original request:
${brief}

Refined brief:
${specOut.main_prompt}

Acceptance criteria:
${list(criteria)}

Return 4 to 10 scenarios across happy, edge and failure paths. Give exact inputs and exact expected results. These are proposals; do not claim anything was run.`
}

// Learned constraints shape how work is cut (spec and splitter), so they are not repeated here.
export function worker({ unit, specOut, deps, protectedFiles }) {
  return `You implement one unit of a larger build. Other units are being built in parallel in separate checkouts. You see only yours.

Unit: ${unit.id}
Goal: ${unit.goal}
Lens: ${unit.lens}

Files you may change:
${list(unit.owns)}

Files you must not change (they judge your work):
${list(protectedFiles)}

Your work is accepted only when these commands exit 0. The harness runs them after you finish. Run each one yourself before you answer, exactly as written and on its own (do not chain it with ; or add echo $? afterwards, which the sandbox denies).
${list(unit.checks.map(c => c.command))}

What your dependencies already built for you:
${deps.length ? deps.map(d => `- ${d.unit} provides ${d.consumes}: ${d.handoff}`).join('\n') : '(nothing; this unit starts from the base)'}

What your dependents will rely on from you:
${unit.handoff || '(nothing specific)'}

Project context:
${specOut.main_prompt}

Implementer goal:
${specOut.max_goal}

Rules:
- Change only the files you may change. Read anything you need.
- Do not commit; the harness commits your work.
- Never install packages, create virtual environments or call the network; the harness denies it. If a check needs a package that is not installed, stop and name it in check_dispute.
- If a check is itself wrong, do not edit it. Explain in check_dispute with evidence. Leave check_dispute empty otherwise.

Return summary (what you changed), handoff (exact names, signatures and paths dependents can rely on) and check_dispute.`
}

// Context compaction: after two or more returns the old session is mostly failed attempts.
// A fresh session gets the unit, its files and the latest return, nothing else.
export function compactBrief({ unit, protectedFiles, env }) {
  return `You are fixing one unit of a larger build. Earlier attempts were returned more than once, so you start fresh with only what matters now.

Unit: ${unit.id}
Goal: ${unit.goal}

Files you may change:
${list(unit.owns)}

Files you must not change:
${list(protectedFiles)}

Accepted only when these exit 0:
${list(unit.checks.map(c => c.command))}

Dependents rely on: ${unit.handoff || '(nothing specific)'}

Latest return:
${env}

Read the current files, fix the unit, rerun the failing check, and do not commit. Return summary, handoff and check_dispute (empty unless a check is itself wrong).`
}

export function testsFix({ problems, plan }) {
  return `Some checks you wrote fail for the wrong reason. Before any work, a check must fail only because the feature is missing. These fail because the check itself is broken, so no implementation could ever turn them green:

${problems.map(p => `- ${p.command}: ${p.why}\n  output: ${p.output}`).join('\n')}

Fix the test files or test configuration so each of these runs and fails only for the missing feature. Do not implement features. Do not install packages: if a dependency is missing, rewrite the test with the standard library or tools already installed. Test files:
${list(plan.test_files)}

${SHELL}

Run each check again and return the files you changed, each outcome, and notes.`
}

export function testsDispute({ disputes, brief, specOut, criteria, plan, protectedFiles, shown = [] }) {
  const missing = disputes.map(d => d.unit).filter(id => !shown.includes(id))
  const where = [
    shown.length ? `The working directory is that build with the work of ${shown.join(', ')} merged in, so you can read the code and see the check fail.` : '',
    missing.length ? `The work of ${missing.join(', ')} conflicts with it and is not in the working directory.` : '',
  ].filter(Boolean).join(' ')
  return `A builder could not get a check you wrote to pass and says the check itself is wrong. Workers may not change tests, so the dispute comes to you, the node that wrote them. The builder's work has been tried on the fully merged build and the check still fails there. ${where}

${disputes.map(d => `- unit ${d.unit} (${d.goal})\n  checks: ${d.checks.join(' ; ')}\n  dispute: ${d.dispute}`).join('\n')}

Judge each dispute against the request, not against the builder's convenience. Run the check, read the test and the code, and decide:
- The check is wrong (it contradicts itself, contradicts the request or the acceptance criteria, or asserts something no correct implementation can do): fix that test so it checks what the request says. Change nothing else.
- The check is right and the code is wrong: leave the test exactly as it is, and say why in your notes.

Never weaken a check the request supports to make the code pass.

Original request:
${brief}

Refined brief:
${specOut.main_prompt}

Acceptance criteria:
${list(criteria)}

Change only test files and test configuration. Do not change implementation files. Do not install packages. Test files:
${list([...new Set([...plan.test_files, ...protectedFiles])])}

${SHELL}

Return the files you changed (none if every check stands), each check command's outcome, and notes.`
}

export function testsRevise({ findings, plan, protectedFiles }) {
  return `The integration review of the merged build found gaps in the checks you wrote. Workers may not change tests, so these come back to you, the node that wrote them:

${findings.map(f => `- ${f.reason}\n  evidence: ${f.evidence}\n  files: ${f.files.join(', ')}`).join('\n')}

Change only test files and test configuration. Do not change implementation files. Do not install packages: use what is already installed. Keep every existing check command working, and put new tests in files the existing check commands already run. Test files:
${list([...new Set([...plan.test_files, ...protectedFiles])])}

${SHELL}

Run every check again and return the files you changed, each outcome, and notes. A check that now fails because the implementation is wrong is fine; the integration loop returns it to the unit that owns the code.`
}

export function retry(env) {
  return `Your unit came back from the gate.

${env}

Fix this unit only. Stay inside the scope line. Rerun the failing check before you answer. Return summary, handoff and check_dispute as before.`
}

export function unitReview({ unit, diff, checks }) {
  return `You are the last piece of evidence a gate reads, after deterministic checks, trajectory and rollback history. The checks below already pass and the diff stays inside the unit's files.

Look only for concrete defects the checks could miss: callers this breaks, a contract dependents rely on that changed, data loss, a security hole. Return pass unless you can name a defect with evidence. Optional polish is not a defect.

A return has a basis: criterion or request (it breaks something the goal below states), constraint (it breaks an existing behavior or a contract dependents rely on), defect (a crash, wrong result, data loss or security hole on input the goal covers or a typical user would give), or beyond (everything else, such as numeric overflow, huge or adversarial inputs and formats the goal never mentions). The harness treats a return with basis beyond as a pass and lists it as optional polish. Use none when you pass.

Unit ${unit.id}: ${unit.goal}
It promised dependents: ${unit.handoff || '(nothing specific)'}

Checks that passed:
${list(checks.map(c => c.command))}

Diff:
${diff}

Return verdict, reason, evidence (file and line, expected versus actual), scope (the smallest change that fixes it) and basis. Use empty strings, and basis none, when you pass.`
}

export function review({ brief, specOut, criteria, scenarioList, units, checkResults, round, revisions = [] }) {
  return `You are the integration reviewer and tester. All units are merged into the working directory, a scratch checkout you may modify freely; nothing you change here is kept.

Inspect the files, then run real build, test and smoke commands yourself. Exercise the main user path, the edge cases and one failure path. Use the QA scenarios below. Record the actual commands and outcomes. Verify every claim yourself.

The original request governs acceptance. Request changes only for a user requirement, a material correctness issue or an established project constraint. Put optional polish in optional_polish. Accept equivalent platform-native behavior unless the user required an exact representation.

Verdicts:
- pass: requirements are met and meaningful checks actually ran successfully.
- fix: actionable defects. Each finding names the unit whose files contain the defect (use its id), or "new" when no unit owns the files, plus reason, evidence (command, expected, actual, file and line) and scope (the smallest fix, and what not to touch). Return the unit, not the batch: one finding per defect.

Every finding has a basis and cites:
- criterion: it breaks an acceptance criterion below. cites quotes the criterion.
- request: it breaks something the original request or refined brief states. cites quotes that sentence.
- constraint: it breaks an established project constraint or an existing behavior the change was not asked to alter. cites names it.
- defect: a crash, wrong result, data loss or security hole on input the request covers or a typical user would give (ordinary sizes and values, the documented formats, the failure cases the request names). cites gives the input.
- beyond: everything else, such as numeric overflow, huge or adversarial inputs, precision limits and formats the request never mentions. These are not sent back for fixing; the harness lists them as optional polish, so prefer optional_polish for them.
Return fix only for findings with one of the first four bases. Fixes in earlier rounds do not raise the bar: judge later rounds by the same request, not by a search for new edge cases.
- blocked: a missing external prerequisite prevents verification.

user_facing_summary: verified behavior, how to run it, limitations. It goes to a separate account, so include no source code, logs or credentials.

criteria: one entry per acceptance criterion below, in the same order, with the criterion text, a status and how. status is verified when a command you ran shows the criterion holds, failed when one shows it does not, unverified when you could not check it. how is one plain sentence naming the command and what you observed. It also goes to the separate account, so no source code, logs or credentials.

Review round ${round}.

Original request:
${brief}

Refined brief:
${specOut.main_prompt}

Acceptance criteria:
${list(criteria)}

QA scenarios:
${scenarioList.length ? scenarioList.map(s => `- [${s.kind}] ${s.name}: ${s.steps} => ${s.expected}`).join('\n') : '(none)'}

Units and the files they own:
${units.map(u => `- ${u.id} (${u.lane}): ${u.goal}; owns ${u.owns.join(', ')}`).join('\n')}

Deterministic checks the harness just ran:
${checkResults.map(c => `- ${c.ok ? 'GREEN' : 'RED'} ${c.command}${c.ok ? '' : ` (exit ${c.code}): ${c.output.trim().split('\n').slice(-4).join(' | ')}`}`).join('\n')}
${revisions.length ? `
Test files changed after work started. Their green results say less than the others, so check the behavior they cover yourself against the original request:
${revisions.map(r => `- ${r.files.join(', ')}`).join('\n')}
` : ''}
${SHELL}`
}

export function walkthrough({ brief, specOut, criteria, summary, verification = [] }) {
  return `You write the final quickstart for the intended user. You cannot see the project files, so do not look for them. The verified report below is the source of truth.

Original request:
${brief}

Your goal:
${specOut.pro_goal}

Acceptance criteria:
${list(criteria)}

Verified outcomes and limitations:
${summary}

Verification per criterion, from the reviewer who ran the commands:
${verification.length ? verification.map(v => `- [${v.status}] ${v.criterion}: ${v.how}`).join('\n') : '(none reported)'}

Return:
- walkthrough: a concise quickstart or demo script with exact run steps when the report gives them, and material limitations. Describe only verified behavior. Mark polish ideas as optional.
- uncovered: each acceptance criterion that is not verified: marked failed or unverified, missing from the list above, or marked verified although the observation given does not show it. Empty when all are covered.`
}

export function learn({ corrections, replans, findings, constraints }) {
  return `You derive constraints for future runs. A constraint is a rule the splitter applies to every later run in this project, derived from a confirmed cause in this run. It is not a description of what happened.

Example:
ACCEPTED  utils slice ported, green on second attempt after a keyword-argument mismatch
DERIVED   adapters preserve keyword arguments exactly

Only derive a rule when the evidence shows the cause was confirmed by a fix that then passed. Return 0 to 5 rules. Skip anything already covered here:
${list(constraints)}

Units that were returned and then accepted:
${corrections.length ? corrections.join('\n\n') : '(none)'}

Units that were replanned:
${replans.length ? replans.join('\n\n') : '(none)'}

Integration findings that were fixed:
${findings.length ? findings.join('\n\n') : '(none)'}`
}
