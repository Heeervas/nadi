/**
 * Shared session lifecycle actions (archive, pin, unread, rename, copy link) and `<SessionActionBar>`, used across
 * Bot Home (portada), Bots sidebar, "All N sessions", Sessions tab, touch long-press `SessionSheet`, Conversation
 * menu, and Launcher.
 */
import { useState } from "preact/hooks";
import { isPinned, togglePin } from "../../appearance/theme.js";
import { PopoverMenu } from "../../shell/controls.js";
import { copyText, html, Icon } from "../../shell/ui.js";
import {
    actions,
    canSteer,
    isUnread,
    navigate,
    notify,
    openSheet,
    setUnread,
    stillMoving,
    store,
} from "../stream/store.js";
import { cutWhole } from "../transcript/cut.js";
import { paneRow } from "../panes/panes.js";

/** `text` cut to `length` characters at most, with an ellipsis: a title or a command in a notice. */
const truncate = (text, length) => (text.length > length ? `${cutWhole(text, length - 1)}…` : text);

/** "Tap" or "Click", for a notice's "… to undo". */
export const undoWord = () => (matchMedia("(pointer: coarse)").matches ? "Tap" : "Click");

/** Mark sessions as on their way into the archive (true) or out of it (false). */
function markMoving(ids, archived) {
    store.set((state) => ({
        moving: stillMoving(
            { ...state.moving, ...Object.fromEntries(ids.map((id) => [id, archived])) },
            state.sessions,
        ),
    }));
    setTimeout(() => unmarkMoving(ids, archived), 10_000);
}

/** Drop the marks, but not ones made since the other way (an undo, say). */
function unmarkMoving(ids, archived) {
    if (!ids.some((id) => store.state.moving[id] === archived)) {
        return;
    }

    store.set((state) => {
        const moving = { ...state.moving };

        for (const id of ids) {
            if (moving[id] === archived) {
                delete moving[id];
            }
        }

        return { moving };
    });
}

/**
 * Archive sessions, or bring them back, then say so in a notice that undoes it. Archiving the open session leaves it
 * for the home screen; undoing that opens it again.
 */
export async function setArchived(ids, archived, { undo = true } = {}) {
    if (ids.length === 0) {
        return;
    }

    const titles = new Map(
        store.state.sessions.map((session) => [session.id, session.title ?? "New session"]),
    );

    markMoving(ids, archived);
    const results = await Promise.allSettled(
        ids.map((id) => actions.updateSession(id, { archived })),
    );
    const done = ids.filter((_, index) => results[index].status === "fulfilled");

    if (done.length > 0) {
        // Archiving and a quick undo can reach the session list as no change at all: say that one happened.
        store.set((state) => ({ archiveChanges: state.archiveChanges + 1 }));
    }

    // Rows that failed come back at once; the rest stay dimmed until the server's list shows them moved.
    unmarkMoving(
        ids.filter((id) => !done.includes(id)),
        archived,
    );
    const failed = results.find((result) => result.status === "rejected");

    if (failed) {
        notify("error", failed.reason?.message ?? String(failed.reason));
    }

    const open = store.state.conversationId;
    const left = undo && archived && done.includes(open);

    if (left) {
        navigate(null);
    }

    if (!undo || done.length === 0) {
        return;
    }

    const what =
        done.length === 1
            ? `“${truncate(titles.get(done[0]) ?? "", 48)}”`
            : `${done.length} sessions`;

    notify(
        "info",
        `${archived ? "Archived" : "Unarchived"} ${what}. ${undoWord()} to undo.`,
        async () => {
            await setArchived(done, !archived, { undo: false });

            if (left && store.state.conversationId === null) {
                navigate(open);
            }
        },
    );

    // Archiving leaves repeating schedules running, with their reports in a session nobody looks at: say so, in one
    // notice for them all, so a bulk archive does not push the undo out of the notices.
    const kept = archived
        ? done
              .map((id) => ({ id, repeating: results[ids.indexOf(id)].value?.repeating ?? 0 }))
              .filter((each) => each.repeating > 0)
        : [];
    const total = kept.reduce((sum, each) => sum + each.repeating, 0);

    if (kept.length > 0) {
        const first = `“${truncate(titles.get(kept[0].id) ?? "", 48)}”`;
        const schedules = `${total} repeating schedule${total === 1 ? "" : "s"}`;

        notify(
            "info",
            kept.length === 1
                ? `${first} keeps ${schedules} running. ${undoWord()} to see ${total === 1 ? "it" : "them"}.`
                : `${kept.length} archived sessions keep ${schedules} running. ${undoWord()} to see those of ${first}.`,
            () => navigate(kept[0].id, { sheet: { type: "schedules" } }),
        );
    }
}

