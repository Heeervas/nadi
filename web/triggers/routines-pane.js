// Sidebar Routines pane (owner only): Cron routines and Hooks with last outcomes and direct links.
import { useEffect, useId, useRef, useState } from "preact/hooks";
import {
    formatBudget,
    GateBadge,
    notifyRoutinesChanged,
    OutcomeBadge,
    scriptRunMessage,
} from "../access/gate-ui.js";
import { routineGroupKey } from "../bots/profile-session-list.js";
import { botOfSession } from "../bots/bot-chip.js";
import { Face, faceOf } from "../faces/face.js";
import { displaySessionTitle } from "../sessions/list/session-kind.js";
import { SessionKindMark } from "../sessions/list/session-row-parts.js";
import { sessionMark } from "../sessions/list/session-state.js";
import { isRoutinePinned, togglePinnedRoutine } from "../sessions/list/sidebar-layout.js";
import {
    actions,
    attempt,
    editSidebar,
    navigate,
    notify,
    openCalendarPage,
    openHookPage,
    openNewRoutine,
    openRoutinePage,
    readBrowserPreference,
    store,
} from "../sessions/stream/store.js";
import { formatWhen, html, Icon, Slide, Spinner, useSlide } from "../shell/ui.js";

import {
    BotLabel,
    clearRanks,
    keepRank,
    ranked,
    resetTab,
    rowKey,
    useRoutineControls,
} from "./routines-controls.js";

const ROUTINE_TAB_KEY = "nadi.routinesTab";

function readRoutineTab() {
    try {
        const stored = readBrowserPreference(localStorage, ROUTINE_TAB_KEY);

        if (stored === "hooks" || stored === "schedules") {
            return stored;
        }

        return "cron";
    } catch {
        return "cron";
    }
}

function runInText(runIn) {
    if (!runIn) {
        return undefined;
    }

    const targetTitle = displaySessionTitle(runIn, runIn.title);

    return `to ${targetTitle}${runIn.gone ? " (unavailable)" : ""}`;
}

function routineRowSession(row, live) {
    const routineKind = row.script ? "script" : row.repeat ? "recurring" : "oneshot";

    return live
        ? {
              ...live,
              title: row.title,
              routine: live.routine ?? row.scheduleId,
              routineKind: live.routineKind ?? routineKind,
          }
        : {
              id: row.sessionId,
              title: row.title,
              routine: row.scheduleId,
              routineKind,
          };
}

/** What Run now did: a script-only routine answers at once, a model one is only started. */
function notifyRun(title, ran) {
    if (!ran) {
        notify("info", `Running “${title}” now.`);

        return;
    }

    notify(ran.outcome === "failed" ? "error" : "info", `${title}: ${scriptRunMessage(ran)}`);
}

/** When a routine runs next and how often; a one-time one that ran says when. */
function cronTiming({ ended, next, repeat, paused, finished, times }) {
    if (ended) {
        return { nextText: `ran ${formatWhen(ended.at)}`, often: "ran once" };
    }

    return {
        nextText: paused || finished || times === 0 ? "" : `next ${formatWhen(next)}`,
        often: repeat ?? "once",
    };
}

function RunButton({ title, running, onRun }) {
    return html`<button
        class="icon-button routine-row-run"
        type="button"
        disabled=${running}
        title=${`Run ${title} now`}
        aria-label=${`Run ${title} now`}
        onClick=${onRun}
    >
        ${running ? html`<${Spinner} hidden=${true} />` : html`<${Icon} name="play" size=${14} />`}
    </button>`;
}

/** How many runs it has left, or how it finished; absent for one that goes on. */
function timesText(row) {
    if (row.finished?.outcome === "failed") {
        return "last run failed";
    }

    if (row.finished || row.times === 0) {
        return "ran all its times";
    }

    if (row.times === undefined || row.every === undefined) {
        return "";
    }

    return `${row.times} ${row.times === 1 ? "run" : "runs"} left${row.drop ? ", then removed" : ""}`;
}

