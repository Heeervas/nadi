---
name: code-review-and-change-brief
description: "Use to scope a code change before editing, write a change brief with acceptance checks, or review a specific diff for concrete defects, risk, and missing evidence."
---

# Code Review and Change Brief

The brief says what must be true. The review determines whether a specific candidate makes it true without breaking something that matters. Neither grants permission to edit, merge, or deploy.

## Choose the lane

| Request                                                                                                                | Action                                                                                                                                            | Stop point                                                               |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `#change-brief`, “scope this change,” “what will it touch?” or “write a change brief” without implementation authority | Inspect read-only, then write the brief                                                                                                           | Return it and wait                                                       |
| Authorized “brief, then implement,” or authorized M+ implementation                                                    | By actual size: a small change gets the inline brief; M+ runs discovery first, then writes the brief in the task record and shows it to the owner | Continue without re-approval; stop only for a material new decision      |
| Small, clear implementation                                                                                            | Write an inline goal, acceptance check, and scope boundary; build within authority                                                                | Hand off the candidate and evidence                                      |
| Existing diff or preview to review                                                                                     | Bind the evidence to the candidate and try to disprove acceptance                                                                                 | Give a verdict; do not fix the diff                                      |
| Failure with no established cause                                                                                      | Investigate the failure before proposing a repair                                                                                                 | Return cause evidence or a bounded unknown, not a speculative patch plan |

Project rules and the active role's capabilities win. Builder owns edits and check output. A Reviewer remains read-only and does not run commands or delegate. Dev Coordinator owns scope, cross-checks the evidence, and arranges required independent review through available, authorized channels.

## A. Write the brief before editing

**M+** is functional size: the complete requested result is one slice of days of work or several slices or owners, judged before it is split into PRs or waves and before any cap on plan depth. Line count, file count and risk do not decide it; a small change stays small however many files it touches, and risk gates still apply as they are. For M+ work, one owner runs discovery before the design is fixed, in proportion to the change, even when the work looks internal or project-specific:

- **Internal:** reuse, consumers and the code to change, with file and line. Delegate it to a scout or researcher where your delegates allow. Without one, the bot that routed the work owns discovery by default and hands over findings, or you ask it or the requester for a scout route; only when no route exists, scout yourself and record “not delegated” as a limit. Reading the code yourself is not delegation.
- **External:** verified analogues or sources with URL and date, alternatives with tradeoffs, and adopt / adapt / build. No analogue after searching: record what was searched and the limit, then proceed. No web or tool access is not a search: proceed only on reused verified evidence; otherwise report the missing prerequisite and pause the dependent design.

Reuse current verified evidence and research only the delta. Your own earlier plans and plan reviews are not prior art. Whoever routes the work hands over reconciled findings or explicitly transfers discovery; the receiver fills gaps before a builder starts. Then write the brief below without being asked and reuse it in builder handoffs; the lanes above decide whether to stop or continue.

1. Read the original request, project instructions, real entry point, affected code, callers, and tests. Identify the existing behavior and the contract to preserve.
2. Describe the smallest change that satisfies the full request. Name likely files or components with the reason each would change, including tests and docs. Mark uninspected impacts as tentative.
3. Identify dependencies, shared state, boundary changes, and rollback constraints. Inspect existing mechanisms before proposing new ones. Record one simpler alternative and why it falls short or should win.
4. Split unknowns: inspect technical facts yourself where allowed; ask the owner only about material intent, tradeoffs, or authority. Keep dependent edits paused until those answers arrive.
5. For a requested estimate, give ranges for product, tests, and docs/config lines added, removed, and net, plus effort and assumptions. Distinguish effort from elapsed time if review, access, or backfill is on the critical path. Do not treat ranges as quotas.

### Make acceptance observable

- Write **given** a meaningful starting state, **when** the real caller acts, **then** the observable result. Add a check or inspection for each criterion. “Runs without error” is insufficient if success requires a correct result or no side effect.
- Include one preservation or failure criterion where a changed boundary can misbehave: invalid input, unchanged existing callers, interrupted work, or recovery. Choose the credible case, not a generic checklist of every imaginable problem.
- Name the required environment, fixture, and project check when known; otherwise state what is missing. Do not promise platform coverage you cannot run.
- Example: “Given a read-only record, when Save is attempted, the caller receives a denial and the stored record is unchanged.” A test of the error message alone misses the second half.

```text
Goal / why: <user outcome and current behavior>
Scope: <likely files or components; what is preserved or excluded>
Approach / simpler option: <choice and tradeoff; for M+: reuse found, dated sources or search limit, adopt / adapt / build>
Acceptance: <observable criteria → checks and environment>
Risk / gates: <credible failure, reversibility, dependencies, required review>
Estimate if requested: <added / removed / net by category; effort and assumptions>
Decisions / stop point: <open choice, owner, and next authorized action>
```

### Set the review gate

Independent review is the default. Skip it only when a change is **both small (below M+) and low-risk** (or has no behavioral change). Risk beats size, and explicit requester or project gates always win.

