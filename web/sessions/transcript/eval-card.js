import { h } from "preact";
import { useState } from "preact/hooks";
import { usePoll } from "../stream/poll.js";
import { html, duration, Icon } from "../../shell/ui.js";
import { openPage, whenModuleLoaded } from "../../extensions/extension-ui.js";
import { api, attempt, canSteer, notify, store } from "../stream/store.js";
import { plural } from "./turns.js";

export function ApprovalSubject({ approval, cut }) {
    const evalInputs = !cut && evalApprovalInputs(approval);

    if (evalInputs) {
        return html`<${EvalApprovalSummary} ...${evalInputs} />`;
    }

    return html`<pre class="cmd">${approval.tool === "bash" && html`<span class="cmd-sign">$ </span>`}${approval.subject}</pre>`;
}

function evalApprovalInputs({ tool, subject }) {
    const start = subject.indexOf("\n{");

    if (tool !== "eval_run" || !subject.startsWith('Run eval "') || start < 0) {
        return null;
    }

    const json = subject.slice(start + 1);

    try {
        const inputs = JSON.parse(json);

        return inputs?.base && Array.isArray(inputs.arms) && Array.isArray(inputs.cases)
            ? { inputs, json }
            : null;
    } catch {
        return null; // An unrecognized payload still shows the original subject.
    }
}

const evalTextPreview = (text) => (text.length > 220 ? `${text.slice(0, 220).trimEnd()}…` : text);

const evalArmSetting = (value, base) =>
    value === undefined ? `${base ?? "Default"} (inherited)` : `${value} (explicit)`;

const evalConfiguredList = (values) => values && (values.join(", ") || "None");

function approvalConfigRows([label, { instructions, settings, tools, mcp } = {}, start]) {
    const fields = {
        Prompt: instructions?.prompt,
        "Profile prompt": instructions?.profilePrompt,
        Tools: evalConfiguredList(tools?.agent),
        "Tool declarations": tools?.declarations,
        MCP: evalConfiguredList(mcp),
        Codemode: String(settings?.codemode ?? ""),
        "Instruction files": evalConfiguredList(instructions?.files),
        "Starting files": evalConfiguredList(start?.files),
        Fixture: start?.fixture,
        Repository: start?.repo,
    };

    return Object.entries(fields)
        .filter(([, value]) => value)
        .map(
            ([name, value]) => html`<li key=${`${label}:${name}`}>
            <strong>${label} · ${name}:</strong>${" "}${evalTextPreview(value)}
        </li>`,
        );
}

function EvalApprovalSummary({ inputs, json }) {
    const { base, arms, cases, trials } = inputs;
    const repetitions = trials / (arms.length * cases.length);
    const repeats = repetitions > 1 ? ` × ${plural(repetitions, "repetition")}` : "";
    const rows = [
        ["Base", base],
        ...arms.map(({ name, overrides }) => [`Arm ${name}`, overrides]),
        ...cases.map(({ name, requirements, start }) => [`Case ${name}`, requirements, start]),
    ].flatMap(approvalConfigRows);

    return html`<div class="eval-approval-summary">
        <div>
            <strong>${inputs.name}</strong>
            <div class="muted">${evalTextPreview(inputs.subject)}</div>
        </div>
        ${cases.map(
            ({ name, task }) => html`<div key=${name}>
            <strong>Task · ${name}</strong>
            <div class="eval-approval-preview">${evalTextPreview(task)}</div>
        </div>`,
        )}
        <div aria-label="Eval arm defaults">
            <strong>Arm defaults (before case requirements)</strong>
            ${arms.map(
                ({ name, overrides = {}, baseline }) => html`<div key=${name}>
                <strong>${name}${baseline ? " (baseline)" : ""}:</strong>
                ${evalArmSetting(overrides.model, base.model)} · ${evalArmSetting(overrides.thinking, base.thinking)}
            </div>`,
            )}
        </div>
        <div>
            <strong>Runs:</strong> ${trials} (${plural(arms.length, "arm")} × ${plural(cases.length, "case")}${repeats})<br />
            <strong>Concurrency:</strong> ${inputs.concurrency} · <strong>Network:</strong> ${inputs.network}
        </div>
        <div>
            <strong>Tools, MCP, files and prompts</strong>
            <div class="muted">Configured values, where set. See JSON for the full inputs.</div>
            ${rows.length > 0 && html`<ul class="eval-approval-config">${rows}</ul>`}
        </div>
        <details>
            <summary>View exact JSON</summary>
            <pre class="output">${json}</pre>
        </details>
    </div>`;
}