function RoutineSpecs({ row, budgetText }) {
    const times = timesText(row);

    return html`<span class="routine-row-specs">
        ${times && html`<span class="routine-spec mono">${times}</span>`}
        ${row.capReached && html`<span class="routine-held">cap reached</span>`}
        ${row.script && html`<span class="routine-spec mono">no model</span>`}
        ${row.perRun && html`<span class="routine-spec mono">new chat each run</span>`}
        ${row.gate && html`<${GateBadge} gate=${row.gate} />`}
        ${budgetText && html`<span class="routine-spec mono">${budgetText}</span>`}
        ${row.held && html`<span class="routine-held">${row.held}</span>`}
    </span>`;
}

function RunChatLink({ chat, sessionsById, sessions, row }) {
    const created = new Date(chat.createdAt);
    const live = sessionsById?.get(chat.sessionId);
    const chatSession = live
        ? { ...live, title: live.title ?? chat.title }
        : { id: chat.sessionId, title: chat.title };
    const mark = live ? sessionMark(live, sessions) : undefined;
    const title = displaySessionTitle({ title: chat.title }, chat.title || "Run");

    const open = (event) => {
        if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
            event.preventDefault();

            if (row) {
                keepRank(row);
            }

            navigate(chat.sessionId);
        }
    };

    return html`<a class="routine-run-link" href=${`/s/${chat.sessionId}`} onClick=${open}>
        <${SessionKindMark} session=${chatSession} mark=${mark} size=${14} part="routine-run-mark" />
        <span class="routine-run-copy">
            <span class="routine-run-title" title=${chat.title}>${title}</span>
            <span class="routine-run-meta muted mono">
                <time dateTime=${created.toISOString()}>${created.toLocaleString([], {
                    dateStyle: "medium",
                    timeStyle: "medium",
                })}</time>${chat.archived && html` <span class="routine-run-archive">· Archived</span>`}
            </span>
        </span>
        <${Icon} name="chevron" size=${13} />
    </a>`;
}

function RunChatLinks({ chats, children, ...live }) {
    const [expanded, setExpanded] = useState(false);
    const olderId = useId();

    if (!chats?.length) {
        return children;
    }

    const [latest, ...older] = chats;

    return html`<div class="routine-row-foot routine-row-runs" data-part="routine-run-chats" role="group" aria-label="Run chats">
        ${children}
        ${
            older.length > 0 &&
            html`<button
                class="chip routine-runs-fold"
                type="button"
                aria-expanded=${expanded ? "true" : "false"}
                aria-controls=${olderId}
                onClick=${() => setExpanded(!expanded)}
            >
                Older · ${older.length}<${Icon} name="chevron" size=${13} />
            </button>`
        }
        <div class="routine-latest-run">
            <${RunChatLink} key=${latest.sessionId} chat=${latest} ...${live} />
        </div>
        ${
            older.length > 0 &&
            html`<div class="routine-older-runs" id=${olderId} hidden=${!expanded}>
                ${older.map(
                    (chat) =>
                        html`<${RunChatLink} key=${chat.sessionId} chat=${chat} ...${live} />`,
                )}
            </div>`
        }
    </div>`;
}

/** A routine opens its page; another repeating schedule opens its chat, and its ⋯ its Schedules sheet. */
function openRow(row) {
    keepRank(row);

    if (row.routine) {
        openRoutinePage(row.sessionId, row.scheduleId);
    } else {
        navigate(row.sessionId);
    }
}

const markOrder = ["waiting", "working", "failed", "fresh"];

function strongerMark(previous, mark) {
    const rank = markOrder.indexOf(mark.shape);

    return rank >= 0 && (!previous || rank < markOrder.indexOf(previous.shape)) ? mark : previous;
}

/** Include older runs even when the server only lists the most recent links. */
function routineMarks(sessions) {
    const marks = new Map();

    for (const chat of sessions) {
        if (!chat.routineRun || chat.archived || chat.routineEmptyHome) {
            continue;
        }

        const key = routineGroupKey(chat);

        marks.set(key, strongerMark(marks.get(key), sessionMark(chat, sessions)));
    }

    return marks;
}

