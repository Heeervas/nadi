import { useRef, useState } from "preact/hooks";
import {
    allSidebarProfileSessions,
    collapsedBotSessions,
    expandedSidebarProfileSessions,
    optedInRoutineLatestIds,
    resolveBotActiveDelegations,
    SIDEBAR_COLLAPSED_UNREAD_CAP,
    SIDEBAR_EXPANDED_MAX,
} from "./profile-session-list.js";
import { isPulsePinned } from "../sessions/list/sidebar-layout.js";
import { getSharedVital, SidebarPulseRow } from "../triggers/vitals-pane.js";

export { SIDEBAR_COLLAPSED_UNREAD_CAP, SIDEBAR_EXPANDED_MAX };
import {
    api,
    attempt,
    canSteer,
    navigate,
    notify,
    openProfileDraft,
    openSheet,
    editSidebar,
    store,
} from "../sessions/stream/store.js";
import { moveBotOrder, prefs } from "../appearance/theme.js";
import { paneRow } from "../sessions/panes/panes.js";
import {
    archiveAction,
    archiveLabel,
    isSessionMoving,
    pinAction,
    renameAction,
    SessionActionBar,
    toggleChatArchive,
} from "../sessions/list/session-actions.js";
import {
    atWork,
    failedRun,
    isSessionUnread,
    linkedAtWork,
    markSessionRead,
    sessionMark,
} from "../sessions/list/session-state.js";
import {
    displaySessionTitle,
    forkBranchState,
    groupDirectForks,
    isActiveSession,
    sessionTitleStatusClass,
    sessionVisualState,
    sheenDelayStyle,
    workingSheenClass,
} from "../sessions/list/session-kind.js";
import {
    ForkPill,
    ForkTwigs,
    SessionKindMark,
    SessionNamingCues,
    SessionStateBadge,
} from "../sessions/list/session-row-parts.js";
import { html, Icon, timeAgo } from "../shell/ui.js";

export { archiveLabel, toggleChatArchive };

/** Both retired-bot controls report removal separately from live cleanup. */
export async function removeRetiredBot(id, name) {
    const { outcome } = await api("x/session-cleanup/remove-bot", { id });
    const removed = `Deleted retired bot ${name}.`;

    if (outcome?.drain === "pending") {
        notify("warning", `${removed} Live cleanup pending.`);
    } else if (outcome?.drain === "complete") {
        notify("info", `${removed} Live cleanup complete.`);
    } else {
        notify("info", removed);
    }
}

/** Like a session row's actions, open on top of the drawer so Back returns to this button. */
function BotMore({ bot }) {
    const recent = `${bot.name} sessions`;
    const showRecent = () =>
        store.set({ sheet: { type: "profile-sessions", id: bot.id, name: bot.name } });

    return html`<button
        class="icon-button bot-recent"
        aria-label=${recent}
        aria-haspopup="dialog"
        title=${recent}
        onClick=${showRecent}
    >
        <${Icon} name="chats" size=${16} />
    </button>`;
}

function botOptInView(sessions, botId, sidebarLayout) {
    const pinnedRoutineKeys = sidebarLayout?.pinnedRoutines ?? [];
    const optedInRoutines = optedInRoutineLatestIds(sessions, botId, pinnedRoutineKeys);
    const pulseVital = isPulsePinned(sidebarLayout, botId) ? getSharedVital(botId) : undefined;

    return { pinnedRoutineKeys, optedInRoutines, pulseVital };
}

function renderBotPulseRow({
    collapsed,
    showPulseShortcut,
    botId,
    pulseVital,
    groupsOpen,
    conversationId,
}) {
    if (collapsed || !showPulseShortcut) {
        return null;
    }

    return html`<${SidebarPulseRow}
        botId=${botId}
        vital=${pulseVital}
        current=${!groupsOpen && pulseVital.pulseChatId === conversationId}
    />`;
}

function branchHasPriority(
    chat,
    { activeId, pinnedSet, optedInRoutines, isWorking, isFailed, isUnread },
) {
    return (
        chat.waiting === true ||
        isWorking(chat) ||
        isFailed(chat) ||
        isUnread(chat) ||
        chat.id === activeId ||
        pinnedSet.has(chat.id) ||
        optedInRoutines.has(chat.id)
    );
}

