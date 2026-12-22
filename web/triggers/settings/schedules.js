// Scheduled messages of this session; a bot's are its routines.
import { useEffect, useState } from "preact/hooks";
import { InfoTip } from "../../shell/controls.js";
import {
    GateBadge,
    GateOutcomeList,
    GateSelect,
    isUnscopedOwner,
    notifyRoutinesChanged,
    RunChatSelect,
    scriptRunMessage,
} from "../../access/gate-ui.js";
import {
    actions,
    attempt,
    canSteer,
    closeSheet,
    notify,
    openRoutinePage,
    store,
} from "../../sessions/stream/store.js";
import { composing, formatWhen, html, Icon, Sheet } from "../../shell/ui.js";

/** A run as one line: when, and what came of it. */
const runLine = (run) =>
    `${formatWhen(run.at)}${run.now ? " (run now)" : ""} · ${
        run.status === "failed"
            ? `failed: ${run.error}`
            : run.status === "running"
              ? "running"
              : run.cut
                ? "done, cut off at the model's output limit"
                : "done"
    }`;

function timingText({ repeat, next, admissionError, ended }) {
    if (ended) {
        return `Ran once ${formatWhen(ended.at)}`;
    }

    if (repeat) {
        return `${repeat} · next ${formatWhen(next)}`;
    }

    return admissionError ? "Not sent" : formatWhen(next);
}

function scheduleTiming(schedule, who, archived) {
    const timing = timingText(schedule);

    return html`
        <div class="muted small">${timing} · set by ${who}${archived ? " · session archived" : ""}</div>
        ${
            schedule.admissionError !== undefined &&
            html`<div class="small schedule-run failed">Failed: ${schedule.admissionError}</div>`
        }
    `;
}

function ScheduleRunHistory({ runs }) {
    const [last, ...earlier] = runs ?? [];

    return html`
        ${
            last !== undefined &&
            html`<div class=${`small schedule-run ${last.status}`}>Last run ${runLine(last)}</div>`
        }
        ${
            earlier.length > 0 &&
            html`<details class="schedule-history small muted">
                <summary>${earlier.length} earlier</summary>
                ${earlier.map(
                    (run) => html`<div class=${`schedule-run ${run.status}`}>${runLine(run)}</div>`,
                )}
            </details>`
        }
    `;
}

function notifyScriptRun(ran) {
    if (ran) {
        notify(ran.outcome === "failed" ? "error" : "info", scriptRunMessage(ran));
    }
}

/** The chat choice is the owner's, and only for the schedule that makes its session a routine. */
function chatsFor(session, isOwner, sessions, id) {
    return isOwner && session?.routine === id ? { sessions, home: session.id } : undefined;
}

async function saveRunIn(id, runIn) {
    await actions.setScheduleRunIn(id, runIn);
    notifyRoutinesChanged();
}

function sheetTitle(session, bot, isRoutine) {
    if (isRoutine) {
        return `${session?.title ?? "Routine"} · Routine`;
    }

    return bot === undefined ? "Scheduled messages" : `${bot.name}'s routines`;
}

/** Where a routine runs, saved as soon as it is picked. */
function ChatPicker({ schedule, chats, onRunIn }) {
    const [pending, setPending] = useState(undefined);
    const [error, setError] = useState("");
    const saved = schedule.perRun ? "fresh" : (schedule.runIn ?? null);

    const change = async (next) => {
        if (pending !== undefined) {
            return;
        }

        setPending(next);
        setError("");

        try {
            await onRunIn(schedule.id, next);
        } catch (error) {
            setError(error?.message ?? "Could not change where this routine runs.");
        } finally {
            setPending(undefined);
        }
    };

    return html`<label class="field gate-field">
        <span class="label">Chat</span>
        <${RunChatSelect}
            sessions=${chats.sessions}
            home=${chats.home}
            value=${pending === undefined ? saved : pending}
            fresh=${true}
            label=${`Chat for ${schedule.text}`}
            onChange=${change}
        />
        ${error && html`<span class="error small" role="alert">${error}</span>`}
        ${
            !schedule.script &&
            schedule.runIn !== undefined &&
            html`<span class="muted small">
                A spend cap of this routine counts what runs there too. Its total shows in the Routines list.
            </span>`
        }
    </label>`;
}

