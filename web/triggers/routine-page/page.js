// A routine's page, in the conversation's place: its settings with one Save, and what comes next and what came of its
// runs. With no routine yet (`home` null) it is the new routine's page: the same settings, and Create.
import { useLayoutEffect, useEffect, useRef, useState } from "preact/hooks";
import { notifyRoutinesChanged } from "../../access/gate-ui.js";
import { SubSheet } from "../../shell/controls.js";
import { useBack } from "../../shell/back.js";
import {
    actions,
    api,
    attempt,
    closeTool,
    navigate,
    notify,
    openHookPage,
    openNewRoutine,
    openRoutinePage,
    store,
} from "../../sessions/stream/store.js";
import { formatWhen, html, Icon } from "../../shell/ui.js";
import {
    AutomationEmpty,
    AutomationHead,
    AutomationPage,
    Section,
    useNarrow,
} from "../automation-page.js";
import { newAttemptId, routineBots } from "../routine-fields.js";
import { shapeProblem } from "../routine-when.js";
import { ProgramSettings, ProgramTest } from "./program.js";
import { activity, NextRuns, RunsList } from "./activity.js";
import { isOver, RoutineHead } from "./head.js";
import {
    changesOf,
    draftOf,
    newDraft,
    newPayload,
    newReady,
    same,
    SettingsForm,
    saveRoutineChanges,
} from "./settings-form.js";

/** The routine this page shows, as its row in the Routines list; null when it is gone. */
function readRow(home, scheduleId) {
    const id = scheduleId === undefined ? "" : `/${encodeURIComponent(scheduleId)}`;

    return api(`routines/${home}${id}`).catch((err) => {
        if (err.status === 404) {
            return null;
        }

        throw err;
    });
}

/** Back to where it was opened from: never into the routine's own chat, which is empty when each run gets its own. */
function closeFor(home, narrow) {
    return () => {
        const linked = /\/routine$/.test(location.pathname);

        if (home !== null && (linked || store.state.conversationId === home)) {
            navigate(null, { replace: true });
        } else {
            closeTool();
        }

        if (narrow) {
            store.set({ drawer: true });
        }
    };
}

function LeaveDialog({ label, ready, stay, close, save }) {
    const saveAndLeave = async () => {
        stay();

        if (await save()) {
            close();
        }
    };

    return html`<${SubSheet}
        title=${`Save changes to ${label}?`}
        sheetClass="settings-leave"
        onClose=${stay}
        footer=${html`<div class="sheet-actions">
            <button type="button" class="button" onClick=${stay}>Stay</button>
            <button type="button" class="button danger" onClick=${close}>Discard</button>
            <button type="button" class="button primary" disabled=${!ready} onClick=${saveAndLeave}>
                Save
            </button>
        </div>`}
    >
        <p class="muted">This page has changes that are not saved yet.</p>
    <//>`;
}

export function useAutomationClose(
    close,
    draft,
    saving,
    { saved, open = true, label = "this routine" } = {},
) {
    const initial = useRef(draft);
    const dirty = !same(saved ?? initial.current, draft);
    const [asking, ask] = useState(false);

    const canClose = () => {
        if (dirty && !saving) {
            ask(true);
        }

        return !dirty && !saving;
    };

    useBack(open, close, canClose);
    useLayoutEffect(() => {
        const leave = (event) => {
            if (open && !canClose()) {
                event.preventDefault();

                if (!saving) {
                    ask({ go: event.detail });
                }
            }
        };

        window.addEventListener("nadi:leave-automation", leave);

        return () => window.removeEventListener("nadi:leave-automation", leave);
    });

    const requestClose = () => {
        if (canClose()) {
            close();
        }
    };

    const prompt = (save, ready) =>
        asking &&
        html`<${LeaveDialog}
            label=${label}
            ready=${ready}
            stay=${() => ask(false)}
            close=${typeof asking === "object" && asking.go ? asking.go : close}
            save=${save}
        />`;

    return { requestClose, prompt, dirty };
}

/** The footer: what went wrong, Cancel and the page's one primary. */
function Foot({ problem, saving, dirty, ready, label, busyLabel, onCancel }) {
    return html`<div class="sheet-actions routine-page-foot">
        ${problem && html`<span class="error small" role="alert">${problem}</span>`}
        <button class="button" type="button" disabled=${saving || !dirty} onClick=${onCancel}>
            Cancel
        </button>
        <button class="button primary" type="submit" disabled=${saving || !ready}>
            ${saving ? busyLabel : label}
        </button>
    </div>`;
}