function makeBranchVisibility({
    activeId,
    pinnedSet,
    optedInRoutines,
    isWorking,
    isFailed,
    isUnread,
    delegations,
    forkTree,
}) {
    const empty = new Set();
    const rootCtx = { activeId, pinnedSet, optedInRoutines, isWorking, isFailed, isUnread };
    const kidCtx = {
        activeId,
        pinnedSet: empty,
        optedInRoutines: empty,
        isWorking,
        isFailed,
        isUnread,
    };

    return (chat) => {
        if (
            branchHasPriority(chat, rootCtx) ||
            (delegations.byParent.get(chat.id)?.length ?? 0) > 0
        ) {
            return true;
        }

        const kids = forkTree.childrenByParent.get(chat.id);

        return Boolean(
            kids?.some(
                (f) =>
                    branchHasPriority(f, kidCtx) ||
                    (delegations.byParent.get(f.id)?.length ?? 0) > 0,
            ),
        );
    };
}

function botListDisplayState({ reorder, hideActions, collapsed, topAllChats, chats, pulseVital }) {
    const showPulseShortcut = Boolean(!reorder && !hideActions && pulseVital);
    const hasAnyChats = Boolean(
        !reorder && !hideActions && (topAllChats.length > 0 || showPulseShortcut),
    );
    const showList = Boolean(
        hasAnyChats && (chats.length > 0 || (!collapsed && showPulseShortcut)),
    );

    return { showPulseShortcut, hasAnyChats, showList };
}

function delegationTargetLabel(chat, ownBotId, botNames) {
    const targetId = chat.profileId ?? chat.worksFor?.id;

    if (!targetId || targetId === ownBotId) {
        return null;
    }

    return `→ ${botNames.get(targetId) ?? targetId}`;
}