function rowMark(row, marks, live, sessions) {
    const mark = marks.get(`${row.sessionId}:${row.scheduleId}`);

    if (!live || live.archived || live.routineEmptyHome) {
        return mark;
    }

    const home = sessionMark(live, sessions);

    return row.routine ? strongerMark(mark, home) : home;
}

function rowAction(row, title) {
    if (row.routine && (row.perRun || row.runChats?.length)) {
        return null;
    }

    const label = row.routine ? "Open chat" : `Manage ${title}`;

    const open = () => {
        keepRank(row);
        navigate(
            row.runIn?.sessionId ?? row.sessionId,
            row.routine ? {} : { sheet: { type: "schedules" } },
        );
    };

    return html`<button
        class="icon-button routine-row-manage"
        type="button"
        title=${label}
        aria-label=${label}
        onClick=${open}
    >
        <${Icon} name=${row.routine ? "chat" : "more"} size=${15} />
    </button>`;
}

function canRun({ program, paused, ended, finished, times }) {
    return (
        !ended &&
        !finished &&
        times !== 0 &&
        !program?.held &&
        !program?.pending &&
        !program?.hook &&
        !(program && paused)
    );
}

export function RoutineRun({ row, title = row.title }) {
    const [running, setRunning] = useState(false);

    const runNow = () => {
        setRunning(true);
        attempt(async () => {
            const res = await actions.runScheduleIn(row.sessionId, row.scheduleId);

            notifyRun(title, res?.ran);

            notifyRoutinesChanged();
        }).finally(() => setRunning(false));
    };

    return html`<${RunButton} title=${title} running=${running} onRun=${runNow} />`;
}

function RoutineSidebarPin({ row }) {
    if (!row.routine || !row.botId) {
        return null;
    }

    const key = `${row.sessionId}:${row.scheduleId}`;
    const pinned = isRoutinePinned(store.state.sidebarLayout, key);
    const label = pinned ? "Remove from bot sidebar" : "Show latest run in bot sidebar";

    return html`<button
        type="button"
        class=${`icon-button routine-row-pin${pinned ? " pinned" : ""}`}
        data-part="routine-sidebar-pin"
        aria-pressed=${pinned}
        title=${label}
        aria-label=${label}
        onClick=${() =>
            editSidebar({ sidebarLayout: togglePinnedRoutine(store.state.sidebarLayout, key) })}
    >
        <${Icon} name="pin" size=${13} />
    </button>`;
}

function CronRow({ row, active, sessionsById, sessions, flat }) {
    const rowSession = routineRowSession(row, sessionsById.get(row.sessionId));
    const title = displaySessionTitle(rowSession, row.title || "Routine");
    const budgetText = formatBudget(row.budget, row.spent);
    const { nextText, often } = cronTiming(row);

    return html`<div class=${`routine-row ${active ? "active" : ""}`} data-part="routine-cron-row" data-paused=${!!row.paused}>
        ${flat && html`<span class="routine-bot muted small"><${BotLabel} row=${row} size=${16}/></span>`}
        <div class="routine-row-head">
            <button
                class="routine-row-main"
                type="button"
                aria-current=${active ? "page" : undefined}
                onClick=${() => openRow(row)}
            >
                <span class="routine-row-title-line">
                    <${SessionKindMark}
                        session=${rowSession}
                        mark=${row.mark}
                        size=${14}
                        part="routine-row-mark"
                    />
                    <span class="routine-row-title" data-unread=${!!row.unread} title=${row.title}>${title}</span>
                </span>
                ${
                    row.text &&
                    html`<span class="routine-row-prompt muted small" title=${row.text}>
                        ${row.text}
                    </span>`
                }
                ${row.runIn && html`<span class="routine-row-meta muted small">${runInText(row.runIn)}</span>`}
                <${RoutineSpecs} row=${row} budgetText=${budgetText} />
                ${row.program?.held && html`<span class="badge warn">Held · see Runs</span>`}
            </button>
            <span class="routine-row-head-actions">
                <${RoutineSidebarPin} row=${row} />
                ${canRun(row) && html`<${RoutineRun} row=${row} title=${title} />`}
            </span>
        </div>
        ${row.admissionError && html`<p class="error small" role="status">${row.admissionError}</p>`}
        <div class="routine-row-foot">
<${RunChatLinks} row=${row} chats=${row.runChats} sessionsById=${sessionsById} sessions=${sessions}>
            <div class="routine-row-status">
                ${row.paused && html`<span class="badge warn">Paused</span>`}
                ${row.lastOutcome && html`<${OutcomeBadge} entry=${row.lastOutcome} script=${row.script} showTime=${false} />`}
                <span class="routine-next muted small mono" title=${nextText}>${nextText}</span>
                <span class="muted small" aria-hidden="true">·</span>
                <span class="routine-spec mono">${often}</span>
            </div>
        <//>
            ${rowAction(row, title)}
        </div>
    </div>`;
}