export function archiveLabel(session, suffix = "") {
    if (session?.botRetired) {
        return `Restore ${session.bot.name}…`;
    }

    return `${session?.archived ? "Unarchive" : "Archive"}${suffix}`;
}

export function archiveIcon(session) {
    return session?.archived ? "unarchive" : "archive";
}

export function isSessionMoving(id) {
    return store.state.moving[id] !== undefined;
}

/** Whether the current person can archive/unarchive this session (the main bot's anchor and group rooms stay). */
export function canArchiveSession(session) {
    return (
        Boolean(session) &&
        canSteer() &&
        session.bot?.main !== true &&
        session.groupRoom === undefined
    );
}

/** Pure bulk-archive eligibility check: group internal rooms, main bot anchor, and retired bots (in Archived) never qualify. */
export function isSessionBulkArchivable(session, { archived = false } = {}) {
    if (!session || session.groupRoom !== undefined || session.bot?.main === true) {
        return false;
    }

    if (archived && session.botRetired === true) {
        return false;
    }

    return true;
}

/** Whether `session` can be checked/archived in bulk Edit mode by the current person. */
export function canBulkSelectSession(session, { archived = false } = {}) {
    return canSteer() && isSessionBulkArchivable(session, { archived });
}

function isSessionActive(session) {
    const counts = session?.subagents ?? {};

    return (
        session?.busy === true ||
        session?.waiting === true ||
        (counts.working ?? 0) + (counts.waiting ?? 0) > 0
    );
}

/**
 * Inspect selected sessions for bulk archive/unarchive:
 * - Always strips group internal rooms (`groupRoom`), the main bot anchor, and retired bots in Archived.
 * - Flags `needsConfirm` when archiving any active (`busy`/waiting/working) or pinned session.
 */
export function analyzeBulkArchive(sessions, { archived = false, isPinnedFn = null } = {}) {
    const ids = [];
    let activeCount = 0;
    let pinnedCount = 0;

    for (const session of sessions ?? []) {
        if (!isSessionBulkArchivable(session, { archived })) {
            continue;
        }

        ids.push(session.id);

        if (!archived) {
            if (isSessionActive(session)) {
                activeCount += 1;
            }

            if (typeof isPinnedFn === "function" && isPinnedFn(session)) {
                pinnedCount += 1;
            }
        }
    }

    return {
        ids,
        activeCount,
        pinnedCount,
        needsConfirm: !archived && (activeCount > 0 || pinnedCount > 0),
    };
}

/** Concise inline confirmation copy when archiving active and/or pinned sessions. */
export function bulkArchiveConfirmText({ ids, activeCount, pinnedCount }) {
    const total = ids.length;
    const noun = total === 1 ? "session" : "sessions";

    if (activeCount > 0 && pinnedCount > 0) {
        return `Archive ${total} ${noun}? Includes ${activeCount} active and ${pinnedCount} pinned.`;
    }

    if (activeCount > 0) {
        const detail = activeCount === 1 ? "1 is active" : `${activeCount} are active`;

        return `Archive ${total} ${noun}? ${detail}.`;
    }

    if (pinnedCount > 0) {
        const detail = pinnedCount === 1 ? "1 is pinned" : `${pinnedCount} are pinned`;

        return `Archive ${total} ${noun}? ${detail}.`;
    }

    return `Archive ${total} ${noun}?`;
}

const EMPTY_BULK_ANALYSIS = Object.freeze({
    ids: [],
    activeCount: 0,
    pinnedCount: 0,
    needsConfirm: false,
});

const EMPTY_ID_SET = new Set();

/**
 * Shared bulk-select state machine used by Bot Home `Recent` and `ProfileSessionsSheet`.
 * Keeps selection intersected with currently visible selectable sessions; confirmation binds to the
 * exact `selectionKey` so any selection or list change cancels stale confirmations synchronously.
 */
