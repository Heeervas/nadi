// A routine's activity: the next times, each with Skip and the first with Run early, and its runs and its gate's quiet
// times, newest first.
import { useState } from "preact/hooks";
import { notifyRoutinesChanged, outcomeTone } from "../../access/gate-ui.js";
import { api, navigate } from "../../sessions/stream/store.js";
import { formatWhen, html, Icon } from "../../shell/ui.js";

/** An owner skip, apart from a time a gate or a busy chat skipped. */
const SKIPPED = "Skipped by you";

/** The routine's runs and its gate's quiet times, newest first. */
export function activity(row, runs, gateLog) {
    const chats = new Map((row.runChats ?? []).map((chat) => [chat.sessionId, chat]));
    const sent = runs.map((run) => ({ kind: "run", at: run.at, run, chat: chats.get(run.chat) }));

    if (row.program) {
        return sent;
    }

    const logged = new Set(
        runs.map((run) => {
            const outcome = { silent: "skipped", failed: "error" }[run.scriptOutcome];

            return `${run.at}:${outcome ?? (run.status === "failed" ? "turn-failed" : run.scriptOutcome)}`;
        }),
    );
    const quiet = gateLog
        .filter((entry) => entry.outcome !== "woke" && !logged.has(`${entry.at}:${entry.outcome}`))
        .map((entry) => ({ kind: "gate", at: entry.at, entry }));

    return [...sent, ...quiet].sort((a, b) => b.at - a.at);
}

function gateWords(entry) {
    if (entry.outcome === "skipped") {
        return "Gate: nothing to do";
    }

    const base = entry.outcome === "busy" ? "Busy" : "Failed";

    return entry.reason ? `${base}: ${entry.reason}` : base;
}

const actionStatus = {
    confirmed: "Confirmed",
    previous: "Already confirmed",
    pending: "Not attempted",
    failed: "Failed before action",
    uncertain: "Unknown · check externally",
};

function Recovery({ row, run }) {
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");

    const recover = async (mode) => {
        if (mode === "close" && !confirm("Close without replaying actions or delivery?")) {
            return;
        }

        setBusy(mode);
        setError("");

        try {
            const path = `c/${row.sessionId}/schedules/${row.scheduleId}/recover`;

            await api(path, { requestId: run.requestId, mode });
            notifyRoutinesChanged();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy("");
        }
    };

    const button = (mode, text, pending) => html`<button
        class="button small"
        type="button"
        disabled=${!!busy}
        onClick=${() => recover(mode)}
    >${busy === mode ? pending : text}</button>`;

    return html`<span class="hook-actions">
        ${run.recovery === "delivery" && button("retry", "Retry delivery only", "Retrying…")}
        ${button("close", "Close without replay", "Closing…")}
        ${error && html`<span role="alert" class="error">${error}</span>`}
    </span>`;
}

function ClassifierUsage({ receipt }) {
    const { status, yes, dispatches, tokens, cost } = receipt;
    const label = {
        answered: "Answered",
        cache: "Cached",
        pending: "Pending",
        uncertain: "Uncertain",
    }[status];
    const answer = { true: "Yes", false: "No" }[yes];
    const amount = cost.toLocaleString("en-US", { maximumSignificantDigits: 6 });
    const calls = dispatches === 1 ? "call" : "calls";

    return html`<span class="small">${["Classifier", label, answer].filter(Boolean).join(" · ")}</span>
        <span class="small muted">Recorded: ${dispatches} ${calls} · ${tokens} tokens · $${amount}</span>`;
}

function RunLink({ target, children }) {
    if (target == null) {
        return html`<div class="routine-run-link">${children}</div>`;
    }

    const open = (event) => {
        if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
            event.preventDefault();
            navigate(target);
        }
    };

    return html`<a class="routine-run-link" href=${`/s/${target}`} onClick=${open}>
        ${children}
        <${Icon} name="chevron" size=${13} />
    </a>`;
}

function ProgramRun({ run, row }) {
    const { decision, reason, delivery } = run.program;
    const target = run.chat ?? (delivery === "delivered" ? row.sessionId : undefined);
    const label = { skip: "Skipped", report: "Report", wake: "Wake", error: "Error" }[decision];
    const answered = run.quiet && run.status === "done" ? "Quiet" : "Answered";
    const status =
        delivery === "admitted"
            ? { done: answered, running: "Running", failed: "Turn failed", stopped: "Stopped" }[
                  run.status
              ]
            : { delivered: "Delivered", failed: "Not delivered", silent: "Silent" }[delivery];
    const time = [formatWhen(run.at), run.now && "manual", run.replaced && "early"]
        .filter(Boolean)
        .join(" · ");

    return html`<${RunLink} target=${target}>
        <${Icon} name="repeat" size=${14} />
        <span class="routine-run-copy">
            <strong class="routine-run-title">${label} · ${status}</strong>
            <span class="small">${reason}</span>
            ${run.quiet && html`<span class="small">${run.quiet.reason}</span>`}
            ${run.classifier && html`<${ClassifierUsage} receipt=${run.classifier} />`}
            ${run.actions?.map((a) => html`<span class="small">${a.id} · ${actionStatus[a.status]}</span>`)}
            ${run.recovery && html`<${Recovery} row=${row} run=${run} />`}
            <span class="routine-run-meta muted mono">${time}</span>
        </span>
    <//>`;
}