/** A new routine: its bot, time and what it does, then Create; the page then shows the routine made. */
function NewRoutinePage({ botId, from }) {
    const box = useRef(null);
    const narrow = useNarrow(box, true);
    const bots = routineBots(store.state.sessions);
    const start = botId && bots.some((each) => each.id === botId) ? botId : (bots[0]?.id ?? "");
    const [draft, setDraft] = useState(() => newDraft(start, from));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const attemptId = useRef(newAttemptId());
    const close = closeFor(null, narrow);
    const leave = useAutomationClose(close, draft, saving);

    const bot = bots.find((each) => each.id === draft.bot);
    const head = html`<${AutomationHead}
        bot=${bot}
        title=${draft.title.trim() || (from ? "Duplicate routine" : "New routine")}
        line=${bot && html`<span>${bot.name}</span>`}
        narrow=${narrow}
        onClose=${leave.requestClose}
    />`;

    if (bots.length === 0) {
        return html`<${AutomationPage}
            box=${box}
            part="routine-page"
            narrow=${narrow}
            head=${head}
            settings=${html`<p class="routine-page-empty muted">Create a bot other than the main one first: a routine belongs to a bot.</p>`}
        />`;
    }

    const create = async (event) => {
        event?.preventDefault();

        if (saving) {
            return;
        }

        let payload;

        try {
            payload = newPayload(draft, attemptId.current);
        } catch (err) {
            setError(err?.message ?? "Check the routine.");

            return;
        }

        setSaving(true);
        setError("");

        try {
            const created = await actions.createRoutine(payload);

            notifyRoutinesChanged();
            openRoutinePage(created.sessionId, created.schedule.id);
        } catch (err) {
            if (err?.status === 409 || err?.status === 410) {
                attemptId.current = newAttemptId();
            }

            setError(err?.message ?? "Could not create the routine.");
            setSaving(false);
        }
    };

    const settings = html`<form class="routine-form routine-page-form" onSubmit=${create}>
        <div class="routine-page-scroll">
            <${SettingsForm}
                draft=${draft}
                setDraft=${setDraft}
                saving=${saving}
                bots=${bots}
                untouched=${false}
            />
        </div>
        <${Foot}
            problem=${error}
            saving=${saving}
            dirty=${true}
            ready=${newReady(draft)}
            label="Create routine"
            busyLabel="Creating…"
            onCancel=${leave.requestClose}
        />
    </form>`;

    return html`<${AutomationPage}
        box=${box}
        part="routine-page"
        narrow=${narrow}
        head=${head}
        settings=${settings}
    />${leave.prompt(create, newReady(draft))}`;
}

function notifyEarly(at, ran) {
    const when = formatWhen(at);

    if (ran.outcome === "failed") {
        notify("error", `Script failed: ${ran.reason}. Still scheduled for ${when}.`);
    } else if (ran.outcome === "silent") {
        notify("info", `Nothing to do. Skipped ${when}.`);
    } else {
        notify("info", `Delivered now in place of ${when}.`);
    }
}

function runControls(home, row, setBusy) {
    const act = (work) => {
        setBusy(true);
        attempt(async () => {
            await work();
            notifyRoutinesChanged();
        }).finally(() => setBusy(false));
    };

    const onPause = () => act(() => actions.pauseRoutine(home, row.scheduleId, !row.paused));
    const onSkip = (at, skip) => act(() => actions.skipRoutineTime(home, row.scheduleId, at, skip));
    const run = (at) =>
        act(async () => {
            const res = at
                ? await actions.runRoutineEarly(home, row.scheduleId, at)
                : await actions.runScheduleIn(home, row.scheduleId);

            if (at && res?.ran) {
                notifyEarly(at, res.ran);
            } else if (!row.program && !res?.ran) {
                const when = at ? `, in place of ${formatWhen(at)}` : "";

                notify("info", `Running “${row.title}” now${when}.`);
            }
        });

    return { onPause, onSkip, onEarly: run, onRun: () => run() };
}

function useRunView(row, narrow, runs, acting, settings) {
    const preview = useState({});
    const program = row?.program;
    const trial = program && html`<${ProgramTest} row=${row} preview=${preview} />`;

    const running = program?.pending || runs.some((run) => run.status === "running");

    return {
        running,
        // Its webhook may start a run at any time.
        polling: running || program?.hook,
        busy: acting || program?.pending,
        trial,
        editable: row && !isOver(row),
        panel:
            program && html`<${ProgramSettings} row=${row} ...${settings}>${!narrow && trial}<//>`,
    };
}

function triggerSection(row, address, next, count) {
    const hook = row.program?.hook;

    if (!hook) {
        return html`<${Section} label="Next runs">${next(count)}<//>`;
    }

    return (
        address ??
        html`<button class="button small" type="button" onClick=${() => openHookPage(hook)}>
        Webhook address
    </button>`
    );
}

function validateDraft(row, saved, draft) {
    try {
        return { changes: changesOf(row, saved, draft), invalid: "" };
    } catch (err) {
        return { changes: null, invalid: err.message };
    }
}