export function useBulkSelect({
    sessions,
    archived = false,
    isPinnedFn = null,
    onAfterArchive = null,
}) {
    const [editMode, setEditMode] = useState(false);
    const [selected, setSelected] = useState(() => new Set());
    const [confirmingKey, setConfirmingKey] = useState(null);

    const list = sessions ?? [];
    const hasSelectable = list.some((session) => canBulkSelectSession(session, { archived }));
    const selectable = editMode
        ? list.filter((session) => canBulkSelectSession(session, { archived }))
        : [];
    const selectableIds = editMode ? selectable.map((session) => session.id) : [];
    const selectableIdSet = editMode ? new Set(selectableIds) : EMPTY_ID_SET;
    const chosenSessions =
        editMode && selected.size > 0
            ? selectable.filter((session) => selected.has(session.id))
            : [];
    const chosen = chosenSessions.map((session) => session.id);
    const analysis =
        chosenSessions.length > 0
            ? analyzeBulkArchive(chosenSessions, { archived, isPinnedFn })
            : EMPTY_BULK_ANALYSIS;
    const allSelected = editMode && selectable.length > 0 && chosen.length === selectable.length;
    const selectionKey = chosen.join(",");
    const confirmMessage =
        editMode &&
        confirmingKey !== null &&
        confirmingKey === selectionKey &&
        analysis.needsConfirm
            ? bulkArchiveConfirmText(analysis)
            : null;

    const exitEdit = () => {
        setEditMode(false);
        setSelected(new Set());
        setConfirmingKey(null);
    };

    const toggleEdit = () => {
        if (editMode) {
            exitEdit();
        } else {
            setEditMode(true);
            setSelected(new Set());
            setConfirmingKey(null);
        }
    };

    const toggleId = (id) => {
        if (!selectableIdSet.has(id)) {
            return;
        }

        setConfirmingKey(null);
        setSelected((prev) => {
            const next = new Set(prev);

            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }

            return next;
        });
    };

    const toggleSelectAll = () => {
        setConfirmingKey(null);
        setSelected(allSelected ? new Set() : new Set(selectableIds));
    };

    const executeArchive = () => {
        if (analysis.ids.length === 0) {
            return;
        }

        const targets = analysis.ids;

        exitEdit();
        void setArchived(targets, !archived);
        onAfterArchive?.(targets);
    };

    const requestArchive = () => {
        if (analysis.ids.length === 0) {
            return;
        }

        if (analysis.needsConfirm) {
            setConfirmingKey(selectionKey);

            return;
        }

        executeArchive();
    };

    return {
        editMode,
        hasSelectable,
        selected,
        selectableIdSet,
        toggleEdit,
        exitEdit,
        toggleId,
        barProps: {
            selectedCount: chosen.length,
            totalSelectable: selectable.length,
            allSelected,
            archived,
            canArchive: canSteer(),
            confirmMessage,
            onToggleSelectAll: toggleSelectAll,
            onArchive: requestArchive,
            onConfirmArchive: executeArchive,
            onCancelConfirm: () => setConfirmingKey(null),
            onDone: exitEdit,
        },
    };
}

/** App-drawn 16 px checkbox indicator (matches `design.md`: `--r-seg`, accent fill when checked). */
export function BulkSelectCheckbox({ checked }) {
    return html`<span
        class=${`bulk-check ${checked ? "checked" : ""}`}
        data-part="bulk-check"
        aria-hidden="true"
    >
        ${checked && html`<${Icon} name="check" size=${11} stroke=${2.6} />`}
    </span>`;
}

/**
 * Shared sticky bottom action bar for bulk session selection & archive (`N selected · Select all · Archive (N) · Done`),
 * with inline confirmation prompt when archiving active or pinned sessions.
 */
