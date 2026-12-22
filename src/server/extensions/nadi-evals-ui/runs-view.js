import { downloadGeneratedFile } from "/shell/downloads.js";
import { copyText } from "/shell/ui.js";
import { TrialArtifactsSection } from "./artifacts.js";
import { LifecycleActions } from "./lifecycle.js";
import {
    CASE_LABELS,
    OUTCOME_LABEL,
    RUN_VERDICTS,
    clampConcurrency,
    collectConfigValues,
    deriveRunModel,
    formatLimitsLine,
    formatSandboxLine,
    formatUsageLine,
    formatWhen,
    groupRuns,
    honestTrialStatus,
    isLiveRun,
    readProgress,
    runStatusLabel,
    runStatusTone,
    shortHash,
    uniqueFrozenTrials,
} from "./model.js";

const ANSWER_CAP = 128 * 1024;
const TONE_CLASS = {
    broke: "t-broke",
    error: "t-broke",
    flaky: "t-flaky",
    fixed: "t-fixed",
    not_judged: "t-unjudged",
};

function exportRunJson(run, summary) {
    downloadGeneratedFile({
        filename: `${run.name || run.id || "eval-run"}.json`,
        content: JSON.stringify({ run, summary }, null, 2),
        mime: "application/json",
    });
}

function CaseOutcomeText({ html, row }) {
    if (row.humanLabel) {
        return row.humanLabel.code === "cant_tell"
            ? html`<span class="t-unjudged">Not judged · Can't tell</span>`
            : html`<span class="t-fixed">You: ${row.humanLabel.label}</span>`;
    }

    return html`<span class=${TONE_CLASS[row.outcome] ?? "t-same"}
        >${OUTCOME_LABEL[row.outcome] ?? row.outcome}</span
    >`;
}

const RUN_FILTERS = ["Active", "Errors", "Archived"];

function RunStatus({ html, run }) {
    return html`<span class="ev-row-meta">
        <span class=${`ev-pill ${runStatusTone(run)}`}>${runStatusLabel(run)}</span>
        ${run.archived && html`<span class="ev-pill">Archived</span>`}
    </span>`;
}

function RunLifecycle({ html, nadi, run, archived = run.archived, busy, actions }) {
    return html`<${LifecycleActions}
        key=${run.id}
        html=${html}
        nadi=${nadi}
        archived=${archived}
        disabled=${busy || isLiveRun(run)}
        onArchive=${() => actions.archive(run.id, archived)}
        onDelete=${() => actions.remove(run.id)}
    />`;
}

export function RunRow({ html, nadi, run, busy, onOpen, actions }) {
    const arms = `${run.armCount} ${run.armCount === 1 ? "arm" : "arms"}`;
    const stats = `${formatWhen(run.createdAt, true)} · ${arms} · ${run.finishedTrials}/${run.totalTrials} trials`;
    const timestamp = formatWhen(run.createdAt);

    return html`<div class="ev-row-wrap ev-run-row" data-run-id=${run.id}>
        <button type="button" class="ev-row" onClick=${() => onOpen(run.id)}>
            <span class="ev-row-main">
                <span class="ev-row-title">${run.subject || run.name || run.id}</span>
                <span class="ev-row-sub" title=${timestamp}>${stats}</span>
                <${RunProgress}
                    html=${html}
                    state=${run.state}
                    progress=${{ done: run.finishedTrials ?? 0, total: run.totalTrials ?? 0 }}
                />
            </span>
            <${RunStatus} html=${html} run=${run} />
        </button>
        ${actions && html`<${RunLifecycle} ...${{ html, nadi, run, busy, actions }} />`}
    </div>`;
}

function RunIndexFilters({ html, filter, setFilter, search, setSearch }) {
    return html`<div class="ev-inline ev-run-filters">
        <div class="segmented" role="group" aria-label="Run status filter">
            ${RUN_FILTERS.map(
                (value) =>
                    html`<button
                        key=${value}
                        type="button"
                        class=${value === filter ? "on" : ""}
                        aria-pressed=${value === filter}
                        onClick=${() => setFilter(value)}
                    >
                        ${value}
                    </button>`,
            )}
        </div>
        <input
            type="search"
            aria-label="Search runs"
            placeholder="Search runs"
            value=${search}
            onInput=${(e) => setSearch(e.currentTarget.value)}
        />
    </div>`;
}