function hookMeta(hook, bot) {
    const used =
        hook.count === 0
            ? "no posts yet"
            : `${hook.count} ${hook.count === 1 ? "post" : "posts"} · ${formatWhen(hook.lastAt)}`;
    const targetTitle = displaySessionTitle({ title: hook.targetTitle }, hook.targetTitle);

    return `to ${bot?.name ?? targetTitle} · ${used}`;
}

function HookSummaryRow({ hook, active, sessions, row, sessionsById, marks }) {
    const mark = row && rowMark(row, marks, sessionsById.get(row.sessionId), sessions);
    const bot = botOfSession(sessions, hook.target);
    const meta = hookMeta(hook, bot);

    return html`<div class=${`routine-row ${active ? "active" : ""}`} data-part="routine-hook-row">
        <div class="routine-row-head">
            <button
                class="routine-row-main"
                type="button"
                aria-current=${active ? "page" : undefined}
                onClick=${() => {
                    keepRank(hook);
                    openHookPage(hook.id);
                }}
            >
                <span class="routine-row-title-line">
                    ${bot && html`<${Face} ...${faceOf(bot)} size=${18} />`}
                    ${
                        row &&
                        html`<${SessionKindMark}
                        session=${{ routine: row.scheduleId, routineKind: "webhook" }}
                        mark=${mark}
                        part="routine-row-mark"
                    />`
                    }
                    <span class="routine-row-title">${hook.name}</span>
                    ${row?.program?.held && html`<span class="badge warn">Held</span>`}
                </span>
                <span class="routine-row-meta muted small" title=${meta}>${meta}</span>
                <span class="routine-row-specs">
                    ${
                        hook.gate
                            ? html`<${GateBadge} gate=${hook.gate} />`
                            : html`<span class="routine-spec mono">${hook.signed ? "GitHub" : "generic"}</span>`
                    }
                </span>
            </button>
        </div>
        <${RunChatLinks} row=${hook} chats=${row?.runChats} sessionsById=${sessionsById} sessions=${sessions} />
        ${
            hook.lastOutcome &&
            html`<div class="routine-row-foot">
                <div class="routine-row-status">
                    <${OutcomeBadge} entry=${hook.lastOutcome} />
                </div>
            </div>`
        }
    </div>`;
}

