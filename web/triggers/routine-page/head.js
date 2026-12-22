// A routine page's head: the bot's face, the title, then one quiet line (Active, bot and repeat, the next time with
// Skip and Run early, and why it waits or ended) and Run now, an extra run.
import { isRoutinePinned, togglePinnedRoutine } from "../../sessions/list/sidebar-layout.js";
import { editSidebar, navigate, store } from "../../sessions/stream/store.js";
import { formatWhen, html, Icon, Switch } from "../../shell/ui.js";
import { AutomationHead } from "../automation-page.js";

/** It runs no more: a script that ended, or a routine that ran all its times. */
export const isOver = (row) =>
    row.ended !== undefined || row.finished !== undefined || row.times === 0;

function overWords(row) {
    if (row.finished?.outcome === "failed") {
        return "Ran all its times; the last run failed";
    }

    return row.finished || row.times === 0 ? "Ran all its times" : "Ended";
}

function MovedFrom({ movedFrom }) {
    const open = (event) => {
        if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
            event.preventDefault();
            navigate(movedFrom.sessionId);
        }
    };

    return html`<a class="routine-page-moved" href=${`/s/${movedFrom.sessionId}`} onClick=${open}>
        Moved from ${movedFrom.botName ?? "another bot"}
    </a>`;
}

function runButton(row, busy, running, onRun) {
    if (row.program?.held) {
        return html`<span class="routine-page-warn" role="status">Held · see Runs</span>`;
    }

    if (row.program?.hook) {
        return (
            running &&
            html`<span class="muted small" role="status">${row.program.pending ? "Checking…" : "Running…"}</span>`
        );
    }

    const label = running ? "Running…" : "Run now";

    return html`<button
        class="button small"
        type="button"
        disabled=${busy || running || isOver(row) || (row.program && row.paused)}
        onClick=${onRun}
    >
        ${!running && html`<${Icon} name="play" size=${13} />`}
        <span>${row.program?.pending ? "Checking…" : label}</span>
    </button>`;
}

function routineSidebarPinButton(row) {
    if (!row.botId) {
        return null;
    }

    const key = `${row.sessionId}:${row.scheduleId}`;
    const pinned = isRoutinePinned(store.state.sidebarLayout, key);

    return html`<button
        type="button"
        class=${`button small routine-page-pin${pinned ? " on" : ""}`}
        data-part="routine-page-sidebar-pin"
        aria-pressed=${pinned}
        onClick=${() =>
            editSidebar({ sidebarLayout: togglePinnedRoutine(store.state.sidebarLayout, key) })}
    >
        <${Icon} name="pin" size=${13} />
        <span>${pinned ? "In bot sidebar" : "Show in sidebar"}</span>
    </button>`;
}

function headActions(row, busy, running, onRun) {
    const run = runButton(row, busy, running, onRun);
    const pin = routineSidebarPinButton(row);

    if (row.perRun) {
        return html`${run}${pin}`;
    }

    return html`${run}<button
        type="button"
        class="button small"
        onClick=${() => navigate(row.runIn?.sessionId ?? row.sessionId)}
    >Open chat</button>${pin}`;
}

export function RoutineHead({
    row,
    bot,
    narrow,
    busy,
    running,
    onPause,
    onSkip,
    onEarly,
    onRun,
    onClose,
}) {
    const over = isOver(row);
    const skipped = new Set(row.ownerSkips ?? []);
    const next = row.paused || over ? undefined : row.upcoming.find((at) => !skipped.has(at));
    const cadence = [row.botName, row.repeat ?? "once"].filter(Boolean).join(" · ");
    const sep = html`<span class="routine-page-sep" aria-hidden="true">·</span>`;
    const line = html`
        ${
            row.repeat &&
            !over &&
            html`<label class="routine-page-switch">
                    <${Switch}
                        on=${!row.paused}
                        label="Active"
                        disabled=${busy}
                        onChange=${onPause}
                    />
                    <span>${row.paused ? "Paused" : "Active"}</span>
                </label>
                ${sep}`
        }
        <span data-program-head=${row.program ? "" : undefined}>${cadence}</span>
        ${
            next !== undefined &&
            html`<span class="routine-page-group">
                <span>Next <span class="mono routine-page-at">${formatWhen(next)}</span></span>
                ${
                    row.repeat &&
                    html`<button
                            class="text-action routine-page-inline"
                            type="button"
                            disabled=${busy}
                            onClick=${() => onSkip(next, true)}
                        >
                            Skip
                        </button>
                        <button
                            class="text-action routine-page-inline"
                            type="button"
                            disabled=${busy || running}
                            onClick=${() => onEarly(next)}
                        >
                            Run early
                        </button>`
                }
            </span>`
        }
        ${
            row.capReached &&
            !over &&
            html`${sep}<span class="routine-page-warn" role="status">${row.program ? "Cap reached: wakes blocked" : "Cap reached: its times pass until you raise it"}</span>`
        }
        ${over && html`${sep}<span class="routine-page-warn" role="status">${overWords(row)}</span>`}
        ${row.movedFrom && html`${sep}<${MovedFrom} movedFrom=${row.movedFrom} />`}
    `;

    return html`<${AutomationHead}
        bot=${bot}
        title=${row.title}
        line=${line}
        action=${headActions(row, busy, running, onRun)}
        narrow=${narrow}
        onClose=${onClose}
    />`;
}