const canSeeEvalLab = () =>
    store.state.me?.role === "owner" && store.state.me?.sessions === undefined;
const runPath = (id) => `x/nadi-evals/runs/${encodeURIComponent(id)}`;

let pendingLabOpen;

function openLab(params) {
    if (!pendingLabOpen) {
        void whenModuleLoaded("nadi-evals").then(() => {
            const target = pendingLabOpen;

            pendingLabOpen = undefined;

            if (!openPage("nadi-evals", "evals", target)) {
                notify("warning", "Eval Lab is unavailable. Check Settings → Extensions.");
            }
        });
    }

    pendingLabOpen = params;
}

const evalMode = (mode) => (mode === "computer" ? "Computer" : "Prompt");

export function evalApproval(props) {
    const parsed = evalApprovalInputs(props.approval);

    return parsed?.inputs.runId
        ? h(EvalApprovalCard, { key: props.approval.id, ...props, ...parsed })
        : null;
}

function EvalApprovalCard({ inputs, json, attribution, busy, answer, ownCall, ownerOverride }) {
    const network = inputs.network === "allow";
    const mode = inputs.executor === "ev1b-v1" ? "Computer" : "Prompt";
    const detail = `${mode} · network ${network ? "on" : "off"}`;

    return html`<div
        class=${`approval eval-card${network ? " warn" : ""}`}
        data-part="approval"
        data-state="ready"
    >
        ${attribution}
        <${EvalHead} title=${`Run eval · ${inputs.name}`} status=${plural(inputs.trials, "trial")} />
        <${EvalMeta} title=${inputs.arms.map(({ name }) => name).join(" → ")} detail=${detail} />
        <details>
            <summary>Inspect inputs</summary>
            <${EvalApprovalSummary} inputs=${inputs} json=${json} />
        </details>
        <div class="eval-card-actions">
            ${ownCall && html`<span class="muted small">Waiting for the owner to approve.</span>`}
            ${(ownerOverride ?? canSteer()) && html`<${CardButton} kind="deny" busy=${busy} onClick=${() => answer(false)}>Cancel<//>`}
            ${!ownCall && html`<${CardButton} busy=${busy} onClick=${() => openLab({ tab: "suites" })}>Edit<//>`}
            ${!ownCall && html`<${CardButton} kind="primary" busy=${busy} onClick=${() => answer(true)}>Run eval<//>`}
        </div>
    </div>`;
}

function CardButton({ kind = "", busy, onClick, children }) {
    return html`<button type="button" class=${`button small ${kind}`} disabled=${busy} onClick=${onClick}>
        ${children}
    </button>`;
}

function EvalHead({ title, status, tone = "muted" }) {
    return html`<div class="eval-card-head">
        <strong>${title}</strong>
        <span class=${`mono ${tone}`}>${status}</span>
    </div>`;
}

function EvalMeta({ title, detail }) {
    return html`<div class="eval-card-meta muted small">
        <span>${title}</span> <span class="mono">${detail}</span>
    </div>`;
}

function passRate(trials, arm) {
    const judged = trials.filter((trial) => trial.arm === arm && isJudged(trial));

    return judged.length
        ? judged.filter(({ result }) => result === "pass").length / judged.length
        : null;
}

const isJudged = ({ result }) => result === "pass" || result === "fail";
const mixed = (rate) => rate > 0 && rate < 1;

function caseVerdict(trials, status, baseline, challenger) {
    if (status === "error" || trials.some(({ result }) => result === "error")) {
        return "incomplete";
    }

    if (status) {
        return status;
    }

    const a = passRate(trials, baseline);
    const b = passRate(trials, challenger);

    if (a === null || b === null) {
        return "not_judged";
    }

    if (mixed(b) || (a === b && mixed(a))) {
        return "flaky";
    }

    if (a === b) {
        return "same";
    }

    return a > b ? "broke" : "fixed";
}

const DELTAS = { broke: "Broke", fixed: "Fixed", flaky: "Flaky", incomplete: "Incomplete" };

function pairedVerdict({ cases, summary, trials }) {
    const baseline = summary.arms.find(({ isBaseline }) => isBaseline).index;
    const challenger = summary.arms.find(({ isBaseline }) => !isBaseline).index;
    const counts = { same: 0, broke: 0, fixed: 0, flaky: 0, incomplete: 0 };
    let hint;

    for (const [index, name] of cases.entries()) {
        const cell = trials.filter(({ caseIndex }) => caseIndex === index);
        const status = summary.cases?.find(({ caseIndex }) => caseIndex === index)?.status;
        const verdict = caseVerdict(cell, status, baseline, challenger);

        if (Object.hasOwn(counts, verdict)) {
            counts[verdict]++;
        }

        if (verdict === "broke") {
            hint ??= `Broke: ${name}`;
        }
    }

    const parts = Object.entries(DELTAS).flatMap(([key, label]) =>
        counts[key] ? [h("span", { class: `ec-${key}` }, `${label} ${counts[key]}`), " · "] : [],
    );
    const judged = counts.same + counts.broke + counts.fixed + counts.flaky;
    const unchanged = judged ? "No change in checks" : "Not judged";
    const title = parts.length ? parts.slice(0, -1) : unchanged;

    return { title, coverage: `${judged}/${cases.length} judged`, hint };
}

function finishedVerdict(progress) {
    const { summary, trials, total } = progress;
    const arms = summary?.arms ?? [];

    if (arms.length === 2) {
        return pairedVerdict(progress);
    }

    const judged = trials.filter(isJudged);
    const passed = judged.filter(({ result }) => result === "pass").length;
    const title = judged.length ? `${passed}/${judged.length} judged trials passed` : "Not judged";

    return {
        title: trials.some(({ result }) => result === "error") ? `Incomplete · ${title}` : title,
        coverage: `${judged.length}/${total} trials judged`,
    };
}

function tokenDelta(arms) {
    const base = arms.find(({ isBaseline }) => isBaseline);
    const delta = arms.find(({ isBaseline }) => !isBaseline)?.deltaTokens;
    const tokens = base && base.totalInputTokens + base.totalOutputTokens + base.cacheWrite;

    return arms.length === 2 && tokens > 0 && delta != null
        ? `${Math.round((delta / tokens) * 100)}% tok`
        : "Finished";
}

const SETTLED = {
    cancelled: "Stopped",
    denied: "Cancelled · preview kept",
    timed_out: "Timed out · preview kept",
    preview: "Preview saved",
};

function activeCardStatus({ card, live, state }) {
    const { total = card.trials, settled = 0, startedAt } = live ?? {};
    const running = state === "running";
    const count = `${settled}/${total}`;
    const elapsed = startedAt ? ` · ${duration(Math.max(0, Date.now() - startedAt))}` : "";
    const pending = total - settled;

    return {
        title: card.name,
        status: running ? count + elapsed : `Paused · ${count}`,
        tone: running ? "ec-running" : "ec-flaky",
        body: html`<progress class="eval-card-progress" aria-label="Trials settled"
            max=${total || 1} value=${settled} />`,
        note: running
            ? `Evaluating ${evalMode(card.mode)} trials…`
            : `${settled} settled · ${pending} pending`,
        pending,
    };
}

function queuedStatus({ queuePosition }) {
    return queuePosition ? `Queued #${queuePosition}` : "Queued";
}