function RoutinesTabs({ tab, onTab, data, cronCount, schedulesCount, hooksCount }) {
    const tabs = useRef(null);
    const tabBar = useSlide(tabs, "button.on", "x");

    return html`<div
        class="session-tabs routines-tabs"
        data-part="routines-tabs"
        role="tablist"
        aria-label="Routine type"
        ref=${tabs}
    >
        <button
            type="button"
            role="tab"
            data-part="routines-tab"
            data-tab="cron"
            aria-selected=${tab === "cron"}
            class=${tab === "cron" ? "on" : ""}
            onClick=${() => onTab("cron")}
        >
            <span>Cron</span>
            ${data && html`<span class="routine-tab-count mono">${cronCount}</span>`}
        </button>
        <button
            type="button"
            role="tab"
            data-part="routines-tab"
            data-tab="schedules"
            aria-selected=${tab === "schedules"}
            class=${tab === "schedules" ? "on" : ""}
            onClick=${() => onTab("schedules")}
        >
            <span>Schedules</span>
            ${data && html`<span class="routine-tab-count mono">${schedulesCount}</span>`}
        </button>
        <button
            type="button"
            role="tab"
            data-part="routines-tab"
            data-tab="hooks"
            aria-selected=${tab === "hooks"}
            class=${tab === "hooks" ? "on" : ""}
            onClick=${() => onTab("hooks")}
        >
            <span>Hooks</span>
            ${data && html`<span class="routine-tab-count mono">${hooksCount}</span>`}
        </button>
        <${Slide} box=${tabBar} axis="x" />
    </div>`;
}

/** The row whose page (or chat) shows now. */
function isActive(row, conversationId, tool) {
    if (tool?.kind === "hook") {
        return false;
    }

    return tool?.kind === "routine"
        ? tool.home === row.sessionId
        : !row.routine && row.sessionId === conversationId;
}

function BotGroup({ rows, children }) {
    const [open, toggle] = useState(true);
    const unread = rows.filter((r) => r.unread).length;
    const failed = rows.filter((r) => r.failed).length;

    return html`<button class="group-head" aria-expanded=${open} onClick=${() => toggle(!open)}>
        <${Icon} name="chevron" size=${13} />
        <${BotLabel} row=${rows[0]} size=${20} />
        <span class="routine-tab-count">${rows.length}</span>
        ${unread > 0 && html`<span class="badge">${unread} unread</span>`}
        ${failed > 0 && html`<span class="badge warn">${failed} failed</span>`}
    </button>${open && children}`;
}

function CronList({ rows, flat, tab, conversationId, tool, ...live }) {
    if (!rows.length) {
        return html`<div class="sessions-empty routine-empty">
            ${tab === "cron" ? "No routines yet." : "No upcoming schedules."}
        </div>`;
    }

    const card = (row) => html`<${CronRow}
        key=${rowKey(row)}
        row=${row}
        active=${isActive(row, conversationId, tool)}
        flat=${flat}
        ...${live}
    />`;

    if (flat) {
        return rows.map(card);
    }

    return [...Map.groupBy(rows, (row) => row.botId ?? "__other__")].map(
        ([key, group]) => html`
        <${BotGroup} key=${key} rows=${group}>${group.map(card)}<//>`,
    );
}

function HooksList({ hooks, tool, cron, ...live }) {
    if (hooks.length === 0) {
        return html`<div class="sessions-empty routine-empty">
            <p>No webhooks yet.</p>
            <button
                class="button primary small"
                type="button"
                onClick=${() => openHookPage()}
            >
                New webhook
            </button>
        </div>`;
    }

    return hooks.map(
        (hook) => html`<${HookSummaryRow}
            key=${hook.id}
            hook=${hook}
            active=${tool?.kind === "hook" && tool.id === hook.id}
            row=${cron?.find((row) => row.program?.hook === hook.id)}
            ...${live}
        />`,
    );
}

function liveRows(sessions) {
    return {
        sessions,
        sessionsById: new Map(sessions.map((session) => [session.id, session])),
        marks: routineMarks(sessions),
    };
}

export function useRoutineData(key, fetchRows) {
    const [loading, setLoading] = useState(false);
    const [data, setData] = useState(null);
    const [error, setError] = useState("");
    const request = useRef(0);

    const load = () => {
        const id = ++request.current;

        setLoading(true);

        fetchRows()
            .then((next) => {
                if (id === request.current) {
                    setData(next);
                    setError("");
                    setLoading(false);
                }
            })
            .catch((err) => {
                if (id === request.current) {
                    setError(err?.message ?? "Could not load routines.");
                    setLoading(false);
                }
            });
    };

    useEffect(() => {
        load();
        window.addEventListener("nadi:routines-changed", load);

        return () => window.removeEventListener("nadi:routines-changed", load);
    }, [key]);

    return { data, error, loading, load };
}