export function BulkSelectBar({
    selectedCount,
    totalSelectable,
    allSelected,
    archived = false,
    canArchive = true,
    confirmMessage = null,
    onToggleSelectAll,
    onArchive,
    onConfirmArchive,
    onCancelConfirm,
    onDone,
    extraActions = null,
    className = "",
}) {
    if (confirmMessage) {
        return html`<div
            class=${`select-bar bulk-select-bar is-confirming ${className}`.trim()}
            data-part="bulk-select-bar"
            role="alertdialog"
            aria-label="Confirm archive"
        >
            <span class="bulk-select-confirm-msg">${confirmMessage}</span>
            <div class="bulk-select-actions">
                <button
                    type="button"
                    class="button small bulk-select-cancel"
                    onClick=${onCancelConfirm}
                >
                    Cancel
                </button>
                <button
                    type="button"
                    class="button small primary bulk-select-confirm"
                    onClick=${onConfirmArchive}
                >
                    Archive anyway
                </button>
            </div>
        </div>`;
    }

    const archiveText = archived ? `Unarchive (${selectedCount})` : `Archive (${selectedCount})`;

    return html`<div
        class=${`select-bar bulk-select-bar ${className}`.trim()}
        data-part="bulk-select-bar"
        role="group"
        aria-label="Selected sessions"
    >
        <span class="select-count">
            <b>${selectedCount}</b>
            <span class="select-word"> selected</span>
        </span>
        <div class="bulk-select-actions">
            ${
                totalSelectable > 0 &&
                onToggleSelectAll &&
                html`<button
                    type="button"
                    class="button small bulk-select-all"
                    onClick=${onToggleSelectAll}
                >
                    ${allSelected ? "Deselect all" : "Select all"}
                </button>`
            }
            ${extraActions}
            ${
                canArchive &&
                html`<button
                    type="button"
                    class="button small primary bulk-select-archive"
                    disabled=${selectedCount === 0}
                    onClick=${onArchive}
                >
                    ${archiveText}
                </button>`
            }
            <button type="button" class="button small bulk-select-done" onClick=${onDone}>
                Done
            </button>
        </div>
    </div>`;
}

/** Whether the current person can rename this session's title (bot anchors and archived ones too; never a Group room). */
export function canRenameSession(session) {
    return Boolean(session) && canSteer() && session.groupRoom === undefined;
}

export function toggleChatArchive(session, archive = setArchived) {
    if (session.botRetired) {
        openSheet({ type: "bot", id: session.id });
    } else {
        void archive([session.id], !session.archived);
    }
}

export function renameSession(session) {
    openSheet({ type: "rename", id: session.id });
}

export function sessionUrl(id) {
    return `${location.origin}/s/${id}`;
}

export function copySessionLink(id) {
    return copyText(sessionUrl(id)).then(
        () => notify("info", "Link copied. Other signed-in devices can open it."),
        () => notify("error", "Could not copy."),
    );
}

/** Build an archive/unarchive/restore action descriptor, or null when disallowed. */
export function archiveAction(
    session,
    { labelSuffix = "", ariaLabel, title, className = "", onRun, onAfter } = {},
) {
    if (!canArchiveSession(session)) {
        return null;
    }

    const label = archiveLabel(session, labelSuffix);

    return {
        id: "archive",
        icon: archiveIcon(session),
        label,
        ariaLabel: ariaLabel ?? label,
        title: title ?? label,
        className,
        disabled: isSessionMoving(session.id),
        run: () => {
            if (onRun) {
                onRun();
            } else {
                toggleChatArchive(session, setArchived);
            }

            onAfter?.();
        },
    };
}

/**
 * Build a pin/unpin action descriptor:
 * - "global": Sessions tab & workspace order (`togglePin`)
 * - "bot-sidebar" / "bot-home": unified per-bot pins synced between `BotWorkspaceDoc` and `SidebarLayoutDoc`
 */