/** A schedule's gate, or the script of a script-only routine, which cannot be left empty. */
function GatePicker({ schedule, gates, onGate }) {
    const [saving, setSaving] = useState(false);
    const label = schedule.script ? "Script" : "Gate script";

    const change = (next) => {
        setSaving(true);
        attempt(async () => {
            await onGate(schedule.id, next === "" ? null : next);
        }).finally(() => setSaving(false));
    };

    return html`<label class="field gate-field">
        <span class="label">${label}${schedule.script ? " · no model" : ""}</span>
        <${GateSelect}
            gates=${gates}
            value=${schedule.gate ?? ""}
            disabled=${saving}
            required=${schedule.script === true}
            label=${`${label} for ${schedule.text}`}
            onChange=${change}
        />
    </label>`;
}

function stopLabel({ ended, gate }, isRoutine) {
    if (ended) {
        return "Remove";
    }

    return isRoutine || gate !== undefined ? "Stop routine" : "Cancel";
}

/** Run now, unless a one-time routine already ran; then it can only be removed. */
function ScheduleActions({ schedule, isRoutine, isOwner, onRunNow, onCancel }) {
    const runnable = !schedule.ended && (schedule.gate === undefined || isOwner);

    return html`<div class="schedule-actions">
        ${
            runnable &&
            html`<button class="button small" type="button" onClick=${() => onRunNow(schedule.id)}>
                Run now
            </button>`
        }
        <button class="button small danger" type="button" onClick=${() => onCancel(schedule.id)}>
            ${stopLabel(schedule, isRoutine)}
        </button>
    </div>`;
}

function ScheduleItem({
    schedule,
    who,
    archived,
    isRoutine,
    isOwner,
    steer,
    gates,
    runs,
    gateLog,
    onRunNow,
    onCancel,
    onGate,
    chats,
    onRunIn,
}) {
    const canCancel = steer && (schedule.gate === undefined || isOwner);
    const ran = schedule.ended !== undefined;
    const choices = ran ? undefined : chats;
    const editable = !ran && (schedule.repeat !== undefined || schedule.script === true);
    const showGatePicker = isOwner && editable;

    return html`<div class="schedule" data-part="schedule-row">
        <${Icon} name="clock" size=${15} />
        <div class="grow schedule-body">
            <div class="schedule-head">
                <span>${schedule.text}</span>
                ${isOwner && schedule.gate && !showGatePicker && html`<${GateBadge} gate=${schedule.gate} />`}
            </div>
            ${scheduleTiming(schedule, who, archived)}
            ${showGatePicker && html`<${GatePicker} schedule=${schedule} gates=${gates} onGate=${onGate} />`}
            ${choices && html`<${ChatPicker} schedule=${schedule} chats=${choices} onRunIn=${onRunIn} />`}
            ${isOwner && html`<${GateOutcomeList} entries=${gateLog} script=${schedule.script} />`}
            <${ScheduleRunHistory} runs=${runs} />
            ${
                schedule.skipped > 0 &&
                html`<div class="muted small" data-part="schedule-skipped">
                    Skipped ${schedule.skipped === 1 ? "once" : `${schedule.skipped} times`}, last ${formatWhen(schedule.skippedAt)}: ${schedule.skipReason}
                </div>`
            }
            ${
                canCancel &&
                html`<${ScheduleActions}
                    schedule=${schedule}
                    isRoutine=${isRoutine}
                    isOwner=${isOwner}
                    onRunNow=${onRunNow}
                    onCancel=${onCancel}
                />`
            }
        </div>
    </div>`;
}

function AddScheduleRow({ bot, isRoutine, when, onWhen, onAdd }) {
    return html`<div class="field">
        <div class="label label-info">
            <span>${isRoutine ? "Add another schedule" : "Schedule a message"}</span>
            <${InfoTip} label="Schedule syntax">
                Start with when: in 30m, 7:00, tomorrow 9am, fri 17:30, every 2h, every weekday 8:00, or cron 0 8 * * 1-5. Then what ${bot?.name ?? "Pi"} gets.
            <//>
        </div>
        <div class="row">
            <input
                aria-label="Schedule when and message"
                placeholder=${bot === undefined ? "in 2h check the deploy" : "every weekday 8:00 summarize my inbox"}
                value=${when}
                onInput=${(event) => onWhen(event.currentTarget.value)}
                onKeyDown=${(event) => event.key === "Enter" && !composing(event) && onAdd()}
            />
            <button class="button primary" type="button" disabled=${when.trim() === ""} onClick=${onAdd}>
                Add
            </button>
        </div>
    </div>`;
}