function rebaseDraft(current, before, fresh) {
    if (!current || !before) {
        return fresh;
    }

    const next = { ...fresh };

    for (const key of Object.keys(current)) {
        if (!same(current[key], before[key])) {
            next[key] = current[key];
        }
    }

    return next;
}

/** Look again 3 s after each load (`seen`) while `on`. A hidden tab does not: it looks when it shows. */
function usePolling(on, load, seen) {
    useEffect(() => {
        if (!on) {
            return undefined;
        }

        const look = () => !document.hidden && attempt(() => load());
        const timer = setTimeout(look, 3000);

        document.addEventListener("visibilitychange", look);

        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", look);
        };
    }, [Boolean(on), seen]);
}

function RoutineEditPage({ home, scheduleId, address }) {
    const box = useRef(null);
    const [row, setRow] = useState(null);
    const narrow = useNarrow(box, row !== null);
    const [missing, setMissing] = useState(false);
    const [runs, setRuns] = useState({ runs: [], gateLog: [] });
    const [saved, setSaved] = useState(null);
    // What was saved, for a reload from any render: one the list asks for (another tab saved) keeps an edited draft.
    const savedNow = useRef(null);
    const [draft, setDraft] = useState(null);
    const [tab, setTab] = useState("overview");
    const [saving, setSaving] = useState(false);
    const [acting, setBusy] = useState(false);
    const [error, setError] = useState("");
    const request = useRef(0);
    const close = closeFor(home, narrow);

    const { requestClose, prompt, dirty } = useAutomationClose(close, draft, saving, { saved });

    const load = async (keepDraft = true) => {
        const id = ++request.current;
        const [found, ran] = await Promise.all([
            readRow(home, scheduleId),
            actions.scheduleRunsIn(home).catch(() => ({ unavailable: true })),
        ]);

        if (id !== request.current) {
            return;
        }

        if (!found) {
            setMissing(true);

            return;
        }

        const fresh = draftOf(found);
        const before = savedNow.current;

        savedNow.current = fresh;
        setRow(found);
        setRuns({
            unavailable: ran.unavailable,
            runs: ran.runs?.[found.scheduleId] ?? [],
            gateLog: ran.gateLogs?.[found.scheduleId] ?? [],
        });
        setSaved(fresh);
        setDraft((current) => (keepDraft ? rebaseDraft(current, before, fresh) : fresh));
    };

    useEffect(() => {
        attempt(() => load(false));
        const refresh = () => attempt(() => load());

        window.addEventListener("nadi:routines-changed", refresh);

        return () => window.removeEventListener("nadi:routines-changed", refresh);
    }, [home, scheduleId]);

    // While a run is going, look again until it settles.
    const { running, polling, busy, trial, panel, editable } = useRunView(
        row,
        narrow,
        runs.runs,
        acting,
        {
            draft,
            saved,
            setDraft,
            saving,
        },
    );

    usePolling(polling, load, runs);

    if (missing) {
        return html`<${AutomationEmpty}
            box=${box}
            part="routine-page"
            title="Routine"
            text="This routine is gone."
            onClose=${close}
        />`;
    }

    if (!row || !draft) {
        return html`<${AutomationEmpty} box=${box} part="routine-page" text="Loading…" />`;
    }

    const { onPause, onSkip, onEarly, onRun } = runControls(home, row, setBusy);
    const { changes, invalid } = validateDraft(row, saved, draft);
    const over = isOver(row);
    const whenProblem = same(saved.shape, draft.shape) ? "" : shapeProblem(draft.shape);
    const ready = dirty && whenProblem === "" && invalid === "";
    const bots = routineBots(store.state.sessions);
    const bot = bots.find((each) => each.id === row.botId);

    const save = async (event) => {
        event?.preventDefault();

        if (!changes) {
            setError(invalid);

            return;
        }

        const target = bots.find((each) => each.id === changes.move);

        if (
            changes.move !== undefined &&
            !confirm(
                `Move “${draft.title.trim() || row.title}” to ${target?.name ?? "that bot"}? It starts again in a new chat for it, with its spend count at zero; this chat keeps its runs and is archived.`,
            )
        ) {
            return;
        }

        setSaving(true);
        setError("");
        const done = [];
        let failed = false;
        let moved = null;

        try {
            moved = await saveRoutineChanges({ home, row, changes, done });
        } catch (err) {
            const kept = done.length > 0 ? ` (saved: ${done.join(", ")})` : "";

            setError(`${err?.message ?? "Could not save."}${kept}`);
            failed = true;
        }

        notifyRoutinesChanged();

        if (moved) {
            notify("info", `Moved “${moved.title}” to ${moved.bot.name}.`);
            openRoutinePage(moved.sessionId, moved.schedule.id);

            return;
        }

        // The page shows what the server has now, keeping the draft when a step failed; a failed reload says only that.
        await load(failed).catch(() =>
            setError((now) => now || "Saved; could not reload the page."),
        );
        setSaving(false);

        return !failed;
    };

    const remove = () => {
        if (!confirm(`Delete “${row.title}”? It stops running; its chats stay.`)) {
            return;
        }

        attempt(async () => {
            await actions.cancelScheduleIn(home, row.scheduleId);
            notifyRoutinesChanged();
            close();
        });
    };

    const duplicate = () =>
        openNewRoutine({
            botId: row.botId,
            from: {
                ...saved,
                title: `${row.title} (copy)`,
                drop: saved.drop || !saved.ends,
            },
        });
    const copyLink = () =>
        attempt(async () => {
            await navigator.clipboard.writeText(`${location.origin}/s/${home}/routine`);
            notify("info", "Link copied.");
        });

    const items = activity(row, runs.runs, runs.gateLog);
    const head = html`<${RoutineHead}
        row=${row}
        bot=${bot}
        narrow=${narrow}
        busy=${busy}
        running=${running}
        onPause=${onPause}
        onSkip=${onSkip}
        onEarly=${onEarly}
        onRun=${onRun}
        onClose=${requestClose}
    />`;
    const next = (count) =>
        over
            ? html`<p class="muted small">Nothing coming.</p>`
            : html`<${NextRuns}
                  row=${row}
                  ranEarly=${new Set(row.ranEarly ?? [])}
                  busy=${busy}
                  onSkip=${onSkip}
                  onEarly=${onEarly}
                  count=${count}
              />`;
    const settings = html`<form class="routine-page-form" onSubmit=${save}>
        <div class="routine-page-scroll">
            ${
                panel ??
                html`<${SettingsForm}
                row=${row}
                draft=${draft}
                saved=${saved}
                setDraft=${setDraft}
                saving=${saving || over}
                bots=${bots}
                untouched=${same(saved.shape, draft.shape)}
            />`
            }
            <div class="routine-page-col routine-page-end">
                <div class="sheet-shortcuts routine-page-shortcuts">
                    ${
                        !row.program &&
                        html`<button class="button small" type="button" onClick=${duplicate}>
                        <${Icon} name="copy" size=${13} /><span>Duplicate</span>
                    </button>`
                    }
                    <button class="button small" type="button" onClick=${copyLink}>
                        <${Icon} name="link" size=${13} /><span>Copy link</span>
                    </button>
                </div>
                <div class="sheet-danger">
                    <button class="button danger" type="button" onClick=${remove}>
                        Delete routine
                    </button>
                </div>
            </div>
        </div>
        ${
            editable &&
            html`<${Foot}
                problem=${error || (dirty && invalid)}
                saving=${saving}
                dirty=${dirty}
                ready=${ready}
                label="Save"
                busyLabel="Saving…"
                onCancel=${() => {
                    setDraft(saved);
                    setError("");
                }}
            />`
        }
    </form>`;
    const runsList = (limit) =>
        runs.unavailable
            ? html`<p class="error" role="alert">Could not load runs.</p>`
            : html`<${RunsList} items=${items} row=${row} limit=${limit} />`;
    const overview = html`<div class="routine-page-scroll">
        <div class="routine-page-col">
            ${trial}
            ${triggerSection(row, address, next, 3)}
            <${Section}
                label="Latest"
                extra=${html`<button class="text-action" type="button" onClick=${() => setTab("runs")}>
                    All runs
                </button>`}
            >
                ${runsList(2)}
            <//>
        </div>
    </div>`;
    const allRuns = html`<div class="routine-page-scroll">
        <div class="routine-page-col"><${Section} label="All runs">${runsList()}<//></div>
    </div>`;

    return html`<${AutomationPage}
        box=${box}
        part="routine-page"
        narrow=${narrow}
        head=${head}
        settings=${settings}
        side=${html`${triggerSection(row, address, next, 4)}
            <${Section} label=${`Runs · ${items.length}`}>${runsList()}<//>`}
        views=${[
            ["overview", "Overview", overview],
            ["settings", "Settings", settings],
            ["runs", `Runs ${items.length}`, allRuns],
        ]}
        tab=${tab}
        onTab=${setTab}
    />${prompt(save, ready)}`;
}

/** `home` null: a new routine, for `botId`, from `from` (Duplicate). */
export function RoutinePage({ home, scheduleId, botId, from, address }) {
    return home === null || home === undefined
        ? html`<${NewRoutinePage} botId=${botId} from=${from} />`
        : html`<${RoutineEditPage} home=${home} scheduleId=${scheduleId} address=${address} />`;
}