export function pinAction(
    session,
    {
        mode = "global",
        pinned: suppliedPinned,
        onToggle,
        label,
        ariaLabel,
        title,
        className = "",
        foldOnMobile = false,
        disabled = false,
    } = {},
) {
    if (!session || session.archived || session.groupRoom !== undefined) {
        return null;
    }

    const pinned = mode === "global" ? isPinned(session.id) : Boolean(suppliedPinned);
    const run = mode === "global" ? () => togglePin(session.id) : onToggle;

    if (!run) {
        return null;
    }

    const defaults =
        mode === "bot-home"
            ? {
                  label: pinned ? "Unpin from bot home" : "Pin on bot home",
                  ariaLabel: pinned ? "Unpin from bot home" : "Pin on bot home",
                  title: pinned ? "Unpin from bot home" : "Pin on bot home",
              }
            : mode === "bot-sidebar"
              ? {
                    label: pinned ? "Unpin from bot sidebar" : "Pin in bot sidebar",
                    ariaLabel: pinned
                        ? `Unpin ${session.title ?? "New session"}`
                        : `Pin ${session.title ?? "New session"}`,
                    title: pinned ? "Unpin from bot sidebar" : "Pin in bot sidebar",
                }
              : {
                    label: pinned ? "Unpin" : "Pin to the top",
                    ariaLabel: pinned ? "Unpin" : "Pin",
                    title: pinned ? "Unpin" : "Pin to the top",
                };

    return {
        id: "pin",
        icon: "pin",
        label: label ?? defaults.label,
        ariaLabel: ariaLabel ?? defaults.ariaLabel,
        title: title ?? defaults.title,
        active: pinned,
        pressed: pinned,
        className,
        foldOnMobile,
        disabled: disabled || isSessionMoving(session.id),
        run,
    };
}

/** Build a mark-read / mark-unread action descriptor for Sessions list & touch sheet. */
export function unreadAction(session, { slot, onRead, className = "" } = {}) {
    if (!session || session.archived) {
        return null;
    }

    if (slot === "ready" && onRead) {
        return {
            id: "read",
            icon: "check",
            label: "Mark read",
            ariaLabel: "Mark read",
            title: "Mark read",
            dataPart: "session-read",
            className,
            run: () => onRead(session.id),
        };
    }

    const marked = isUnread(session.id);

    return {
        id: "unread",
        icon: marked ? "check" : "unread",
        label: marked ? "Mark read" : "Mark unread",
        ariaLabel: marked ? "Mark read" : "Mark unread",
        title: marked ? "Mark read" : "Mark unread",
        active: marked,
        className,
        run: () => setUnread(session.id, !marked),
    };
}

/** Build a rename action descriptor, or null when disallowed. */
export function renameAction(session, { label = "Rename" } = {}) {
    if (!canRenameSession(session)) {
        return null;
    }

    return {
        id: "rename",
        icon: "pencil",
        label,
        ariaLabel: label,
        title: label,
        disabled: isSessionMoving(session.id),
        run: () => renameSession(session),
    };
}

/** Standard Global Sessions row hover actions (omits Rename on Infinite bot rows). */
export function sessionRowActions({ session, slot, editMode = false, onRead } = {}) {
    if (slot === "needs" || editMode) {
        return [];
    }

    const isInfinite = session.bot !== undefined;

    return [
        archiveAction(session),
        slot === "ready"
            ? unreadAction(session, { slot, onRead })
            : pinAction(session, { mode: "global", className: "session-pin" }),
        slot !== "ready" && unreadAction(session, { className: "session-unread" }),
        !isInfinite && !session.archived && slot !== "ready" && renameAction(session),
    ].filter(Boolean);
}

/** Build a copy-link action descriptor. */
export function copyLinkAction(session, { label = "Copy link" } = {}) {
    if (!session) {
        return null;
    }

    return {
        id: "link",
        icon: "link",
        label,
        ariaLabel: label,
        title: label,
        run: () => void copySessionLink(session.id),
    };
}

/**
 * Shared row/card action bar: renders inline icon buttons plus an optional anchored `⋯` `PopoverMenu`.
 * Inline items marked `foldOnMobile` hide on narrow screens (`<= 699px`), while menu items marked `mobileOnly` appear
 * in the overflow menu on narrow screens so mobile cards keep fast 1-tap archive without crowding.
 * Given its `session`, every row's bar ends with "Open to the side" on desktop (`panes.js`), wherever the row is.
 */
