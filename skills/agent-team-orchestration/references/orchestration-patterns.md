# Orchestration Patterns

Read when choosing how to split work across bots or subagents for non-trivial tasks.

## 1. Classify the task before spawning

1. **Coupling between subtasks:**
    - **Pooled** _(independent slices sharing only inputs)_: parallelize freely under a shared return schema.
    - **Sequential** _(B requires A's output)_: run a phased pipeline with a check between stages; do not parallelize A and B.
    - **Reciprocal** _(A and B mutually adjust around one shared invariant or file)_: keep writes in one hot context. Parallel writers create incompatible assumptions.
2. **Uncertainty:**
    - **Low** _(clear spec)_: execute directly in a single track.
    - **High** _(ambiguous design, broad research, elusive bug)_: explore blind in parallel before converging so the team does not lock onto its first plausible idea.
3. **Primary bottleneck:**
    - **Read breadth / research volume**: fan out read-only scouts or finders (3–6).
    - **Blind spots / risk**: isolate one fresh-context reviewer.
    - **Integration throughput**: cap concurrent writers to 2–4 so rebases and reviews stay manageable.

## 2. Topology selector

| Pattern                                         | Best when                                                                                                                                                                         | Fails when                                                                      |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Solo direct**                                 | Coupled work or coherent small-to-medium scope                                                                                                                                    | Broad read surface overflows context or self-review carries high risk           |
| **Parallel fan-out / fan-in**                   | Read-only discovery/research across sub-topics, or disjoint write slices with one synthesizer at the end                                                                          | Shared files, fuzzy seams, or multiple writers editing the same folder          |
| **Phased pipeline**                             | Strict sequential stages (discover -> audit -> synthesize -> verify)                                                                                                              | Unverified errors propagate between stages                                      |
| **Diverge -> Converge**                         | High-uncertainty design, UX, or research synthesis (blind Round 1, then combine preserving tensions)                                                                              | Routine well-specified work (wastes tokens)                                     |
| **Builder + Independent Reviewer (1:1 or N:1)** | Changes admitted by [code-review-and-change-brief](../../code-review-and-change-brief/SKILL.md#set-the-review-gate); follow [verification-and-review](verification-and-review.md) | Running extra review loops instead of triaging, fixing once, and delta-checking |

## 3. Anti-groupthink and flow rules

- **Isolate exploratory work first:** parallel researchers should see the brief and source material, not each other's drafts.
- **Preserve real disagreements when synthesizing:** surface trade-offs and tensions explicitly instead of averaging them away.
- **One writer for shared targets:** when fanning out research (for example, multiple Skill Finders researching sub-topics in parallel), keep fan-out workers read-only/report-only and let **one** final writer synthesize and install into shared folders.
- **Bound critique loops:** most value arrives in the first review round; cap at 1–2 rounds and stop at acceptance.