function RunsIndex({ html, nadi, state, actions, onSelectRun, onGoSuites, scope }) {
    const { runs, templates, busy } = state;
    const { suiteId, filter, search, clearSuite } = scope;
    const groups = groupRuns(runs, templates, suiteId, filter, search);
    const showEmpty = runs.length === 0;

    return html`<div class="ev-runs-index">
        <${RunIndexFilters} html=${html} ...${scope} />
        ${
            suiteId &&
            html`<div class="ev-pad ev-inline">
                Suite: ${templates.find(({ id }) => id === suiteId)?.name ?? suiteId}
                <button type="button" class="button small text-action" onClick=${clearSuite}>
                    Clear suite filter
                </button>
            </div>`
        }
        ${groups.map(
            ({ id, name, items }) =>
                html`<section key=${id} class="ev-run-group">
                    <h3 class="ev-list-head">
                        ${name}<span class="ev-muted">${items.length}</span>
                    </h3>
                    ${items.map(
                        (run) =>
                            html`<${RunRow}
                                key=${run.id}
                                html=${html}
                                nadi=${nadi}
                                run=${run}
                                busy=${busy}
                                onOpen=${onSelectRun}
                                actions=${actions}
                            />`,
                    )}
                </section>`,
        )}
        ${
            !groups.length &&
            html`<div class="ev-empty">
                <strong>${showEmpty ? "No eval runs yet" : "No matching runs"}</strong>
                ${
                    showEmpty &&
                    html`<span class="ev-muted">Pick a suite to preview cost and start a run.</span>
                        <button
                            type="button"
                            class="button small primary"
                            onClick=${() => onGoSuites()}
                        >
                            Open Suites
                        </button>`
                }
            </div>`
        }
    </div>`;
}

function RunContextBar({ html, nadi, state, actions, onBack, onGoSuites }) {
    const run = state.detail?.run;
    const suite = run && state.templates.find(({ id }) => id === run.templateId);
    const archived = state.runs.find(({ id }) => id === run?.id)?.archived ?? run?.archived;

    return html`<div class="ev-run-context">
        <button type="button" class="button small text-action ev-all-runs" onClick=${onBack}>
            ← All runs
        </button>
        ${
            suite &&
            html`<button
                type="button"
                class="button small text-action ev-suite-link"
                onClick=${() => onGoSuites(suite.id)}
            >
                ${suite.name}
            </button>`
        }
        ${run && !suite && html`<span class="ev-muted">${run.name} · Suite deleted</span>`}
        ${archived && html`<span class="ev-pill">Archived</span>`}
        ${
            run &&
            html`<${RunLifecycle}
                html=${html}
                nadi=${nadi}
                run=${run}
                archived=${archived}
                busy=${state.busy}
                actions=${actions}
            />`
        }
    </div>`;
}

function VerdictSummaryParts({ html, counts }) {
    const parts = [
        counts.broke > 0 && html`<span key="b" class="t-broke">Broke ${counts.broke}</span>`,
        counts.error > 0 && html`<span key="e" class="t-broke">Error ${counts.error}</span>`,
        counts.fixed > 0 && html`<span key="f" class="t-fixed">Fixed ${counts.fixed}</span>`,
        counts.flaky > 0 && html`<span key="k" class="t-flaky">Flaky ${counts.flaky}</span>`,
    ].filter(Boolean);

    if (parts.length === 0) {
        return counts.not_judged > 0 && counts.judged === 0
            ? html`<span class="t-unjudged">Not judged (${counts.not_judged})</span>`
            : html`<span>No regressions · ${counts.same} same</span>`;
    }

    return parts.map((node, i) => (i === 0 ? node : html`<span key=${`s-${i}`}> · </span>${node}`));
}

function VerdictHeadline({ html, Spinner, run, model, progress }) {
    const { total, done } = progress;

    if (run.state === "queued") {
        return html`<span>${runStatusLabel(run)}</span>`;
    }

    if (run.state === "preview") {
        return html`<span>Draft · not run</span>`;
    }

    if (run.state === "running") {
        return html`<span class="ev-inline">
            <${Spinner} label="Eval run in progress" />
            <span>Running ${done}/${total}</span>
        </span>`;
    }

    if (run.state === "paused") {
        return html`<span class="t-flaky">Paused · ${done}/${total} settled</span>`;
    }

    if (run.state === "cancelled") {
        return html`<span>Cancelled · ${done}/${total}</span>`;
    }

    if (model.pair.isSingleArm) {
        return model.counts.judged > 0
            ? html`<span
                  >Single-arm smoke · ${model.counts.same}/${model.counts.judged} passed</span
              >`
            : html`<span class="t-unjudged">Single-arm smoke · not judged</span>`;
    }

    return html`<${VerdictSummaryParts} html=${html} counts=${model.counts} />`;
}

function VerdictPrimaryAction({ html, Icon, run, model, busy, actions, onJump }) {
    const blocked = run.requiresEV1b ?? [];
    const missingPrompts =
        run.executorVersion === "ev1b-v1" &&
        (run.trials ?? []).some((t) => typeof t.materialized?.prompt !== "string");

    if (run.state === "preview") {
        const disabled = busy || blocked.length > 0 || !run.manifestHash || missingPrompts;

        return html`<button
            type="button"
            class="button small primary"
            disabled=${disabled}
            onClick=${actions.approve}
        >
            Approve & Run
        </button>`;
    }

    if (run.state === "queued") {
        return html`<button
            type="button"
            class="button small"
            disabled=${busy}
            onClick=${actions.dequeue}
        >
            Remove from queue
        </button>`;
    }

    if (["running", "paused"].includes(run.state)) {
        const hasPending = (run.trials ?? []).some((t) => t.phase === "pending");

        return html`<div class="ev-inline">
            ${
                run.state === "paused" &&
                hasPending &&
                actions.resume &&
                html`<button
                    type="button"
                    class="button small primary"
                    disabled=${busy}
                    onClick=${actions.resume}
                >
                    Continue
                </button>`
            }
            <button
                type="button"
                class="button small danger"
                disabled=${busy}
                onClick=${actions.stop}
            >
                <${Icon} name="stop" size=${13} /><span>Stop</span>
            </button>
        </div>`;
    }

    if (model.counts.unjudged > 0) {
        return html`<button type="button" class="button small primary" onClick=${onJump}>
            Review unjudged (${model.counts.unjudged})
        </button>`;
    }

    return null;
}