/** Both kinds of launch button sit next to, not inside, the More action and session links. */
export function BotGroup({
    bot,
    statusOf,
    children,
    actions,
    reorder,
    hideActions = false,
    menuOpen = false,
    pinnedSessionIds = [],
    onTogglePinSession,
    onArchiveSession,
}) {
    const { sessions, conversationId, tool, sidebarLayout } = store.state;
    const { botRecentCount, botDelegations } = prefs();
    const includeDelegations = botDelegations === true;
    const pinnedSet = new Set(pinnedSessionIds);
    const { pinnedRoutineKeys, optedInRoutines, pulseVital } = botOptInView(
        sessions,
        bot.id,
        sidebarLayout,
    );
    const groupsOpen = tool?.kind === "groups";
    const activeId = !groupsOpen ? (conversationId ?? undefined) : undefined;
    const linkedWorking = linkedAtWork(sessions);
    const isWorking = (chat) => atWork(chat) || linkedWorking.has(chat.id);
    const isFailed = (chat) => failedRun(chat, store.state);
    const isUnread = (chat) => isSessionUnread(chat, store.state);
    const allChats = allSidebarProfileSessions(sessions, bot.id, {
        includeDelegations,
        includeRoutines: true,
        pinnedIds: pinnedSessionIds,
        pinnedRoutineKeys,
        activeId,
        isWorking,
        isFailed,
        isUnread,
    });
    const collapsedBots = new Set(store.state.collapsedBots);
    const [expandedAll, setExpandedAll] = useState(false);
    const [expandedCollapsedUnread, setExpandedCollapsedUnread] = useState(false);
    const [expandedForks, setExpandedForks] = useState(() => new Set());
    const main = bot.main === true;
    const collapsed = main ? !collapsedBots.has(`!${bot.id}`) : collapsedBots.has(bot.id);
    const heading = `${main ? "bot-profile bot-main-profile" : "bot-profile"}${menuOpen ? " menu-open" : ""}`;
    const forkTree = groupDirectForks(allChats, {
        pinnedIds: pinnedSessionIds,
        currentId: activeId,
        isActive: (chat) => isActiveSession(chat) || linkedWorking.has(chat.id),
    });
    const topAllChats = forkTree.roots;
    const allChatIds = new Set(allChats.map((chat) => chat.id));
    const delegations = resolveBotActiveDelegations(sessions, bot.id, allChatIds, {
        activeId,
        isWorking: atWork,
    });
    const botNames = new Map(sessions.filter((s) => s.bot?.id).map((s) => [s.bot.id, s.bot.name]));
    const delegationMetaOf = (chat) => delegationTargetLabel(chat, bot.id, botNames);

    const branchNeedsVisibility = makeBranchVisibility({
        activeId,
        pinnedSet,
        optedInRoutines,
        isWorking,
        isFailed,
        isUnread,
        delegations,
        forkTree,
    });

    const topRecentChats = topAllChats.filter(
        (chat, index) => index < botRecentCount || branchNeedsVisibility(chat),
    );
    const expandedChats = expandedSidebarProfileSessions(topAllChats, {
        pinnedIds: pinnedSessionIds,
        activeId,
        limit: SIDEBAR_EXPANDED_MAX,
        priorityPredicate: branchNeedsVisibility,
    });
    const collapsedPeek = collapsed
        ? collapsedBotSessions(topAllChats, {
              childrenByParent: forkTree.childrenByParent,
              delegationsByParent: delegations.byParent,
              activeId,
              isWorking,
              isFailed,
              isUnread,
              showAllUnread: expandedCollapsedUnread,
          })
        : null;
    const hasMore = !collapsed && topAllChats.length > topRecentChats.length;
    const canExpandInline = !collapsed && expandedChats.length > topRecentChats.length;
    const hasOverflow = !collapsed && topAllChats.length > expandedChats.length;
    const chats = collapsed
        ? (collapsedPeek?.chats ?? [])
        : expandedAll && canExpandInline
          ? expandedChats
          : topRecentChats;
    const { showPulseShortcut, hasAnyChats, showList } = botListDisplayState({
        reorder,
        hideActions,
        collapsed,
        topAllChats,
        chats,
        pulseVital,
    });
    const hasCollapsedOverflow =
        collapsed &&
        collapsedPeek !== null &&
        (collapsedPeek.hiddenUnreadCount > 0 ||
            (expandedCollapsedUnread &&
                collapsedPeek.totalUnreadCount > SIDEBAR_COLLAPSED_UNREAD_CAP));
    const markOf = (chat) => sessionMark(chat, sessions);
    const steers = canSteer();
    const twigActionsOf = (fork) => [
        fork.routine !== undefined && isUnread(fork)
            ? {
                  id: "read",
                  icon: "check",
                  label: "Mark read",
                  ariaLabel: `Mark ${fork.title ?? "routine"} read`,
                  title: "Mark read",
                  className: "sidebar-chat-read",
                  run: () => markSessionRead(fork),
              }
            : null,
        onTogglePinSession &&
            pinAction(fork, {
                mode: "bot-sidebar",
                pinned: pinnedSet.has(fork.id),
                onToggle: () => onTogglePinSession(fork.id),
                className: `sidebar-chat-pin ${pinnedSet.has(fork.id) ? "pinned" : ""}`,
            }),
        renameAction(fork),
        onArchiveSession &&
            archiveAction(fork, {
                ariaLabel: `Archive ${fork.title ?? "New session"}`,
                title: `Archive ${fork.title ?? "New session"}`,
                className: "sidebar-chat-archive",
                onRun: () => onArchiveSession(fork.id),
            }),
    ];
    const toggleForks = (parentId) =>
        setExpandedForks((prev) => {
            const next = new Set(prev);

            if (next.has(parentId)) {
                next.delete(parentId);
            } else {
                next.add(parentId);
            }

            return next;
        });
    const openAllSessions = () =>
        store.set({ sheet: { type: "profile-sessions", id: bot.id, name: bot.name } });

    const toggleCollapse = () => {
        const next = new Set(collapsedBots);

        if (main) {
            const expandedKey = `!${bot.id}`;

            if (next.has(expandedKey)) {
                next.delete(expandedKey);
                next.add(bot.id);
            } else {
                next.delete(bot.id);
                next.add(expandedKey);
            }
        } else if (next.has(bot.id)) {
            next.delete(bot.id);
        } else {
            next.add(bot.id);
        }

        editSidebar({ collapsedBots: [...next] });
    };

    return html`<div class=${`bot-entry ${main ? "bot-entry-main" : ""}`}>
        <div class=${heading}>
            ${children}
            <div class="bot-actions">
                ${
                    reorder ??
                    (!hideActions &&
                        html`<div class="bot-actions-hover">
                                ${actions}
                                <${BotMore} bot=${bot} />
                            </div>
                            ${
                                hasAnyChats &&
                                html`<button
                                    class="icon-button bot-collapse"
                                    aria-expanded=${!collapsed}
                                    aria-label=${
                                        collapsed
                                            ? `Expand ${bot.name} sessions`
                                            : `Collapse ${bot.name} sessions`
                                    }
                                    title=${collapsed ? `Show ${allChats.length} sessions` : "Hide sessions"}
                                    onClick=${toggleCollapse}
                                >
                                    <${Icon} name="down" size=${13} />
                                </button>`
                            }`)
                }
            </div>
        </div>
        ${
            showList &&
            html`<ul
                    class=${`bot-session-list ${collapsed ? "is-peek" : ""}`}
                    aria-label=${`${bot.name} recent and running sessions`}
                >
                    ${renderBotPulseRow({
                        collapsed,
                        showPulseShortcut,
                        botId: bot.id,
                        pulseVital,
                        groupsOpen,
                        conversationId,
                    })}
                    ${chats.map((chat, idx) => {
                        const isPinned = pinnedSet.has(chat.id);
                        const prevPinned = idx > 0 && pinnedSet.has(chats[idx - 1].id);
                        const needsPinDivider = !collapsed && !isPinned && prevPinned;
                        const forks = forkTree.childrenByParent.get(chat.id) ?? [];
                        const activeDels = delegations.byParent.get(chat.id) ?? [];
                        const hasHotFork = forks.some(
                            (fork) =>
                                (activeId !== undefined && fork.id === activeId) ||
                                fork.waiting === true ||
                                isWorking(fork) ||
                                isFailed(fork) ||
                                isUnread(fork) ||
                                (delegations.byParent.get(fork.id)?.length ?? 0) > 0,
                        );
                        const forksOpen = expandedForks.has(chat.id) || hasHotFork;
                        const trouble =
                            forks.length > 0 && !forksOpen ? forkBranchState(forks, markOf) : null;
                        const isTopLevelDelegation =
                            chat.routine === undefined &&
                            (chat.delegatedFrom !== undefined || chat.linkedFrom !== undefined);

                        return html`${
                            needsPinDivider &&
                            html`<li
                                key=${`pin-div-${chat.id}`}
                                class="bot-session-divider"
                                aria-hidden="true"
                            ></li>`
                        }<li key=${chat.id} class="bot-session-item">
                            <${ProfileChatLink}
                                chat=${chat}
                                current=${!groupsOpen && chat.id === conversationId}
                                status=${statusOf(chat)}
                                mark=${markOf(chat)}
                                sidebar=${true}
                                pinned=${isPinned}
                                extraMeta=${isTopLevelDelegation ? delegationMetaOf(chat) : null}
                                forkCount=${forks.length}
                                forksOpen=${forksOpen}
                                forkTrouble=${trouble}
                                onToggleForks=${
                                    forks.length > 0 ? () => toggleForks(chat.id) : undefined
                                }
                                onTogglePin=${
                                    onTogglePinSession
                                        ? () => onTogglePinSession(chat.id)
                                        : undefined
                                }
                                onArchive=${
                                    onArchiveSession ? () => onArchiveSession(chat.id) : undefined
                                }
                            />
                            ${
                                activeDels.length > 0 &&
                                html`<${ForkTwigs}
                                    forks=${activeDels}
                                    currentId=${activeId ?? null}
                                    markOf=${markOf}
                                    steers=${steers}
                                    metaOf=${delegationMetaOf}
                                    ariaLabel="Active delegations"
                                    onOpen=${(id) => navigate(id)}
                                />`
                            }
                            ${
                                forksOpen &&
                                forks.length > 0 &&
                                html`<${ForkTwigs}
                                    forks=${forks}
                                    currentId=${activeId ?? null}
                                    markOf=${markOf}
                                    steers=${steers}
                                    metaOf=${delegationMetaOf}
                                    childrenOf=${(fork) => delegations.byParent.get(fork.id) ?? []}
                                    onOpen=${(id) => navigate(id)}
                                    actionsOf=${twigActionsOf}
                                />`
                            }
                        </li>`;
                    })}
                </ul>
                ${
                    hasCollapsedOverflow &&
                    html`<div class="bot-session-footer">
                        <button
                            type="button"
                            class="bot-show-all"
                            aria-expanded=${expandedCollapsedUnread}
                            onClick=${() => setExpandedCollapsedUnread((was) => !was)}
                        >
                            ${
                                expandedCollapsedUnread
                                    ? "Show fewer unread"
                                    : `+${collapsedPeek.hiddenUnreadCount} more unread`
                            }
                        </button>
                    </div>`
                }
                ${
                    hasMore &&
                    html`<div class="bot-session-footer">
                        ${
                            canExpandInline &&
                            html`<button
                                type="button"
                                class="bot-show-all"
                                aria-expanded=${expandedAll}
                                onClick=${() => setExpandedAll((was) => !was)}
                            >
                                ${expandedAll ? "Show fewer" : "Show more"}
                            </button>`
                        }
                        ${
                            (expandedAll || !canExpandInline) &&
                            hasOverflow &&
                            html`<button
                                type="button"
                                class="bot-show-all bot-show-sheet"
                                aria-haspopup="dialog"
                                onClick=${openAllSessions}
                            >
                                ${`All ${allChats.length} sessions…`}
                            </button>`
                        }
                    </div>`
                }`
        }
    </div>`;
}