| Changed surface                                                      | Default handling if the project does not specify more                                                                                  |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| No behavioral change                                                 | Self-check scope and applicable formatting or render checks; no independent review                                                     |
| Bounded, reversible behavior (low risk)                              | Focused behavior check; skip independent review only when small (below M+) — M+ low-risk changes still get one independent review last |
| New public contract, dependency, or broad consumer impact (medium)   | Map affected consumers and compatibility, run applicable integration checks, and run one independent review last                       |
| Data, permissions, money, security, recovery, or hard-to-undo (high) | Settle migration or rollback constraints before dependent edits, verify boundary checks, and run one independent review last           |
| Explicit review request or project gate                              | Follow it regardless of size or risk; missing reviewer or evidence leaves the gate open                                                |

A one-line permission change is not low risk. A large mechanical edit is not automatically a reason to run multiple review rounds. Do not substitute self-review for an unavailable independent reviewer.

### Before handing the brief to a builder

- Make it stand alone: include the original request, the authorized project location accessible to the recipient, relevant repository rules, acceptance checks, and the expected evidence. Do not rely on the recipient seeing this conversation.
- Identify the writer and any dependent work. Do not send two writers to the same files or assume the recipient can use the same OS, tools, or credentials.
- If inspection reveals that the proposed scope cannot satisfy acceptance, revise the brief or ask for a decision. Do not quietly cut a criterion to fit the estimate.
- State whether the recipient may edit, only investigate, or must wait. A read-only brief should not manufacture work products in the repository.

## B. Review the candidate, not the summary

### Before reading for defects

- Require the original request, acceptance criteria, complete scoped diff (including new files), and check records required by the active role. For a preview, identify the build it shows or mark that link unverified.
- Compare the diff with the available source and candidate identity. Match check records to the candidate, command, relevant environment, exit status, and actual output. A commit identifier alone may omit untracked or local changes.
- Distinguish passed, failed, and not run. If a required artifact is missing or mismatched, give `BLOCKED_INCOMPLETE` and name what must be supplied. A required check that ran and failed is not missing evidence.
- Builder supplies the profile's required diff and check-output artifacts, excluding unrelated work and redacting secrets. Reviewer inspects supplied results; it never claims to have executed them.

### Read along the effects

1. Map each criterion to the diff, actual callers, and relevant check. Read enough unchanged context to follow data, trust, and error handling across the changed boundary.
2. Trace the normal journey and the highest-risk reachable failure. Ask what is written, exposed, charged, or left behind if the next step fails, but only where changed behavior makes that path relevant.
3. Check tests for signal: would they fail on the old behavior or if the new guarantee were broken? Look for missing assertions, assertions of mocks only, filtered-out cases, and commands whose output contradicts the summary.
4. Distinguish a changed or newly reachable defect from an unrelated old issue. Report the latter separately only if it affects the decision. Verify the contract before calling a difference a bug.
5. After a fix, inspect the delta and any affected caller or check; bind the verdict to the updated candidate. Preserve the active review-round limit and surface unresolved choices rather than looping.

### Calibrate and report findings

| Severity | Use when                                                                                                           | Avoid                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Blocker  | Credible release-stopping harm or a core acceptance requirement fails in ordinary use                              | Using blocker to mean “I want a different design”           |
| Major    | A concrete path breaks a material contract, loses data, widens access, exposes private content, or breaks recovery | Downgrading serious impact just because the trigger is rare |
| Minor    | A bounded, demonstrable defect with limited impact and a reasonable workaround                                     | Style, speculative refactors, or test quantity preferences  |

Give likelihood separately: **ordinary**, **plausible under stated conditions**, or **rare with named prerequisites**. Explain why. If a premise is unverified, ask for the specific evidence or record an open question; do not present it as a proven defect. Merge findings with the same cause. Zero findings is valid.

```text
<severity> / <likelihood> — <file and line or exact preview step>
When <reachable condition>, <code path> causes <observable result>.
Evidence: <contract and trace, check output, or preview observation>.
Smallest correction: <behavior to restore and the check that proves it>.
```

**Example:** When a save fails during ordinary use, the handler still returns success and the editor closes, hiding the unsaved state. Cite the catch branch and the caller that closes on success. Ask for the failure to propagate and for a check that proves the editor remains open with the draft intact. Do not pad the review with naming suggestions for the same branch.

### Evidence traps that change the verdict

| What you see                                               | What to do                                                                                     |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The suite is green, but relevant tests were skipped        | Record the gap; request the required targeted result if acceptance depends on it               |
| The patch on disk differs from the supplied diff           | Request fresh artifacts; do not blend evidence from two candidates                             |
| A screenshot looks right, but the criterion is interactive | Inspect an authorized preview if available; otherwise say the interaction was not verified     |
| The proposed fix requires a new product decision           | Describe the defect and the choice; do not accept a narrower requirement on the owner's behalf |

## Verdict and stop

Start the review response with one verdict:

| Verdict              | Meaning                                                                          |
| -------------------- | -------------------------------------------------------------------------------- |
| `PASS`               | Required evidence reviewed; no actionable defect found in scope                  |
| `PASS_WITH_NOTES`    | Required evidence reviewed; only non-blocking findings or stated residual limits |
| `NEEDS_FIXES`        | Material defect, failed required check, or unmet acceptance criterion            |
| `BLOCKED_INCOMPLETE` | Required inputs are missing, stale, or cannot be tied to the candidate           |

List material findings first. End with what you inspected, which checks you read versus ran, and what remains unverified. A pass is bounded to the reviewed candidate and scope. No verdict grants additional authority.