function RunCoverage({ html, run, model }) {
    const { pair, counts, rows, passK, passAll, passAny } = model;
    const subject = run.spec?.subject || run.name || run.templateId || run.id;
    const rates =
        passK > 1 && passAll != null && passAny != null
            ? `pass^${passK} ${passAll} · pass@${passK} ${passAny}`
            : "";

    return html`<div class="ev-coverage">
        <span>${subject}</span>
        <span class="ev-mono">${counts.judged}/${rows.length} judged</span>
        ${rates && html`<span class="ev-mono">${rates}</span>`}
        ${!pair.isSingleArm && html`<span>${pair.armAName} → ${pair.armBName}</span>`}
    </div>`;
}

function RunProgress({ html, state, progress }) {
    if (state !== "running" && state !== "paused") {
        return null;
    }

    const { done, total } = progress;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

    return html`<div
        class="ev-progress"
        role="progressbar"
        aria-label="Trials settled"
        aria-valuenow=${pct}
        aria-valuemin="0"
        aria-valuemax="100"
    >
        <div
            class=${`ev-progress-fill${state === "paused" ? " warn" : ""}`}
            style=${`width: ${pct}%`}
        ></div>
    </div>`;
}

function ChallengerPicker({ html, pair, onChange }) {
    if (pair.challengers.length <= 1) {
        return null;
    }

    return html`<label class="ev-compare-pick">
        <span class="ev-muted">vs</span>
        <select
            value=${String(pair.challengerIdx)}
            onChange=${(e) => onChange(Number(e.currentTarget.value))}
        >
            ${pair.challengers.map(
                (arm) => html`<option key=${arm.index} value=${arm.index}>${arm.name}</option>`,
            )}
        </select>
    </label>`;
}

function VerdictHead({ html, nadi, run, summary, model, busy, onChallenger, actions, onJump }) {
    const progress = readProgress(run, summary);
    const rightBadge =
        model.tokenDelta || (run.executorVersion === "ev1b-v1" ? "EV1b Docker" : "Prompt-only");
    const netAllow = (run.trials ?? []).some((t) => (t.ev1b ?? t.ev1bConfig)?.network === "allow");
    const blocked = run.requiresEV1b ?? [];
    const verdict = run.rating?.verdict;

    return html`<div class="ev-head">
        <div class="ev-head-top">
            <div class="ev-verdict">
                <${VerdictHeadline}
                    html=${html}
                    Spinner=${nadi.Spinner}
                    run=${run}
                    model=${model}
                    progress=${progress}
                />
            </div>
            <span class="ev-mono ev-muted">${rightBadge}</span>
        </div>
        <${RunCoverage} html=${html} run=${run} model=${model} />
        <${RunProgress} html=${html} state=${run.state} progress=${progress} />
        ${
            netAllow &&
            run.state === "preview" &&
            html`<div class="ev-notice warn" role="alert">
                Network allowed — less reproducible; host MCP broker reachable if listed.
            </div>`
        }
        ${
            blocked.length > 0 &&
            html`<div class="ev-notice err" role="alert">
                Blocked in prompt-only mode: ${blocked.join("; ")}
            </div>`
        }
        <div class="ev-head-actions">
            <${VerdictPrimaryAction}
                html=${html}
                Icon=${nadi.Icon}
                run=${run}
                model=${model}
                busy=${busy}
                actions=${actions}
                onJump=${onJump}
            />
            <${ChallengerPicker} html=${html} pair=${model.pair} onChange=${onChallenger} />
            ${verdict && html`<span class="ev-muted ev-mono ev-head-tag">Verdict: ${verdict}</span>`}
        </div>
    </div>`;
}

function promptBudgetFacts({ maxOutputTokens, perTrialSeconds }) {
    return [
        maxOutputTokens == null ? null : `max ${maxOutputTokens} tok`,
        perTrialSeconds == null ? null : `${perTrialSeconds}s`,
    ].filter(Boolean);
}

function dockerTrialBudgetFacts(limits, outputQualifier = "") {
    if (!limits) {
        return [];
    }

    const { maxRounds, maxTokens, maxOutputTokens, maxSeconds } = limits;
    const facts = [
        `${maxRounds} max rounds / trial`,
        `${maxTokens.toLocaleString("en-US")} total tokens / trial`,
    ];

    if (maxOutputTokens != null) {
        facts.push(
            `${maxOutputTokens.toLocaleString("en-US")} output tokens / trial${outputQualifier}`,
        );
    }

    facts.push(`${maxSeconds}s limit / trial`);

    return facts;
}