export function BotRetirementAction({ session, retired = false }) {
    const { id, bot } = session;
    const [saving, setSaving] = useState(false);
    const missing = retired && bot.fileGone === true;
    const label = retired ? `Restore ${bot.name}` : `Retire ${bot.name}`;

    const change = () => {
        setSaving(true);
        attempt(async () => {
            await api(`bot-retirement/${id}`, { retired: !retired });

            if (!retired) {
                notify("info", `Retired ${bot.name}. Tap to undo.`, () =>
                    attempt(() => api(`bot-retirement/${id}`, { retired: false })),
                );
            }
        }).finally(() => setSaving(false));
    };

    return html`<button
        class=${retired ? "button small bot-restore" : "icon-button bot-retire"}
        type="button"
        aria-label=${missing ? `${label}: file missing` : label}
        title=${label}
        disabled=${missing || saving}
        onClick=${change}
    >
        ${retired ? (missing ? "file missing" : "Restore") : html`<${Icon} name="archive" size=${15} />`}
    </button>`;
}

const stopDrag = (event) => event.stopPropagation();

function dropHandle(handle, y) {
    const targets = [...handle.closest(".bot-items").querySelectorAll("[data-bot-drag]")];

    return targets.reduce(
        (nearest, each) => {
            const rect = each.getBoundingClientRect();
            const distance = Math.abs(y - rect.top - rect.height / 2);

            return distance < nearest.distance ? { handle: each, distance } : nearest;
        },
        { handle, distance: Infinity },
    ).handle;
}