function useRoutines(sessionCount) {
    const { data, error, loading, load } = useRoutineData(sessionCount, actions.routines);

    const cron = (data?.cron ?? []).filter((row) => !row.program?.hook);
    const schedules = data?.schedules ?? [];
    const hooks = data?.hooks ?? [];

    return { data, error, loading, load, cron, schedules, hooks };
}

/** Owner-only Routines sidebar pane with Cron / Hooks tabs fed by GET /api/routines. */
function PaneItems({ tab, items, cron, ...live }) {
    const hooks = tab === "hooks";
    const rows = items.map((item) => {
        const program = hooks && cron?.find((r) => r.program?.hook === item.id);
        const bot = hooks && botOfSession(live.sessions, item.target);
        const row = hooks
            ? {
                  ...program,
                  ...item,
                  title: item.name,
                  sessionId: item.target,
                  scheduleId: item.id,
                  botId: bot?.id,
                  botName: bot?.name,
                  lastRunAt: item.lastAt,
                  next: -item.createdAt,
              }
            : item;
        const home = program || row;
        const mark = rowMark(
            home,
            live.marks,
            live.sessionsById.get(home.sessionId),
            live.sessions,
        );

        return ranked(row, mark, markOrder);
    });
    const { bar, sorted, flat } = useRoutineControls(rows, hooks);

    return html`${bar}<div class="routine-items">
        ${hooks ? html`<${HooksList} hooks=${sorted} cron=${cron} ...${live}/>` : html`<${CronList} rows=${sorted} flat=${flat} tab=${tab} ...${live}/>`}
    </div>`;
}

export function RoutinesPane() {
    const { conversationId, sessions, tool } = store.state;
    const [tab, setTabState] = useState(readRoutineTab);
    const { data, error, loading, load, cron, schedules, hooks } = useRoutines(sessions.length);

    const setTab = (next) => {
        try {
            localStorage.setItem(ROUTINE_TAB_KEY, next);
        } catch {
            // Keep for this page only.
        }

        if (next !== tab) {
            resetTab();
        }

        setTabState(next);
    };

    const total = cron.length + schedules.length + hooks.length;
    const addLabel = { cron: "New routine", hooks: "New webhook" }[tab];
    const live = { ...liveRows(sessions), conversationId, tool };

    return html`<div class="routines-pane" data-part="routines-pane">
        <div class="sessions-head">
            <span class="section-fold" data-part="routines-list-title">
                <span class="sessions-name">Routines</span>
                <span class="sessions-count">${data ? total : ""}</span>
            </span>
            <button class="routine-refresh" type="button" title="Open calendar" aria-label="Open calendar" onClick=${openCalendarPage}>
                <${Icon} name="calendar" size=${14} />
            </button>
            <button
                class="routine-refresh"
                type="button"
                onClick=${() => {
                    clearRanks();
                    load();
                }}
                aria-label="Refresh routines"
                title="Refresh routines"
            >
                <${Icon} name="reload" size=${14} class=${loading ? "is-spinning" : ""} />
            </button>
            ${
                addLabel &&
                html`<button
                    class="new-button"
                    type="button"
                    title=${addLabel}
                    aria-label=${addLabel}
                    onClick=${() => (tab === "cron" ? openNewRoutine() : openHookPage())}
                >
                    <${Icon} name="plus" size=${15} />
                </button>`
            }
        </div>
        <${RoutinesTabs}
            tab=${tab}
            onTab=${setTab}
            data=${data}
            cronCount=${cron.length}
            schedulesCount=${schedules.length}
            hooksCount=${hooks.length}
        />
        ${error && html`<div class="sessions-empty error" role="alert">${error}</div>`}
        ${!data && !error && html`<div class="sessions-empty">Loading…</div>`}
        ${data && html`<${PaneItems} key=${tab} tab=${tab} items=${{ cron, schedules, hooks }[tab]} cron=${data.cron} ...${live}/>`}
    </div>`;
}