function settledCardStatus({ card, live, state }) {
    if (state === "queued") {
        return { title: card.name, status: queuedStatus(live ?? card) };
    }

    const verdict = state === "done" && live && finishedVerdict(live);

    return {
        title: verdict?.title ?? card.name,
        status: state === "done" ? tokenDelta(live?.summary?.arms ?? []) : SETTLED[state],
        body: h(EvalMeta, {
            title: verdict ? card.name : card.arms.join(" → "),
            detail: verdict?.coverage ?? plural(card.trials, "trial"),
        }),
        note: verdict?.hint,
    };
}

function EvalRunStatus({ card, live, state, onOpen, onAction, busy }) {
    const active = state === "running" || state === "paused";
    const view = { card, live, state };
    const { title, status, tone, body, note, pending } = active
        ? activeCardStatus(view)
        : settledCardStatus(view);

    return html`
        <${EvalHead} ...${{ title, status, tone }} />
        ${body}
        <div class="eval-card-actions">
            ${note && html`<span class="muted small">${note}</span>`}
            ${
                state === "running" &&
                html`<${CardButton}
                    kind="danger"
                    busy=${busy}
                    onClick=${() => onAction("stop")}
                >
                    <${Icon} name="stop" size=${13} /> Stop
                <//>`
            }
            ${
                state === "queued" &&
                html`<${CardButton}
                busy=${busy}
                onClick=${() => onAction("dequeue")}
            >Remove from queue<//>`
            }
            <${CardButton} kind=${state === "done" ? "primary" : ""} onClick=${onOpen}>Open in Eval Lab<//>
            ${state === "paused" && pending > 0 && html`<${CardButton} kind="primary" busy=${busy} onClick=${() => onAction("resume")}>Continue (${pending})<//>`}
        </div>`;
}

function EvalRunCard({ card }) {
    const [refresh, setRefresh] = useState(0);
    const [busy, setBusy] = useState(false);
    const [{ live, unavailable }, setProgress] = useState({});
    const path = runPath(card.runId);
    const query = new URLSearchParams({ card: "1", manifestHash: card.manifestHash });

    usePoll(
        async (gone) => {
            const progress = await api(`${path}?${query}`).catch((error) => {
                if ([401, 403, 404, 409].includes(error.status)) {
                    return null;
                }

                throw error; // usePoll retries without clearing the last known state.
            });

            if (!gone()) {
                setProgress((last) => ({ live: progress ?? last.live, unavailable: !progress }));
            }

            return progress?.state === "running" || progress?.state === "queued";
        },
        { every: 2500 },
        [card.runId, card.manifestHash, refresh],
    );
    const keepReceipt = live?.state === "preview" && card.state !== "queued";
    const state = keepReceipt ? card.state : (live?.state ?? card.state);
    const onOpen = () => openLab({ runId: card.runId });

    const onAction = (action) => {
        setBusy(true);
        attempt(async () => {
            try {
                await api(`${path}/${action}`, { manifestHash: card.manifestHash });
                setRefresh((n) => n + 1);
            } catch (error) {
                if (action !== "resume" || error.status !== 404) {
                    throw error;
                }

                onOpen(); // The resume route belongs to Wave 1b.
            }
        }).finally(() => setBusy(false));
    };

    return html`<div class="eval-card" data-part="eval-card" data-state=${state}>
        ${h(EvalRunStatus, { card, live, state, onOpen, onAction, busy: busy || unavailable })}
        ${unavailable && html`<div class="muted small" role="status">Live eval status is unavailable.</div>`}
    </div>`;
}

function evalCards(name, details) {
    if (name === "eval_run") {
        return [details?.evalCard];
    }

    return name === "codemode" ? (details?.calls ?? []).map(({ evalCard }) => evalCard) : [];
}

export function evalReceipts(steps, results) {
    if (!canSeeEvalLab()) {
        return [];
    }

    return steps.flatMap(({ block }) =>
        evalCards(block.name, results.get(block.id)?.details)
            .filter((card) => card?.runId)
            .map((card, i) => h(EvalRunCard, { key: `eval:${block.id}:${card.runId}:${i}`, card })),
    );
}