function useBotDrag(move, index) {
    const drag = useRef(null);

    const down = (event) => {
        stopDrag(event);

        if (event.button !== 0 || drag.current !== null) {
            return;
        }

        const handle = event.currentTarget;

        handle.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, start: event.clientY, target: null };
    };

    const track = (event) => {
        stopDrag(event);
        const active = drag.current;

        if (
            active?.pointer !== event.pointerId ||
            (!active.target && Math.abs(event.clientY - active.start) < 4)
        ) {
            return;
        }

        active.target?.removeAttribute("data-bot-drop");
        active.target = dropHandle(event.currentTarget, event.clientY);
        const to = Number(active.target.dataset.botDrag);

        if (to !== index) {
            active.target.dataset.botDrop = to < index ? "before" : "after";
        }
    };

    const end = (event) => {
        stopDrag(event);
        const active = drag.current;

        if (active?.pointer !== event.pointerId) {
            return;
        }

        drag.current = null;
        active.target?.removeAttribute("data-bot-drop");

        if (event.type === "pointerup" && active.target) {
            move(Number(active.target.dataset.botDrag));
        }
    };

    return {
        onPointerDown: down,
        onPointerMove: track,
        onPointerUp: end,
        onPointerCancel: end,
        onLostPointerCapture: end,
    };
}

