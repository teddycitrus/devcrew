# Improver strategy

1. Start from the failures. In .evolve/INDEX.md, find the search tasks the parent fails or passes only partly, then open those runs under candidates/<parent>/tasks/<task>/run/. Read report.md first, then trace.jsonl, then the request and answer of the node where the run went wrong.
2. Name the node that lost the run. Common places:
   - spec or split misread the brief: a requirement is missing from the definition of done, or a unit owns the wrong files.
   - tests checked something the brief did not ask for, or missed an edge the brief named (bad input, exit codes, exact output format).
   - a unit used all its attempts on the same failure, or the gate held it. A unit held because its worker "disputes a check" means a check may be wrong: grep the run folders for the disputed literal to find the first node that wrote it (often acceptance, then copied by tests). In the overlay tier a held dispute never reaches the test writer, so the fix must land before the units run.
   - the integration review blocked, or the run spent its budget before review.
3. Write one hypothesis that names that node and the mechanism, for example "the spec drops exit-code requirements, so tests never check them". It must be one a later run can refute.
4. Pick the smallest lever that tests it:
   - steering: guidance for one node kind in harness/steering.json, written as a general rule about briefs, never about one task.
   - capability: a run setting in harness/config.json (attempts, rounds, effort), a rule in node-rules.md, or in the code tier a change to how a node is prompted or scheduled.
5. When the parent passes every task, the goal is cost. Read "Where the cost went" in .evolve/INDEX.md and aim at the stage that spends the most (often review rounds or build attempts), then open that stage's requests and answers in the raw runs to see what it spent turns on. One run of the same harness on the same task can cost half again as much or as little, so a cost change counts only when it is cheaper on nearly every task by about 15 percent or more: prefer a change that removes work (a round, an attempt, a node's effort) over one that trims words. To see what a stage pays for, Grep each node's result.json with output_mode content and -o for "(outputTokens|cacheCreationInputTokens|cacheReadInputTokens|costUSD|num_turns)":[0-9.]+ (only npm commands run, so a node script cannot), and read the model in trace.jsonl. When output and cache writes dominate, the model's rate is a bigger lever than effort or wording. When comparing a cost candidate, check reviewRounds and buildAttempts in its outcome.json: one extra round on one task can hide a per-round saving, so name target_stages to get the stage compared task by task.
6. Check the lessons before choosing. Do not repeat a refuted change unless the raw runs show new evidence. Build on supported ones. A change that cut cost without losing score is also progress.
7. When several runs fail the same way, prefer the change that addresses the shared cause over a fix for one symptom.
8. Keep this file useful: when the history shows a better way to find and test improvements, update these steps.