function previewBudgetFacts(approvalBudget, cost) {
    if (!approvalBudget) {
        return promptBudgetFacts(cost);
    }

    return [
        `${approvalBudget.maxRoundsAcrossTrials} max rounds (all trials)`,
        ...dockerTrialBudgetFacts(approvalBudget.maxBudgetPerTrial, " (where set)"),
    ];
}

function FrozenChecks({ html, checks }) {
    if (!checks?.length) {
        return null;
    }

    return html`<span class="ev-faint">Shell checks (${checks.length})</span>
        <pre class="ev-pre" data-no-swipe="">
${checks
                .map(({ command, seconds }) => `${command}${seconds ? ` (${seconds}s)` : ""}`)
                .join("\n")}</pre>`;
}

function FrozenInputsList({ html, spec, trials }) {
    const items = uniqueFrozenTrials(spec, trials);

    if (items.length === 0) {
        return html`<p class="ev-muted">No frozen inputs stored for this run.</p>`;
    }

    const checks = new Map(trials.map((t) => [`${t.caseIndex}:${t.arm}`, t.previewChecks]));

    return html`<div class="ev-fold-item">
        ${items.map((e) => {
            const mat = e.materialized;
            const facts = e.ev1b
                ? [
                      `net: ${e.ev1b.network ?? "deny"}`,
                      `sandbox: ${formatSandboxLine(e.ev1b.sandbox)}`,
                      ...dockerTrialBudgetFacts(e.ev1b.limits),
                  ]
                : promptBudgetFacts(mat);

            return html`<div key=${e.key} class="ev-frozen-item">
                <div class="ev-head-top">
                    <strong
                        >${e.caseName} · ${e.armName}${e.count > 1 ? ` (×${e.count})` : ""}</strong
                    >
                    <span class="ev-mono ev-muted"
                        >${mat.model || ""}${mat.thinking ? ` · ${mat.thinking}` : ""}</span
                    >
                </div>
                ${facts.length > 0 && html`<div class="ev-mono ev-muted">${facts.join(" · ")}</div>`}
                <${FrozenChecks} html=${html} checks=${checks.get(e.key)} />
                <span class="ev-faint">System prompt</span>
                <pre class="ev-pre" data-no-swipe="">${mat.systemPrompt || "(none)"}</pre>
                <span class="ev-faint">User prompt</span>
                <pre class="ev-pre" data-no-swipe="">${mat.prompt ?? ""}</pre>
            </div>`;
        })}
    </div>`;
}

function PreviewFacts({ html, run, spec, trials, cost }) {
    const caps = collectConfigValues(spec, trials);
    const dimensions = `${spec.arms?.length ?? 0} × ${spec.cases?.length ?? 0} × ${spec.runs ?? 1}`;
    const budget = previewBudgetFacts(run.approvalBudget, cost);
    const concurrency =
        run.executorVersion === "ev1b-v1" ? clampConcurrency(run.concurrency) : null;

    return html`<div class="ev-preview-facts ev-mono">
        <span>${cost.trials ?? trials.length} trials (${dimensions})</span>
        ${budget.map((fact) => html`<span key=${fact}>${fact}</span>`)}
        ${concurrency && html`<span>${concurrency} parallel</span>`}
        <span>net: ${caps.network}</span>
        ${caps.models.length > 0 && html`<span>${caps.models.join(", ")}</span>`}
    </div>`;
}

function PreviewStrip({ html, nadi, run }) {
    const [open, setOpen] = nadi.useState(false);

    if (run.state !== "preview") {
        return null;
    }

    const { spec = {}, cost = {}, trials = [] } = run;
    const items = uniqueFrozenTrials(spec, trials);

    return html`<div class="ev-preview-strip">
        <${PreviewFacts} html=${html} run=${run} spec=${spec} trials=${trials} cost=${cost} />
        ${cost.caveat && html`<p class="ev-muted">${cost.caveat}</p>`}
        <button
            type="button"
            class="ev-fold-btn"
            aria-expanded=${open}
            onClick=${() => setOpen((v) => !v)}
        >
            <${nadi.Icon} name="chevron" size=${13} class="ev-chev" />
            <span>Inspect frozen inputs (${items.length})</span>
            <span class="ev-mono ev-muted">${shortHash(run.manifestHash)}</span>
        </button>
        ${open && html`<${FrozenInputsList} html=${html} spec=${spec} trials=${trials} />`}
    </div>`;
}