export function BotOrderControls({ orderedIds, index, bot, name, count, onMove }) {
    const label = name ?? bot?.name ?? "item";
    const total = count ?? orderedIds?.length ?? 0;

    const move = (target) => {
        if (typeof onMove === "function") {
            onMove(target);
        } else if (bot) {
            moveBotOrder(orderedIds, bot.id, target);
        }
    };

    const drag = useBotDrag(move, index);

    return html`
        <button
            class="icon-button bot-drag"
            type="button"
            data-bot-drag=${index}
            aria-label=${`Drag ${label} to reorder`}
            title=${`Drag ${label} to reorder`}
            tabindex="-1"
            ...${drag}
            onTouchStart=${stopDrag}
            onTouchMove=${stopDrag}
            onTouchEnd=${stopDrag}
            onTouchCancel=${stopDrag}
        >
            <${Icon} name="grip" size=${15} stroke=${2.4} />
        </button>
        <div class="bot-order-steps">
            <button
                class="icon-button bot-order-step"
                type="button"
                aria-label="Move up"
                title="Move up"
                disabled=${index === 0}
                onClick=${() => move(index - 1)}
            >
                <${Icon} name="chevron-up" size=${14} />
            </button>
            <button
                class="icon-button bot-order-step"
                type="button"
                aria-label="Move down"
                title="Move down"
                disabled=${index === total - 1}
                onClick=${() => move(index + 1)}
            >
                <${Icon} name="down" size=${14} />
            </button>
        </div>
    `;
}

/** Open a bot from the sidebar or folded rail: named bots open their draft; Om follows `omOpensDraft`. */
export function openBotDraftOrChat(session) {
    if (session.bot?.main === true && prefs().omOpensDraft !== true) {
        navigate(session.id);
    } else {
        openProfileDraft(session.id);
    }
}

/** The launch action for a named bot opens its draft as before. */
export function BotProfile({ row, id, bot, active, fresh, state, line, face }) {
    const groupsOpen = store.state.tool?.kind === "groups";
    const selected = !groupsOpen && (active || store.state.profileDraft?.anchor === id);
    const launch = `New chat with ${bot.name}`;

    return html`<button
        ref=${row}
        class=${`bot-row ${selected ? "active" : ""} ${fresh ? "fresh" : ""}`}
        data-part="bot-row"
        data-state=${state}
        aria-current=${selected ? "page" : undefined}
        aria-label=${launch}
        title=${launch}
        onClick=${() => openProfileDraft(id)}
    >
        ${face}
        <span class="bot-text">
            <span class="bot-name">${bot.name}</span>
            ${line && html`<span class="bot-role">${line}</span>`}
        </span>
    </button>`;
}

function SidebarChatSide({ session, visual, at }) {
    return html`<span class="session-side">
        <${SessionNamingCues} session=${session} />
        <${SessionStateBadge} visual=${visual} />
        ${
            !visual.badge &&
            at &&
            html`<time
                class="session-time"
                datetime=${at.toISOString()}
                title=${at.toLocaleString()}
            >
                ${timeAgo(at.getTime())}
            </time>`
        }
    </span>`;
}

/**
 * Sidebar rows are clean 1-line entries directly on the sidebar background (no tray box, no colored left bars,
 * 5 s sheen on working rows, stationary far-right ForkPill never covered or shifted by hover actions).
 */
