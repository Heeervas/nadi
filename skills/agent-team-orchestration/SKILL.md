---
name: agent-team-orchestration
description: Organize, delegate, brief, and recover multi-agent or parallel work across bots and subagents. Use when choosing solo vs parallel fan-out vs pipeline, writing self-contained briefs for another bot, coordinating independent reviews, or resuming interrupted work. Do not load for quick single-agent edits or simple lookups.
---

# Agent Team Orchestration

Own the **observe -> choose -> act -> verify -> deliver** loop for the complete authorized outcome, including direct solo work. Delegation is a tool inside that loop, never a default ritual.

If the active repository already defines its own governance (`AGENTS.md`, `STATE.md`, board, or validation rules), defer to those owners instead of inventing a second process.

## Route to triggered references

Load only the reference triggered by the decision in front of you.

| Trigger                                                                                                      | Read before acting                                               | Skip when                                                                                                              |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Choosing solo vs parallel fan-out vs phased pipeline, preventing groupthink, or picking review layout        | [orchestration-patterns](references/orchestration-patterns.md)   | Solo work or a single clear handoff                                                                                    |
| Writing or repairing a brief for another bot/subagent, setting scope/stop rules, or assembling a task packet | [delegation-and-briefing](references/delegation-and-briefing.md) | Direct solo work with no handoff                                                                                       |
| Commissioning an independent review, triaging findings, or running counterfactual checks                     | [verification-and-review](references/verification-and-review.md) | Review is not required by [code-review-and-change-brief](../code-review-and-change-brief/SKILL.md#set-the-review-gate) |

## Core execution loop

1. **Observe:** recover the complete user outcome, acceptance criteria, requested endpoint (`plan-only`, `review-only`, `verify-only`, or `full-delivery`), authority boundaries (push, deploy, publish, paid/external actions), and active writers or dirty state.
2. **Choose:** pick the cheapest trustworthy action—solo work for tightly coupled edits, parallel read-only scouts for broad discovery, phased pipelines with gates for sequential stages, and independent fresh-context review per [code-review-and-change-brief](../code-review-and-change-brief/SKILL.md#set-the-review-gate). Scale rigor to risk:
    - **Low** _(single area, reversible, no data/security/public-contract impact)_: solo work + focused check.
    - **Medium** _(multi-area, new dependency, public API/UI)_: verify reuse first and test every acceptance criterion.
    - **High** _(data/migrations, permissions, security, protocol, concurrency, irreversible actions)_: earliest falsifying check and boundary regression tests.
    - **M+ size** _(at any risk level)_: run M+ discovery and the automatic brief from `code-review-and-change-brief` before fixing the design; it adds to the risk rules above, never replaces them.
3. **Act or dispatch:** enforce exclusive write ownership (disjoint files and disjoint shared side effects). Write self-contained briefs; never poll in a loop after delegating—end your turn and wait for results.
4. **Verify and recover:** treat prose `PASS` claims as unverified until you inspect actual diffs, artifacts, and raw check output. Keep evidence classes distinct (_implemented_, _tested_, _verified live_, _unverified_).
5. **Deliver and close:** run required format, lint, and validation checks, clean up temporary scratch you created, preserve unrelated work untouched, and report verified facts separately from remaining gaps.

## Non-negotiable invariants

1. **No invented authority:** prompts never grant permissions, sandboxes, or schedulers. Missing or disabled tools block only their dependent step.
2. **Disjoint write ownership:** concurrent writers need disjoint files **and** disjoint shared side effects (databases, ports, live services, shared skill folders).
3. **Fresh-context verification:** never let a builder grade its own reviewed output inside the same saturated thread.
4. **Cessation before transfer:** confirm a stopped or timed-out worker is no longer writing before reassigning its files.
5. **Bounded retries with changed strategy:** retry only when changed inputs or strategy can alter the outcome.
6. **Stop at acceptance:** fix verified defects and stop once acceptance criteria and checks pass.