function commandFailurePreview({ error, log }) {
    const lines = (error || log || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    return (
        (error ? lines.slice(0, 3) : lines.slice(-3)).join("\n") || "Command failed without output."
    );
}

function CommandCheckItem({ html, Icon, useState, chk }) {
    const [open, setOpen] = useState(false);
    const ok = chk.exitCode === 0 && !chk.error;
    const firstLine = chk.command.split(/\r?\n/, 1)[0].trim();

    return html`<div class="ev-fold-item">
        <button
            type="button"
            class="ev-fold-btn"
            aria-expanded=${open}
            onClick=${() => setOpen((v) => !v)}
        >
            <${Icon} name="chevron" size=${12} class="ev-chev" />
            <span class=${`ev-mono ${ok ? "t-fixed" : "t-broke"}`}
                >${chk.exitCode != null ? `exit ${chk.exitCode}` : "err"}</span
            >
            <code class="ev-mono ev-cmd-text">${firstLine}</code>
        </button>
        ${!open && !ok && html`<p class="ev-check-error ev-clamp ev-mono t-broke">${commandFailurePreview(chk)}</p>`}
        ${
            open &&
            html`<div class="ev-fold-item">
                <pre class="ev-pre" data-no-swipe="">${chk.command}</pre>
                <div class="ev-muted">
                    ${chk.frozenEntry ? "Frozen launcher · workspace-dependent" : "Workspace-dependent"}
                </div>
                ${chk.error && html`<div class="error-box small">${chk.error}</div>`}
                <pre class="ev-pre" data-no-swipe="">${chk.log || "(no output)"}</pre>
            </div>`
        }
    </div>`;
}

function TrialChecksBlock({ html, nadi, trial }) {
    const [diffOpen, setDiffOpen] = nadi.useState(false);
    const checks = trial.checks ?? [];
    const cmds = trial.commandChecks ?? [];
    const asserts = trial.fileAssertions ?? [];
    const diff = trial.diffSummary;

    if (!checks.length && !cmds.length && !asserts.length && !diff) {
        return null;
    }

    return html`<div class="ev-subblock">
        ${checks.map(
            (c, i) =>
                html`<div key=${`c-${i}`} class="ev-check-line">
                    <span class=${c.passed ? "t-fixed" : "t-broke"}
                        >${c.passed ? "Pass" : "Fail"}</span
                    >
                    <span class="ev-mono">${c.name}</span>
                    ${c.detail && html`<span class="ev-muted">${c.detail}</span>`}
                </div>`,
        )}
        ${cmds.map(
            (chk, i) =>
                html`<${CommandCheckItem}
                    key=${`cmd-${i}`}
                    html=${html}
                    Icon=${nadi.Icon}
                    useState=${nadi.useState}
                    chk=${chk}
                />`,
        )}
        ${asserts.map(
            (a, i) =>
                html`<div key=${`a-${i}`} class="ev-check-line">
                    <span class=${a.passed ? "t-fixed" : "t-broke"}
                        >${a.passed ? "Pass" : "Fail"}</span
                    >
                    <code class="ev-mono">${a.path}</code>
                    ${a.detail && html`<span class="ev-muted">${a.detail}</span>`}
                </div>`,
        )}
        ${
            diff &&
            html`<div class="ev-fold-item">
                <button
                    type="button"
                    class="ev-fold-btn"
                    aria-expanded=${diffOpen}
                    onClick=${() => setDiffOpen((v) => !v)}
                >
                    <${nadi.Icon} name="chevron" size=${13} class="ev-chev" />
                    <span>Workspace diff (${diff.filesChanged} files)</span>
                </button>
                ${diffOpen && html`<pre class="ev-pre" data-no-swipe="">${diff.preview || "(no changes)"}</pre>`}
            </div>`
        }
    </div>`;
}

function TrialRepeats({ html, trials, index, onSelect }) {
    if (trials.length <= 1) {
        return null;
    }

    return html`<div class="ev-rep-tabs" role="group" aria-label="Repetitions">
        ${trials.map(
            (t, i) =>
                html`<button
                    key=${t.id ?? i}
                    type="button"
                    class=${`ev-rep-btn${i === index ? " on" : ""}`}
                    aria-pressed=${i === index}
                    onClick=${() => onSelect(i)}
                >
                    #${t.repetition ?? i + 1}
                </button>`,
        )}
    </div>`;
}

function TrialAnswerMeta({ html, trial }) {
    const status = honestTrialStatus(trial);

    return html`<div class="ev-ans-meta ev-mono ev-muted">
        <span>${status === "not_judged" ? "not judged" : status}</span>
        <span>${formatUsageLine(trial.usage)}</span>
        ${typeof trial.rounds === "number" && html`<span>${trial.rounds} rounds</span>`}
        ${trial.seconds != null && html`<span>${trial.seconds.toFixed(1)}s</span>`}
    </div>`;
}

function TrialIssue({ html, trial }) {
    if (honestTrialStatus(trial) === "error") {
        const detail = trial.detail ? ` · ${trial.detail}` : "";

        return html`<div class="error-box small ev-trial-error">
            <strong>${trial.outcome}</strong>${detail}
        </div>`;
    }

    return trial?.detail ? html`<div class="error-box small">${trial.detail}</div>` : null;
}

function TrialAnswer({ html, nadi, runId, trial }) {
    const answer = typeof trial?.answer === "string" ? trial.answer : null;
    const shown =
        answer?.length > ANSWER_CAP ? `${answer.slice(0, ANSWER_CAP)}\n… [truncated]` : answer;
    const placeholder = trial?.phase === "dispatching" ? "Running…" : "No answer recorded yet.";

    return html`
        <${TrialIssue} html=${html} trial=${trial} />
        ${trial && html`<${TrialAnswerMeta} html=${html} trial=${trial} />`}
        ${
            shown === null
                ? html`<div class="ev-muted">${placeholder}</div>`
                : html`<div class="ev-ans-body">${shown || "(empty answer)"}</div>`
        }
        ${trial && html`<${TrialChecksBlock} html=${html} nadi=${nadi} trial=${trial} />`}
        ${
            trial &&
            html`<${TrialArtifactsSection}
                html=${html}
                nadi=${nadi}
                runId=${runId}
                trialId=${trial.id}
                artifacts=${trial.artifacts}
            />`
        }
    `;
}

function ArmAnswerCard({ html, nadi, runId, prefix, armName, stats, trials }) {
    const [index, setIndex] = nadi.useState(0);
    const trial = trials[index] ?? trials[0];

    return html`<div class="ev-ans">
        <div class="ev-ans-head">
            <div class="ev-inline">
                <strong>${prefix} · ${armName}</strong>
                <${TrialRepeats}
                    html=${html}
                    trials=${trials}
                    index=${index}
                    onSelect=${setIndex}
                />
            </div>
            <span class="ev-mono ev-muted">${stats.label}</span>
        </div>
        <${TrialAnswer} key=${trial?.id} html=${html} nadi=${nadi} runId=${runId} trial=${trial} />
    </div>`;
}

function CasePrompt({ html, nadi, prompt }) {
    const [open, setOpen] = nadi.useState(false);
    const long = prompt?.length > 240 || prompt?.split("\n", 5).length > 4;

    return html`<div class="ev-prompt-box">
        <span class="ev-faint">Prompt</span>
        <div class=${long && !open ? "ev-prompt-text ev-clamp" : "ev-prompt-text"}>
            ${prompt || "(no prompt)"}
        </div>
        ${
            long &&
            html`<button
                type="button"
                class="button small text-action"
                aria-expanded=${open}
                onClick=${() => setOpen(!open)}
            >
                ${open ? "Collapse" : "Show full prompt"}
            </button>`
        }
    </div>`;
}

function CaseDetailCanvas({ html, nadi, run, model, row, busy, onRateCase }) {
    const showReview =
        !["queued", "preview"].includes(run.state) &&
        (row.outcome === "not_judged" || Boolean(row.humanLabel));
    const currentCode = row.humanLabel?.code ?? "";

    return html`<div class="ev-detail flat">
        <${CasePrompt} key=${row.caseIndex} html=${html} nadi=${nadi} prompt=${row.prompt} />
        <div class="ev-answers">
            <${ArmAnswerCard}
                html=${html}
                nadi=${nadi}
                runId=${run.id}
                prefix="A"
                armName=${model.pair.armAName}
                stats=${row.statsA}
                trials=${row.trialsA}
            />
            ${
                !model.pair.isSingleArm &&
                html`<${ArmAnswerCard}
                    html=${html}
                    nadi=${nadi}
                    runId=${run.id}
                    prefix="B"
                    armName=${model.pair.armBName}
                    stats=${row.statsB}
                    trials=${row.trialsB}
                />`
            }
        </div>
        <div class=${`ev-evidence-line ${row.outcome}`}>${row.evidence}</div>
        ${
            showReview &&
            html`<div class="ev-review-bar" role="group" aria-label="Your verdict for this case">
                <span class="ev-faint">Label</span>
                ${CASE_LABELS.map(
                    (opt) =>
                        html`<button
                            key=${opt.code}
                            type="button"
                            class="button small ev-rate-btn"
                            aria-pressed=${currentCode === opt.code}
                            disabled=${busy}
                            onClick=${() => onRateCase(row.caseIndex, opt.code, model.pair.armBName)}
                        >
                            ${opt.label}
                        </button>`,
                )}
            </div>`
        }
    </div>`;
}

function RunVerdictForm({ html, nadi, run, busy, onRate }) {
    const [verdict, setVerdict] = nadi.useState(run.rating?.verdict ?? "");
    const [note, setNote] = nadi.useState(run.rating?.note ?? "");

    nadi.useEffect(() => {
        setVerdict(run.rating?.verdict ?? "");
        setNote(run.rating?.note ?? "");
    }, [run.id, run.rating?.verdict, run.rating?.note]);

    if (["queued", "preview"].includes(run.state)) {
        return null;
    }

    const submit = (e) => {
        e.preventDefault();

        if (verdict) {
            onRate(verdict, note);
        }
    };

    return html`<form class="ev-verdict-form-wrap" onSubmit=${submit}>
        <span class="ev-faint">Overall run verdict</span>
        <div class="ev-inline" role="group" aria-label="Overall verdict">
            ${RUN_VERDICTS.map(
                (opt) =>
                    html`<button
                        key=${opt}
                        type="button"
                        class="button small ev-rate-btn"
                        aria-pressed=${verdict === opt}
                        disabled=${busy}
                        onClick=${() => setVerdict(opt)}
                    >
                        ${opt}
                    </button>`,
            )}
        </div>
        <div class="ev-verdict-row">
            <input
                maxlength="500"
                placeholder="Short note on what changed or held up…"
                value=${note}
                disabled=${busy}
                onInput=${(e) => setNote(e.currentTarget.value)}
            />
            <button type="submit" class="button small" disabled=${busy || !verdict}>
                Save verdict
            </button>
        </div>
    </form>`;
}

function RunMetadata({ html, run }) {
    const spec = run.spec;
    const budget = `${formatLimitsLine(spec?.base?.limits)} · ${run.trials?.length ?? 0} trials`;

    return html`<dl class="ev-kv">
        <dt>Run</dt>
        <dd class="ev-mono">${run.id} · ${run.executorVersion}</dd>
        <dt>Arms</dt>
        <dd>${(spec?.arms ?? []).map((a) => a.name).join(" → ") || "—"}</dd>
        <dt>Budget</dt>
        <dd class="ev-mono">${budget}</dd>
        <dt>Manifest</dt>
        <dd class="ev-mono">${shortHash(run.manifestHash)} · ${formatWhen(run.createdAt)}</dd>
    </dl>`;
}

function ReportActions({ html, nadi, run, summary, markdown, busy, onRegrade }) {
    const canRegrade = onRegrade && ["done", "paused", "cancelled"].includes(run.state);
    const copyMd = () =>
        void copyText(markdown).then(
            () => nadi.notify("info", "Markdown report copied"),
            (err) => nadi.notify("error", err?.message ?? "Could not copy."),
        );

    return html`<div class="ev-inline">
        ${
            markdown &&
            html`<button type="button" class="button small" onClick=${copyMd}>
                <${nadi.Icon} name="copy" size=${13} /><span>Copy Markdown</span>
            </button>`
        }
        <button type="button" class="button small" onClick=${() => exportRunJson(run, summary)}>
            <${nadi.Icon} name="download" size=${13} /><span>Export JSON</span>
        </button>
        ${
            canRegrade &&
            html`<button type="button" class="button small" disabled=${busy} onClick=${onRegrade}>
                Regrade offline (0 calls)
            </button>`
        }
    </div>`;
}

function RunExtraFold({ html, nadi, label, children }) {
    const [open, setOpen] = nadi.useState(false);

    return html`<div class="ev-fold-item">
        <button
            type="button"
            class="ev-fold-btn"
            aria-expanded=${open}
            onClick=${() => setOpen((v) => !v)}
        >
            <${nadi.Icon} name="chevron" size=${13} class="ev-chev" />
            <span>${label}</span>
        </button>
        ${open && children}
    </div>`;
}

function RunDetailsFold({ html, nadi, run, summary, markdown, busy, actions }) {
    const [open, setOpen] = nadi.useState(false);

    return html`<div class="ev-fold-strip">
        <div class="ev-row-wrap">
            <button
                type="button"
                class="ev-row ev-fold-row"
                aria-expanded=${open}
                onClick=${() => setOpen((v) => !v)}
            >
                <${nadi.Icon} name="chevron" size=${14} class="ev-chev" />
                <span class="ev-row-title">Run details & frozen source</span>
                <span class="ev-mono ev-muted">${shortHash(run.id)}</span>
            </button>
            ${
                open &&
                html`<div class="ev-meta-body">
                    <${RunMetadata} html=${html} run=${run} />
                    <${ReportActions}
                        html=${html}
                        nadi=${nadi}
                        run=${run}
                        summary=${summary}
                        markdown=${markdown}
                        busy=${busy}
                        onRegrade=${actions.regrade}
                    />
                    <${RunVerdictForm}
                        html=${html}
                        nadi=${nadi}
                        run=${run}
                        busy=${busy}
                        onRate=${actions.rate}
                    />
                    ${
                        markdown &&
                        html`<${RunExtraFold} html=${html} nadi=${nadi} label="Raw Markdown report">
                            <pre class="ev-pre ev-md-pre" data-no-swipe="">${markdown}</pre>
                        <//>`
                    }
                    ${
                        run.state !== "preview" &&
                        html`<${RunExtraFold}
                            html=${html}
                            nadi=${nadi}
                            label="Frozen trial prompts"
                        >
                            <${FrozenInputsList}
                                html=${html}
                                spec=${run.spec}
                                trials=${run.trials}
                            />
                        <//>`
                    }
                </div>`
            }
        </div>
    </div>`;
}

function CaseList({ html, model, selected, onSelect }) {
    return html`<div class="ev-split-list" aria-label="Cases">
        ${model.rows.map((row) => {
            const current = row === selected;
            const repeats = model.pair.isSingleArm
                ? `A ${row.repeatsA}`
                : `A ${row.repeatsA} · B ${row.repeatsB}`;

            return html`<div key=${row.caseIndex} class="ev-row-wrap">
                <button
                    type="button"
                    class="ev-row"
                    data-selected=${current}
                    aria-current=${current ? "true" : undefined}
                    onClick=${() => onSelect(row.caseIndex)}
                >
                    <span class="ev-row-main">
                        <span class="ev-row-title">${row.name}</span>
                        <span class="ev-row-sub ev-mono">${repeats}</span>
                    </span>
                    <span class="ev-row-meta"><${CaseOutcomeText} html=${html} row=${row} /></span>
                </button>
            </div>`;
        })}
    </div>`;
}

function CaseSplit({
    html,
    nadi,
    run,
    model,
    row,
    busy,
    navigation,
    onSelect,
    onBack,
    onRateCase,
}) {
    const backBar = nadi.useRef(null);

    nadi.useLayoutEffect(() => {
        const bar = backBar.current;

        if (bar?.getClientRects().length) {
            bar.scrollIntoView({ block: "nearest" });
        }
    }, [navigation.mobileView, row?.caseIndex]);

    if (!row) {
        return null;
    }

    return html`<div class="ev-split" data-mobile-view=${navigation.mobileView}>
        <${CaseList} html=${html} model=${model} selected=${row} onSelect=${onSelect} />
        <div class="ev-split-detail">
            <div class="ev-mobile-back" ref=${backBar}>
                <button type="button" class="button small text-action" onClick=${onBack}>
                    ← All cases
                </button>
                <span class="ev-muted ev-truncate">${row.name}</span>
            </div>
            <${CaseDetailCanvas}
                key=${`${row.caseIndex}:${model.pair.challengerIdx}`}
                html=${html}
                nadi=${nadi}
                run=${run}
                model=${model}
                row=${row}
                busy=${busy}
                onRateCase=${onRateCase}
            />
        </div>
    </div>`;
}

function focusNavigation(focusCase, rows) {
    const id = focusCase == null || focusCase === "" ? null : Number(focusCase);
    const found = rows.some((row) => row.caseIndex === id);

    return { caseIndex: found ? id : null, mobileView: found ? "detail" : "list" };
}

function useCaseNavigation(nadi, focusCase, rows) {
    const [navigation, setNavigation] = nadi.useState(() => focusNavigation(focusCase, rows));
    const lastFocus = nadi.useRef(focusCase);

    nadi.useLayoutEffect(() => {
        if (!Object.is(lastFocus.current, focusCase)) {
            lastFocus.current = focusCase;
            setNavigation(focusNavigation(focusCase, rows));
        }
    }, [focusCase, rows]);

    return [navigation, setNavigation];
}

function RunWorkspace({ html, nadi, state, focusCase, actions, error }) {
    const { detail, localCaseLabels, busy } = state;
    const { run, summary, markdown } = detail;
    const [challenger, setChallenger] = nadi.useState(null);
    const labels = localCaseLabels[run.id];
    const model = nadi.useMemo(
        () => deriveRunModel(run, summary, labels, challenger),
        [run, summary, labels, challenger],
    );
    const [navigation, setNavigation] = useCaseNavigation(nadi, focusCase, model.rows);
    const row = model.rows.find((c) => c.caseIndex === navigation.caseIndex) ?? model.rows[0];

    const select = (caseIndex) => setNavigation({ caseIndex, mobileView: "detail" });

    const jump = () => {
        const target = model.rows.find((c) => c.outcome === "not_judged" && !c.isJudged);

        if (target) {
            select(target.caseIndex);
        }
    };

    return html`<div class="ev-runs-wrap" data-mobile-view=${navigation.mobileView}>
        <div class="ev-run-overview">
            <${VerdictHead}
                html=${html}
                nadi=${nadi}
                run=${run}
                summary=${summary}
                model=${model}
                busy=${busy}
                onChallenger=${setChallenger}
                actions=${actions}
                onJump=${jump}
            />
            <${PreviewStrip} html=${html} nadi=${nadi} run=${run} />
        </div>
        ${error}
        <${CaseSplit}
            html=${html}
            nadi=${nadi}
            run=${run}
            model=${model}
            row=${row}
            busy=${busy}
            navigation=${navigation}
            onSelect=${select}
            onBack=${() => setNavigation((view) => ({ ...view, mobileView: "list" }))}
            onRateCase=${actions.rateCase}
        />
        <${RunDetailsFold}
            html=${html}
            nadi=${nadi}
            run=${run}
            summary=${summary}
            markdown=${markdown}
            busy=${busy}
            actions=${actions}
        />
    </div>`;
}

export function RunsView({
    html,
    nadi,
    state,
    focusCase,
    actions,
    onSelectRun,
    onGoSuites,
    suiteFilter,
}) {
    const { selectedRunId, detail, errors } = state;
    const [filter, setFilter] = nadi.useState("Active");
    const [search, setSearch] = nadi.useState("");
    const [suiteId, clearSuite] = suiteFilter;

    if (!selectedRunId) {
        return html`<${RunsIndex}
            html=${html}
            nadi=${nadi}
            state=${state}
            actions=${actions}
            onSelectRun=${onSelectRun}
            onGoSuites=${onGoSuites}
            scope=${{ filter, setFilter, search, setSearch, suiteId, clearSuite }}
        />`;
    }

    const error =
        errors.detail &&
        html`<div class="ev-pad">
            <div class="error-box" role="alert">${errors.detail}</div>
        </div>`;

    return html`
        <${RunContextBar}
            html=${html}
            nadi=${nadi}
            state=${state}
            actions=${actions}
            onBack=${() => {
                clearSuite();
                onSelectRun(null);
            }}
            onGoSuites=${onGoSuites}
        />
        ${
            detail
                ? html`<${RunWorkspace}
                      key=${selectedRunId}
                      html=${html}
                      nadi=${nadi}
                      state=${state}
                      focusCase=${focusCase}
                      actions=${actions}
                      error=${error}
                  />`
                : error ||
                  html`<div class="ev-pad"><${nadi.Loader} label="Loading eval run" /></div>`
        }
    `;
}