export function ProfileChatLink({
    chat,
    current,
    status,
    mark,
    sidebar = false,
    pinned = false,
    extraMeta = null,
    forkCount = 0,
    forksOpen = false,
    forkTrouble = null,
    onToggleForks,
    onTogglePin,
    onArchive,
}) {
    const at = chat.updatedAt ? new Date(chat.updatedAt) : null;
    const rawTitle = chat.title ?? "New session";
    const title = displaySessionTitle(chat);
    const resolvedMark = mark ?? sessionMark(chat);
    const visual = sessionVisualState(resolvedMark, { steers: canSteer() });

    const open = () => {
        if (current && !store.state.tool) {
            store.set({ sheet: null, drawer: false });
        } else {
            navigate(chat.id);
        }
    };

    if (sidebar) {
        const moving = isSessionMoving(chat.id);
        const isInfinite = chat.bot !== undefined;
        const canQuickRead = chat.routine !== undefined && isSessionUnread(chat, store.state);
        const rowActions = [
            canQuickRead && {
                id: "read",
                icon: "check",
                label: "Mark read",
                ariaLabel: `Mark ${rawTitle} read`,
                title: "Mark read",
                className: "sidebar-chat-read",
                run: () => markSessionRead(chat),
            },
            onTogglePin &&
                pinAction(chat, {
                    mode: "bot-sidebar",
                    pinned,
                    onToggle: onTogglePin,
                    className: `sidebar-chat-pin ${pinned ? "pinned" : ""}`,
                }),
            !isInfinite && renameAction(chat),
            onArchive &&
                archiveAction(chat, {
                    ariaLabel: `Archive ${rawTitle}`,
                    title: `Archive ${rawTitle}`,
                    className: "sidebar-chat-archive",
                    onRun: onArchive,
                }),
        ];

        return html`<div
            class=${`sidebar-chat-row ${pinned ? "pinned" : ""} ${moving ? "moving" : ""} ${isInfinite ? "is-infinite-row" : ""} ${workingSheenClass(chat, visual.working)} ${visual.unread ? "is-unread" : ""} ${canQuickRead ? "has-quick-read" : ""} ${forkCount > 0 ? "has-forks" : ""}`}
            data-session-id=${chat.id}
            data-state=${visual.state}
            style=${visual.working ? sheenDelayStyle(chat.id) : undefined}
            ...${paneRow(chat).drag}
        >
            <button
                class=${`profile-chat sidebar-chat ${current ? "active" : ""}`}
                aria-current=${current ? "page" : undefined}
                title=${status ? `${rawTitle} · ${status}` : rawTitle}
                onClick=${open}
            >
                <span class="sidebar-chat-main">
                    <${SessionKindMark}
                        session=${chat}
                        mark=${resolvedMark}
                        size=${13}
                        part="sidebar-chat-mark"
                    />
                    <span class=${`profile-chat-title ${sessionTitleStatusClass(chat)}`}>${title}</span>
                    ${extraMeta && html`<span class="sk-twig-meta">${extraMeta}</span>`}
                </span>
                <${SidebarChatSide} session=${chat} visual=${visual} at=${at} />
            </button>
            <${SessionActionBar}
                session=${chat}
                actions=${rowActions}
                className="sidebar-chat-actions"
                buttonClass="icon-button"
                iconSize=${12}
                activeClass="pinned"
            />
            ${
                forkCount > 0 &&
                html`<${ForkPill}
                    count=${forkCount}
                    expanded=${forksOpen}
                    trouble=${forkTrouble}
                    onToggle=${onToggleForks}
                    sessionTitle=${title}
                />`
            }
        </div>`;
    }

    return html`<button
        class=${`list-item profile-chat ${current ? "active" : ""} ${workingSheenClass(chat, visual.working)}`}
        data-state=${visual.state}
        style=${visual.working ? sheenDelayStyle(chat.id) : undefined}
        aria-current=${current ? "page" : undefined}
        onClick=${open}
    >
        <${SessionKindMark} session=${chat} mark=${resolvedMark} size=${14} part="sheet-chat-mark" />
        <span class="profile-chat-text">
            <span class=${`profile-chat-title ${sessionTitleStatusClass(chat)}`}>${title}</span>
            ${status && html`<span class="muted small">${status}</span>`}
        </span>
        <${SessionNamingCues} session=${chat} />
        <${SessionStateBadge} visual=${visual} />
        ${
            !visual.badge &&
            at &&
            html`<time class="muted small" datetime=${at.toISOString()} title=${at.toLocaleString()}>
                ${timeAgo(chat.updatedAt)}
            </time>`
        }
    </button>`;
}