export function SessionActionBar({
    session,
    actions: inlineActions = [],
    menuActions = [],
    menuLabel = "More session actions",
    menuOpen: controlledOpen,
    onMenuOpenChange,
    className = "",
    buttonClass = "icon-button",
    iconSize = 14,
    activeClass = "on",
}) {
    const [localOpen, setLocalOpen] = useState(false);
    const open = controlledOpen ?? localOpen;
    const setOpen = (next) => (onMenuOpenChange ?? setLocalOpen)(next);

    const items = [...inlineActions, session && paneRow(session).action].filter(Boolean);
    const menuItems = menuActions.filter(Boolean);

    if (items.length === 0 && menuItems.length === 0) {
        return null;
    }

    return html`<div class=${["sa-bar", className].filter(Boolean).join(" ")}>
        ${items.map((action) => {
            const classes = [
                buttonClass,
                action.className,
                action.active ? activeClass : "",
                action.foldOnMobile ? "sa-fold-mobile" : "",
            ]
                .filter(Boolean)
                .join(" ");

            // Keep literal `data-part="session-read"` visible to static theme-surface verification.
            if (action.dataPart === "session-read") {
                return html`<button
                    key=${action.id}
                    type="button"
                    class=${classes}
                    data-part="session-read"
                    aria-label=${action.ariaLabel ?? action.label}
                    title=${action.title ?? action.label}
                    aria-pressed=${action.pressed === undefined ? undefined : action.pressed ? "true" : "false"}
                    disabled=${action.disabled || undefined}
                    onClick=${(event) => {
                        event.stopPropagation();
                        action.run();
                    }}
                >
                    <${Icon} name=${action.icon} size=${action.iconSize ?? iconSize} />
                </button>`;
            }

            return html`<button
                key=${action.id}
                type="button"
                class=${classes}
                data-part=${action.dataPart}
                aria-label=${action.ariaLabel ?? action.label}
                title=${action.title ?? action.label}
                aria-pressed=${action.pressed === undefined ? undefined : action.pressed ? "true" : "false"}
                disabled=${action.disabled || undefined}
                onClick=${(event) => {
                    event.stopPropagation();
                    action.run();
                }}
            >
                <${Icon} name=${action.icon} size=${action.iconSize ?? iconSize} />
            </button>`;
        })}
        ${
            menuItems.length > 0 &&
            html`<${PopoverMenu}
                open=${open}
                onClose=${() => setOpen(false)}
                label=${menuLabel}
                className="sa-menu"
                trigger=${html`<button
                    type="button"
                    class=${[buttonClass, "sa-more", open ? "on" : ""].filter(Boolean).join(" ")}
                    aria-label=${menuLabel}
                    aria-haspopup="menu"
                    aria-expanded=${open}
                    title="More actions"
                    onClick=${(event) => {
                        event.stopPropagation();
                        setOpen(!open);
                    }}
                >
                    <${Icon} name="more" size=${iconSize} />
                </button>`}
            >
                ${menuItems.map((entry, index) => {
                    if (entry.type === "separator") {
                        return html`<div
                            key=${entry.id ?? `sep-${index}`}
                            class=${`sb-menu-sep ${entry.mobileOnly ? "sa-mobile-only" : ""}`}
                            role="separator"
                        ></div>`;
                    }

                    if (entry.type === "heading") {
                        return html`<div
                            key=${entry.id ?? `head-${index}`}
                            class=${`sb-menu-heading ${entry.mobileOnly ? "sa-mobile-only" : ""}`}
                            role="presentation"
                        >
                            ${entry.label}
                        </div>`;
                    }

                    const isRadio = entry.checked !== undefined;
                    const itemClasses = [
                        "sb-menu-item",
                        isRadio && entry.checked ? "checked" : "",
                        entry.danger ? "danger" : "",
                        entry.mobileOnly ? "sa-mobile-only" : "",
                    ]
                        .filter(Boolean)
                        .join(" ");

                    return html`<button
                        key=${entry.id ?? `item-${index}`}
                        type="button"
                        class=${itemClasses}
                        role=${isRadio ? "menuitemradio" : "menuitem"}
                        aria-checked=${isRadio ? (entry.checked ? "true" : "false") : undefined}
                        disabled=${entry.disabled || undefined}
                        onClick=${(event) => {
                            event.stopPropagation();
                            setOpen(false);
                            entry.run();
                        }}
                    >
                        ${
                            isRadio
                                ? html`<span class="sb-menu-check">
                                      ${entry.checked && html`<${Icon} name="check" size=${12} />`}
                                  </span>`
                                : entry.icon && html`<${Icon} name=${entry.icon} size=${13} />`
                        }
                        <span class="sb-menu-label">${entry.label}</span>
                    </button>`;
                })}
            <//>`
        }
    </div>`;
}