export function useScheduleData(load, name) {
    const [data, setData] = useState({});
    const [error, setError] = useState("");

    const refresh = async () => {
        try {
            setData(await load());
            setError("");
        } catch {
            setError(`Could not load ${name}.`);
        }
    };

    const problem =
        error &&
        html`<p class="error small" role="alert">
            ${error}
            <button type="button" class="text-action" onClick=${refresh}>Retry</button>
        </p>`;

    return [data, refresh, problem];
}

/** Messages that go to Pi later or on repeat: set one up, see what is coming and what came of it, run one now, cancel one. */
export function SchedulesSheet() {
    const { view, users, me, sessions } = store.state;
    const [when, setWhen] = useState("");
    const steer = canSteer();
    const isOwner = isUnscopedOwner(me);
    const [history, refresh, runError] = useScheduleData(actions.scheduleRuns, "run history");
    const [{ gates }, loadGates, gateError] = useScheduleData(actions.gates, "gate scripts");
    const { runs = {}, gateLogs = {} } = history;
    const session = sessions.find((each) => each.id === view.conversation?.id);
    const bot = session?.bot;
    const isRoutine = session?.routine !== undefined;
    const archived = session?.archived === true;
    const setBy = (id) =>
        id === undefined
            ? "Pi"
            : id === me?.id
              ? "you"
              : (users.find((user) => user.id === id)?.name ?? "someone");

    const add = () =>
        attempt(async () => {
            await actions.schedule(when);
            setWhen("");
            notifyRoutinesChanged();
        });

    const runNow = (id) =>
        attempt(async () => {
            notifyScriptRun((await actions.runSchedule(id))?.ran);
            await refresh();
            notifyRoutinesChanged();
        });

    const cancel = (id) =>
        attempt(async () => {
            await actions.cancelSchedule(id);
            notifyRoutinesChanged();
        });

    const setGate = async (id, gate) => {
        await actions.setScheduleGate(id, gate);
        await refresh();
        notifyRoutinesChanged();
    };

    useEffect(() => {
        if (!isOwner) {
            return;
        }

        void loadGates();
    }, [isOwner]);

    // Again whenever one goes out or the list changes; a run still going is looked at again shortly.
    const shown = view.schedules
        .map((schedule) => `${schedule.id}:${schedule.runs}:${schedule.gate ?? ""}`)
        .join();
    const going = Object.values(runs).some((list) => list[0]?.status === "running");

    useEffect(() => {
        void refresh();

        if (!going) {
            return undefined;
        }

        const timer = setInterval(() => void refresh(), 3000);

        return () => clearInterval(timer);
    }, [shown, going]);

    const title = sheetTitle(session, bot, isRoutine);
    const listFirst = isRoutine && view.schedules.length > 0;
    const listBlock =
        view.schedules.length === 0
            ? html`<p class="muted">Nothing is scheduled.</p>`
            : html`<div class="sheet-list">
                  ${view.schedules.map(
                      (schedule) => html`<${ScheduleItem}
                          key=${schedule.id}
                          schedule=${schedule}
                          who=${setBy(schedule.by)}
                          archived=${archived}
                          isRoutine=${isRoutine}
                          isOwner=${isOwner}
                          steer=${steer}
                          gates=${gates}
                          runs=${runs[schedule.id]}
                          gateLog=${gateLogs[schedule.id]}
                          onRunNow=${runNow}
                          onCancel=${cancel}
                          onGate=${setGate}
                          chats=${chatsFor(session, isOwner, sessions, schedule.id)}
                          onRunIn=${saveRunIn}
                      />`,
                  )}
              </div>`;

    const openPage = () => {
        closeSheet();
        openRoutinePage(session.routineRun?.home ?? session.id, session.routine);
    };

    return html`<${Sheet} title=${title} onClose=${closeSheet}>
        ${
            isRoutine &&
            isOwner &&
            html`<div class="sheet-shortcuts">
                <button class="button small" type="button" onClick=${openPage}>Routine page</button>
            </div>`
        }
        ${
            !listFirst &&
            html`<p class="muted small">
                ${
                    bot === undefined
                        ? "Pi gets these at their time, also when nobody is here, and notifies you when done."
                        : `${bot.name} gets these at their time, also when nobody is here.`
                }
            </p>`
        }
        ${runError}
        ${gateError}
        ${listFirst && listBlock}
        ${
            steer &&
            html`<${AddScheduleRow}
                bot=${bot}
                isRoutine=${isRoutine}
                when=${when}
                onWhen=${setWhen}
                onAdd=${add}
            />`
        }
        ${!listFirst && listBlock}
    <//>`;
}