function runMeta(run) {
    return [
        formatWhen(run.at),
        run.now && "run now",
        run.replaced && `instead of ${formatWhen(run.replaced)}`,
        run.status === "failed" && `failed${run.error ? `: ${run.error}` : ""}`,
        run.status === "stopped" && "stopped",
    ]
        .filter(Boolean)
        .join(" · ");
}

/** A quiet run (the bot had nothing to tell) has no chat to open, not even the routine's own. */
const quietRun = (run) => run.quiet !== undefined && run.status === "done";

function runTarget(run, row) {
    return run.scriptOutcome !== undefined || quietRun(run)
        ? run.chat
        : (run.chat ?? row.sessionId);
}

function runTitle({ run, chat }, row) {
    if (run.status === "running") {
        return "Running now…";
    }

    return quietRun(run) ? `Quiet · ${run.quiet.reason}` : (chat?.title ?? row.title ?? "Run");
}

function RunRow({ item, row }) {
    if (item.run?.program) {
        return html`<${ProgramRun} row=${row} run=${item.run} />`;
    }

    if (item.kind === "gate") {
        return html`<div class="routine-page-quiet">
            <span class=${`routine-outcome ${outcomeTone(item.entry.outcome)}`}>
                <span class="routine-outcome-dot" aria-hidden="true"></span>
                <span class="routine-outcome-label">${gateWords(item.entry)}</span>
                <span class="routine-outcome-at mono">${formatWhen(item.at)}</span>
            </span>
        </div>`;
    }

    const { run } = item;
    const script = run.scriptOutcome !== undefined;
    const outcome = { delivered: "Delivered", silent: "Nothing to do", failed: "Script failed" }[
        run.scriptOutcome
    ];

    return html`<${RunLink} target=${runTarget(run, row)}>
        <span class=${`sk-mark ${run.status === "running" ? "is-working" : "is-idle"}`}>
            <${Icon} name=${script ? "bolt" : "repeat"} size=${14} />
        </span>
        <span class="routine-run-copy">
            <span class="routine-run-title">${outcome ?? runTitle(item, row)}</span>
            <span class="routine-run-meta muted mono">${runMeta(run)}</span>
        </span>
    <//>`;
}

export function RunsList({ items, row, limit }) {
    const shown = limit ? items.slice(0, limit) : items;

    if (shown.length === 0) {
        return html`<p class="muted small">No runs yet.</p>`;
    }

    return html`<div class="routine-row-runs routine-page-runs" role="group" aria-label="Runs">
        ${shown.map(
            (item) => html`<${RunRow}
            key=${item.run?.requestId ?? `${item.kind}:${item.at}`}
            item=${item}
            row=${row}
        />`,
        )}
    </div>`;
}

/** Next runs: each one can be skipped; the first open one can run early, in its place. */
export function NextRuns({ row, ranEarly, busy, onSkip, onEarly, count }) {
    if (row.paused) {
        return html`<p class="muted small">Paused: nothing runs.</p>`;
    }

    const times = row.upcoming.slice(0, count);

    if (times.length === 0) {
        return html`<p class="muted small">Nothing coming.</p>`;
    }

    // A one-time routine only edits: Skip and Run early are for repeats.
    if (!row.repeat) {
        return html`<div class="routine-page-next">
            <div class="routine-page-next-row">
                <span class="mono">${formatWhen(times[0])}</span>
            </div>
        </div>`;
    }

    const skipped = new Set(row.ownerSkips ?? []);
    const firstOpen = times.find((at) => !skipped.has(at));

    return html`<div class="routine-page-next">
        ${times.map((at) => {
            const off = skipped.has(at);
            const early = ranEarly.has(at);

            return html`<div key=${at} class=${`routine-page-next-row ${off ? "off" : ""}`}>
                <span class="mono">${formatWhen(at)}</span>
                ${off && html`<span class="muted small">${early ? "Ran early" : SKIPPED}</span>`}
                ${
                    off
                        ? html`<button
                            class="text-action"
                            type="button"
                            disabled=${busy}
                            onClick=${() => onSkip(at, false)}
                        >
                              ${early ? "Run it too" : "Undo"}
                          </button>`
                        : html`${
                              at === firstOpen &&
                              !row.paused &&
                              html`<button
                                  class="text-action"
                                  type="button"
                                  disabled=${busy}
                                  onClick=${() => onEarly(at)}
                              >
                                  Run early
                              </button>`
                          }
                          <button
                              class="text-action"
                              type="button"
                              disabled=${busy}
                              onClick=${() => onSkip(at, true)}
                          >
                              Skip
                          </button>`
                }
            </div>`;
        })}
    </div>`;
}
