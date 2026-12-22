// Sidebar navigation rail, folded bot/folder/pin tiles, computer rail buttons, resize handle, and mobile drawer.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { setPrefs, SIDEBAR_MAX, SIDEBAR_MIN, SIDEBAR_WIDTH } from "../../appearance/theme.js";
import { Avatar, FACE_SCALE } from "../../bots/avatar.js";
import { RailBrandButton } from "../../bots/home.js";
import * as Profiles from "../../bots/bot-profile.js";
import { ExtensionRailButtons } from "../../extensions/extension-ui.js";
import { Face, faceOf } from "../../faces/face.js";
import { useBack } from "../../shell/back.js";
import { useDragToClose } from "../../shell/gestures.js";
import { Splitter } from "../../shell/splitter.js";
import {
    APPLE,
    apartFromViews,
    html,
    Icon,
    railState,
    scrimPress,
    Slide,
    usePresence,
    useSide,
    useSlide,
} from "../../shell/ui.js";
import { usePoll } from "../stream/poll.js";
import {
    activeGroupId,
    canSteer,
    closeTool,
    getGroupIndex,
    openSheet,
    openTool,
    refreshGroups,
    scoped,
    store,
} from "../stream/store.js";
import { botDoing, botFaceState, botHasUnread, botSessions } from "./bot-list.js";
import { isGroupUnread } from "./seen.js";
import { failing, needsYouCount } from "./session-state.js";
import { folderRailAbbr, parseItemKey, resolveSidebarItems } from "./sidebar-layout.js";
import { SidebarGroupFaces } from "./sidebar-unified.js";

/** Monotonic rail face sizes (`48 > 44 > 38` bots; `24 > 22` groups). */
const RAIL_MAIN_FACE = 48;
const RAIL_PIN_FACE = 44;
const RAIL_BOT_FACE = 38;
const RAIL_PIN_GROUP_FACE = 24;
const RAIL_GROUP_FACE = 22;
const FLYOUT_WIDTH = 204;
const FLYOUT_HOVER_OPEN_MS = 95;
const FLYOUT_HOVER_CLOSE_MS = 220;

/**
 * Subagents across the sessions, by state, as the rail counts them: archived sessions only while a subagent works
 * there, as the subagents board shows them.
 */
export function subagentTotals(sessions = store.state.sessions) {
    const totals = { working: 0, waiting: 0, failed: 0, stopped: 0, done: 0, dealt: 0 };

    for (const session of sessions) {
        const counts = session.subagents;

        if (!counts || (session.archived && !counts.working && !counts.waiting)) {
            continue;
        }

        for (const state of Object.keys(totals)) {
            totals[state] += counts[state] ?? 0;
        }
    }

    return totals;
}

/** Open a board in the conversation's place (`"subagents"` or `"running"`), or close it when it already shows. */
export const toggleBoard = (which = "subagents") =>
    store.set((state) =>
        state.board === which
            ? { board: false, boardAgents: null }
            : { board: which, boardAgents: null, drawer: false, page: null, sheet: null },
    );

/** Compute clamped fixed-position coordinates for a folder's compact flyout next to the rail. */
function railFlyoutPosition(tile, itemCount) {
    const tileRect = tile.getBoundingClientRect();
    const railRect = tile.closest(".rail")?.getBoundingClientRect();
    const estHeight = Math.min(340, 38 + itemCount * 36);
    const maxTop = Math.max(12, window.innerHeight - estHeight - 12);
    const top = Math.max(12, Math.min(maxTop, Math.round(tileRect.top - 6)));
    const onRight = railRect && railRect.left > window.innerWidth / 2;

    if (onRight) {
        return {
            top,
            left: Math.max(12, Math.round(railRect.left - FLYOUT_WIDTH - 6)),
            side: "left",
        };
    }

    const baseLeft = Math.max(62, Math.round((railRect?.right ?? 56) + 6));
    const maxLeft = Math.max(62, window.innerWidth - FLYOUT_WIDTH - 12);

    return {
        top,
        left: Math.min(baseLeft, maxLeft),
        side: "right",
    };
}

/** Ultra-compact single-line quick menu (`f3-compact-pill-popover`) anchored beside a folder tile. */
function RailFolderFlyout({ folder, anchor, flyoutRef, onPick, onEnter, onLeave }) {
    const onMenuKeyDown = (event) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            return;
        }

        const menuItems = [...(flyoutRef.current?.querySelectorAll('[role="menuitem"]') ?? [])];

        if (menuItems.length === 0) {
            return;
        }

        event.preventDefault();
        const current = menuItems.indexOf(document.activeElement);
        let nextIndex = 0;

        if (event.key === "ArrowDown") {
            nextIndex = current === -1 ? 0 : (current + 1) % menuItems.length;
        } else if (event.key === "ArrowUp") {
            nextIndex =
                current === -1
                    ? menuItems.length - 1
                    : (current - 1 + menuItems.length) % menuItems.length;
        } else if (event.key === "End") {
            nextIndex = menuItems.length - 1;
        }

        menuItems[nextIndex]?.focus();
    };

    return html`<div
        ref=${flyoutRef}
        class=${`pop-menu rail-flyout ${anchor.side === "left" ? "on-left" : ""}`}
        data-part="rail-folder-flyout"
        data-folder-id=${folder.id}
        role="menu"
        aria-label=${folder.name}
        style=${`top:${anchor.top}px;left:${anchor.left}px`}
        onMouseEnter=${onEnter}
        onMouseLeave=${onLeave}
        onKeyDown=${onMenuKeyDown}
    >
        <div class="rail-flyout-head">
            <span class="rail-flyout-title">${folder.name}</span>
            <span class="rail-flyout-count">${folder.entries.length}</span>
        </div>
        <div class="rail-flyout-list">
            ${folder.entries.map((entry) => {
                const dot = entry.waiting
                    ? { kind: "wait", label: "Waiting for you" }
                    : entry.working
                      ? { kind: "working", label: "Working" }
                      : entry.error
                        ? { kind: "err", label: "Failed" }
                        : null;

                return html`<button
                    key=${entry.key}
                    type="button"
                    role="menuitem"
                    class=${`rail-flyout-row ${entry.active ? "active" : ""}`}
                    data-part="rail-flyout-item"
                    data-kind=${entry.kind}
                    aria-current=${entry.active ? "page" : undefined}
                    onClick=${() => onPick(entry)}
                >
                    <span class="rail-flyout-avatar">
                        ${
                            entry.kind === "bot"
                                ? html`<${Face}
                                      ...${faceOf(entry.session.bot)}
                                      state=${entry.state}
                                      size=${22}
                                      label=${entry.name}
                                  />`
                                : html`<${SidebarGroupFaces}
                                      members=${entry.group.members}
                                      botMap=${entry.botMap}
                                      size=${18}
                                      limit=${2}
                                  />`
                        }
                    </span>
                    <span class="rail-flyout-name">${entry.name}</span>
                    ${
                        dot &&
                        html`<span
                            class=${`rail-flyout-dot ${dot.kind}`}
                            title=${dot.label}
                            aria-label=${dot.label}
                        ></span>`
                    }
                </button>`;
            })}
        </div>
    </div>`;
}

const EMPTY_GROUPS = Object.freeze([]);

function buildRailBotIndex(sessions) {
    let mainBot;
    const nonMainBotIds = [];
    const botSessionById = new Map();
    const allBotsById = new Map();

    for (const session of botSessions(sessions)) {
        allBotsById.set(session.bot.id, session.bot);

        if (session.bot.main === true) {
            mainBot ??= session;
        } else {
            nonMainBotIds.push(session.bot.id);
            botSessionById.set(session.bot.id, session);
        }
    }

    return { mainBot, nonMainBotIds, botSessionById, allBotsById };
}

/**
 * The folded sidebar (`3.9` — `r4-folder-pills` + `f3-compact-pill-popover`):
 * Om at top, translucent Pinned well, compact Folder pills with hover/click flyout, and unfoldered Bots & Groups.
 * Numbered ordinary sessions are intentionally hidden.
 */
function RailTiles() {
    const { sessions, conversationId, groups, me, tool, sidebarLayout: layout } = store.state;
    const items = useRef(null);
    const flyoutRef = useRef(null);
    const triggerRef = useRef(null);
    const openTimer = useRef(null);
    const closeTimer = useRef(null);
    const [flyout, setFlyout] = useState(null);
    const owner = me?.role === "owner" && !scoped();
    const groupsOpen = tool?.kind === "groups";
    const currentGroupId = activeGroupId(store.state);
    const ownerGroups = owner ? groups : EMPTY_GROUPS;
    const { mainBot, nonMainBotIds, botSessionById, allBotsById } = useMemo(
        () => buildRailBotIndex(sessions),
        [sessions, store.state.botOrder],
    );
    const groupById = getGroupIndex(ownerGroups);
    const indicator = useSlide(items, ".ws.active");

    const cancelTimers = () => {
        if (openTimer.current) {
            clearTimeout(openTimer.current);
            openTimer.current = null;
        }

        if (closeTimer.current) {
            clearTimeout(closeTimer.current);
            closeTimer.current = null;
        }
    };

    useEffect(() => () => cancelTimers(), []);

    usePoll(
        async () => {
            if (!owner) {
                return false;
            }

            await refreshGroups({ quiet: true });

            return true;
        },
        { every: 10_000, afterFailure: 15_000 },
        [owner],
    );

    useEffect(() => {
        if (!flyout) {
            return undefined;
        }

        const onPointerDown = (event) => {
            const target = event.target;

            if (
                flyoutRef.current?.contains(target) ||
                target?.closest?.('[data-part="rail-folder"]')
            ) {
                return;
            }

            cancelTimers();
            setFlyout(null);
        };

        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                const restoreFocus =
                    flyout.focusFirst || flyoutRef.current?.contains(document.activeElement);
                const trigger = triggerRef.current;

                cancelTimers();
                setFlyout(null);

                if (restoreFocus && trigger?.isConnected) {
                    trigger.focus();
                }
            }
        };

        const onScrollOrResize = () => {
            cancelTimers();
            setFlyout(null);
        };

        const scroller = items.current;

        document.addEventListener("pointerdown", onPointerDown);
        document.addEventListener("keydown", onKeyDown, true);
        scroller?.addEventListener("scroll", onScrollOrResize, { passive: true });
        window.addEventListener("resize", onScrollOrResize, { passive: true });

        return () => {
            document.removeEventListener("pointerdown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown, true);
            scroller?.removeEventListener("scroll", onScrollOrResize);
            window.removeEventListener("resize", onScrollOrResize);
        };
    }, [flyout !== null]);

    useEffect(() => {
        if (!flyout?.focusFirst) {
            return undefined;
        }

        const frame = requestAnimationFrame(() => {
            flyoutRef.current?.querySelector('[role="menuitem"]')?.focus();
        });

        return () => cancelAnimationFrame(frame);
    }, [flyout?.id, flyout?.focusFirst]);

    const unread = (session) => botHasUnread(session, sessions, store.state);

    const botActive = (session) =>
        !groupsOpen &&
        (session.id === conversationId || store.state.profileDraft?.anchor === session.id);

    const resolveEntry = (key) => {
        const parsed = parseItemKey(key);

        if (!parsed) {
            return null;
        }

        if (parsed.kind === "bot") {
            const session = botSessionById.get(parsed.id);

            if (!session) {
                return null;
            }

            const state = botFaceState(session);

            return {
                key,
                kind: "bot",
                id: parsed.id,
                session,
                name: session.bot.name,
                state,
                doing: botDoing(session),
                waiting: state === "waiting",
                working: state === "working",
                error: state === "error",
                unread: unread(session),
                active: botActive(session),
            };
        }

        const group = groupById.get(parsed.id);

        if (!group) {
            return null;
        }

        return {
            key,
            kind: "group",
            id: parsed.id,
            group,
            botMap: allBotsById,
            name: group.name,
            waiting: group.waiting === true,
            working: group.answering === true,
            unread: isGroupUnread(group, store.state),
            error: false,
            active: currentGroupId === group.id,
        };
    };

    const resolved = resolveSidebarItems(
        { ...layout, filter: "all" },
        { botIds: nonMainBotIds, groupIds: [...groupById.keys()] },
    );
    const pinnedEntries = resolved.pinnedKeys.map(resolveEntry).filter(Boolean);
    const pinnedSet = new Set(pinnedEntries.map((entry) => entry.key));
    const liveFolders = resolved.folders
        .map((folder) => {
            const entries = folder.items.map(resolveEntry).filter(Boolean);

            return {
                id: folder.id,
                name: folder.name,
                abbr: folderRailAbbr(folder.name),
                entries,
                waiting: entries.some((entry) => entry.waiting),
                working: entries.some((entry) => entry.working),
                unread: entries.some((entry) => entry.unread),
                active: entries.some((entry) => entry.active),
            };
        })
        .filter((folder) => folder.entries.length > 0);
    const liveFolderById = new Map(liveFolders.map((folder) => [folder.id, folder]));
    const railTopEntries = resolved.topEntries
        .map((entry) => {
            if (entry.kind === "folder") {
                const folder = liveFolderById.get(entry.id);

                return folder ? { kind: "folder", key: entry.key, folder } : null;
            }

            if (pinnedSet.has(entry.key)) {
                return null;
            }

            return resolveEntry(entry.key);
        })
        .filter(Boolean);
    const activeFolder = flyout ? liveFolders.find((folder) => folder.id === flyout.id) : null;

    const openEntry = (entry) => {
        cancelTimers();
        setFlyout(null);

        if (entry.kind === "bot") {
            Profiles.openBotDraftOrChat(entry.session);
        } else {
            openTool("groups", { groupId: entry.id });
        }
    };

    const scheduleClose = () => {
        if (openTimer.current) {
            clearTimeout(openTimer.current);
            openTimer.current = null;
        }

        if (flyout?.locked) {
            return;
        }

        if (closeTimer.current) {
            clearTimeout(closeTimer.current);
        }

        closeTimer.current = setTimeout(() => {
            closeTimer.current = null;
            setFlyout((current) => (current?.locked ? current : null));
        }, FLYOUT_HOVER_CLOSE_MS);
    };

    const hoverFolder = (folder, tile) => {
        if (closeTimer.current) {
            clearTimeout(closeTimer.current);
            closeTimer.current = null;
        }

        if (openTimer.current) {
            clearTimeout(openTimer.current);
            openTimer.current = null;
        }

        const pos = railFlyoutPosition(tile, folder.entries.length);

        triggerRef.current = tile;

        if (flyout?.id === folder.id) {
            setFlyout((current) => (current ? { ...current, ...pos } : current));

            return;
        }

        const delay = flyout ? 0 : FLYOUT_HOVER_OPEN_MS;

        openTimer.current = setTimeout(() => {
            openTimer.current = null;
            setFlyout({ id: folder.id, ...pos, locked: false, focusFirst: false });
        }, delay);
    };

    const clickFolder = (folder, tile, event) => {
        cancelTimers();
        triggerRef.current = tile;
        const byKeyboard = event?.detail === 0;

        if (flyout?.id === folder.id && flyout.locked) {
            setFlyout(null);

            return;
        }

        const pos = railFlyoutPosition(tile, folder.entries.length);

        setFlyout({ id: folder.id, ...pos, locked: true, focusFirst: byKeyboard });
    };

    const keyDownFolder = (folder, event) => {
        if (!["ArrowRight", "ArrowLeft", "ArrowDown"].includes(event.key)) {
            return;
        }

        event.preventDefault();
        cancelTimers();
        const tile = event.currentTarget;

        triggerRef.current = tile;
        const pos = railFlyoutPosition(tile, folder.entries.length);

        setFlyout({ id: folder.id, ...pos, locked: true, focusFirst: true });
    };

    const renderBotTile = (session, { pinned = false, main = false } = {}) => {
        const active = botActive(session);
        const state = botFaceState(session);
        const doing = botDoing(session);
        const faceSize = main ? RAIL_MAIN_FACE : pinned ? RAIL_PIN_FACE : RAIL_BOT_FACE;

        return html`<button
            key=${session.id}
            type="button"
            class=${`ws ws-bot ${main ? "rail-main-bot" : ""} ${pinned ? "rail-pin-bot" : ""} ${active ? "active" : ""}`}
            data-part="rail-bot"
            data-state=${state}
            title=${doing ? `${session.bot.name}: ${doing}` : session.bot.name}
            aria-label=${`${session.bot.name}${doing ? `, ${doing}` : ""}`}
            aria-current=${active ? "page" : undefined}
            onClick=${() => {
                cancelTimers();
                setFlyout(null);
                Profiles.openBotDraftOrChat(session);
            }}
        >
            <${Face}
                ...${faceOf(session.bot)}
                state=${state}
                size=${faceSize}
                label=${session.bot.name}
            />
            ${unread(session) && html`<span class="unread-dot"></span>`}
        </button>`;
    };

    const renderGroupTile = (entry, { pinned = false } = {}) => {
        const showUnread = !entry.waiting && entry.unread;
        const status = entry.waiting ? ", waiting for you" : showUnread ? ", unread" : "";

        return html`<button
            key=${entry.key}
            type="button"
            class=${`ws rail-group ${pinned ? "rail-pin-group" : ""} ${entry.active ? "active" : ""}`}
            data-part="rail-group"
            data-group-id=${entry.id}
            title=${entry.waiting ? `${entry.name}: waiting for you` : showUnread ? `${entry.name}: unread` : entry.name}
            aria-label=${`${entry.name}${status}`}
            aria-current=${entry.active ? "page" : undefined}
            onClick=${() => openEntry(entry)}
        >
            <${SidebarGroupFaces}
                members=${entry.group.members}
                botMap=${entry.botMap}
                size=${pinned ? RAIL_PIN_GROUP_FACE : RAIL_GROUP_FACE}
                limit=${2}
            />
            ${
                entry.waiting
                    ? html`<span class="rail-wait-dot" aria-hidden="true"></span>`
                    : showUnread && html`<span class="unread-dot" aria-hidden="true"></span>`
            }
        </button>`;
    };

    const renderFolderTile = (folder) => {
        const isOpen = activeFolder?.id === folder.id;
        const attention = folder.waiting || folder.working;
        const folderStatus = folder.waiting
            ? ", waiting for you"
            : folder.working
              ? ", working"
              : folder.unread
                ? ", unread"
                : "";

        return html`<button
            key=${folder.id}
            type="button"
            class=${`rail-folder ${isOpen ? "open" : ""} ${folder.active ? "has-active" : ""}`}
            data-part="rail-folder"
            data-folder-id=${folder.id}
            aria-haspopup="menu"
            aria-expanded=${isOpen}
            title=${`${folder.name} (${folder.entries.length})`}
            aria-label=${`${folder.name}, ${folder.entries.length} ${folder.entries.length === 1 ? "item" : "items"}${folderStatus}`}
            onMouseEnter=${(event) => hoverFolder(folder, event.currentTarget)}
            onMouseLeave=${scheduleClose}
            onKeyDown=${(event) => keyDownFolder(folder, event)}
            onClick=${(event) => clickFolder(folder, event.currentTarget, event)}
        >
            <${Icon} name="folder" size=${14} />
            <span class="rail-folder-lbl">${folder.abbr}</span>
            ${
                attention
                    ? html`<span class="rail-wait-dot" aria-hidden="true"></span>`
                    : folder.unread && html`<span class="unread-dot" aria-hidden="true"></span>`
            }
        </button>`;
    };

    return html`<div class="rail-items" ref=${items}>
            <${Slide} box=${indicator} />
            ${mainBot && renderBotTile(mainBot, { main: true })}
            ${
                pinnedEntries.length > 0 &&
                html`<div class="rail-pinned" data-part="rail-pinned" aria-label="Pinned">
                    ${pinnedEntries.map((entry) =>
                        entry.kind === "bot"
                            ? renderBotTile(entry.session, { pinned: true })
                            : renderGroupTile(entry, { pinned: true }),
                    )}
                </div>`
            }
            ${
                railTopEntries.length > 0 &&
                (mainBot || pinnedEntries.length > 0) &&
                html`<span class="ws-rule" aria-hidden="true"></span>`
            }
            ${railTopEntries.map((entry, idx) => {
                const folderBreak =
                    layout.topOrder.length === 0 &&
                    idx > 0 &&
                    railTopEntries[idx - 1].kind === "folder" &&
                    entry.kind !== "folder";
                const tile =
                    entry.kind === "folder"
                        ? renderFolderTile(entry.folder)
                        : entry.kind === "bot"
                          ? renderBotTile(entry.session)
                          : renderGroupTile(entry);

                return folderBreak
                    ? html`<span key=${`rule:${entry.key}`} class="ws-rule" aria-hidden="true"></span>
                          ${tile}`
                    : tile;
            })}
        </div>
        ${
            activeFolder &&
            html`<${RailFolderFlyout}
                folder=${activeFolder}
                anchor=${flyout}
                flyoutRef=${flyoutRef}
                onPick=${openEntry}
                onEnter=${cancelTimers}
                onLeave=${scheduleClose}
            />`
        }`;
}

/**
 * The owner's shared-computer tools on the rail: terminal and desktop, each a page in the conversation's place,
 * lit while it is open. Groups live directly in the unified sidebar and collapsed rail.
 */
function ComputerRailButtons() {
    // The view is read at the click, not as the rail draws: the rail is not drawn again as an answer streams.
    const { tool } = store.state;
    const buttons = [
        {
            id: "terminal",
            icon: "terminal",
            label: "Terminal",
            title: "Terminal on the shared computer",
            open: tool?.kind === "terminal",
            run: () =>
                tool?.kind === "terminal"
                    ? closeTool()
                    : openTool("terminal", { cwd: store.state.view?.agent?.cwd }),
        },
        {
            id: "desktop",
            icon: "monitor",
            label: "Desktop",
            title: "The shared computer's desktop",
            open: tool?.kind === "desktop",
            run: () => (tool?.kind === "desktop" ? closeTool() : openTool("desktop")),
        },
    ];

    return buttons.map(
        (each) => html`<button
            key=${each.id}
            class=${`rail-button ${each.open ? "open" : ""}`}
            data-part="rail-button"
            data-rail=${each.id}
            title=${each.title}
            aria-label=${each.label}
            aria-pressed=${each.open ? "true" : "false"}
            onClick=${each.run}
        >
            <${Icon} name=${each.icon} size=${19} />
        </button>`,
    );
}

/**
 * The rail beside the session list: the mark (home), the sessions (which fold the sidebar), then the subagents board,
 * extensions' buttons, the theme, and you. Folded, it holds the sessions too, numbered. In the drawer and on a phone's
 * home screen it does not fold, and the mark is a mark. noid: no more than that; running now, people, and providers are
 * in the launcher, peek tiles in the top bar, and the main bot heads the bot list.
 */
export function Rail({ foldable = false, folded = false }) {
    const { sessions, me } = store.state;
    const board = store.state.board === "subagents";
    const canStart = canSteer() && !scoped();
    const agents = subagentTotals(sessions);
    const live = agents.working + agents.waiting;
    const failed = failing(agents);
    // The Sessions button counts the sessions that need you, as Priority's tab does.
    const needs = needsYouCount(sessions);
    const sessionsLabel =
        needs > 0 ? `Sessions, ${needs} ${needs === 1 ? "needs" : "need"} you` : "Sessions";
    const needsBadge =
        needs > 0 && html`<span class="rail-count attn" data-part="rail-needs">${needs}</span>`;
    const keys = APPLE ? "⌘B" : "Ctrl+B";
    const fold = () => setPrefs({ sidebar: folded ? "open" : "rail" });

    return html`<nav class="rail" data-part="rail" aria-label="Sessions and tools">
        <${RailBrandButton} foldable=${foldable} folded=${folded} />
        <span class="rail-gap"></span>
        ${
            foldable
                ? html`<button
                    class=${`rail-button ${folded ? "" : "on"}`}
                    data-part="rail-button"
                    data-state=${railState(!folded)}
                    title=${`Sessions (${keys} ${folded ? "unfolds" : "folds"} the list)`}
                    aria-label=${sessionsLabel}
                    aria-expanded=${!folded}
                    onClick=${fold}
                >
                    <${Icon} name="chat" size=${19} />
                    ${needsBadge}
                </button>`
                : html`<span
                    class="rail-button on"
                    data-part="rail-button"
                    data-state="open"
                    title="Sessions"
                    aria-label=${sessionsLabel}
                    aria-current="page"
                >
                    <${Icon} name="chat" size=${19} />
                    ${needsBadge}
                </span>`
        }
        ${!folded && html`<span class="rail-fill"></span>`}
        ${
            folded &&
            canStart &&
            html`<button
                class="rail-button rail-new"
                data-part="rail-button"
                title="New session (Alt+N)"
                aria-label="New session"
                onClick=${() => openSheet({ type: "cwd", mode: "new" })}
            >
                <${Icon} name="plus" size=${19} />
            </button>`
        }
        ${folded && html`<${RailTiles} />`}
        <button
            class=${`rail-button rail-agents ${live > 0 ? "lit" : ""} ${board ? "open" : ""}`}
            data-part="rail-button"
            data-state=${railState(board, live > 0)}
            title="Subagents in every session"
            aria-label=${[
                "Subagents",
                live > 0 && `${live} at work`,
                agents.waiting > 0 && `${agents.waiting} waiting for approval`,
                failed > 0 && `${failed} failed`,
            ]
                .filter(Boolean)
                .join(", ")}
            aria-pressed=${board}
            onClick=${() => toggleBoard("subagents")}
        >
            <${Icon} name="fork" size=${19} />
            ${live > 0 && html`<span class="rail-count">${live}</span>`}
            ${
                (failed > 0 || agents.waiting > 0) &&
                html`<span class="rail-trouble" aria-hidden="true"></span>`
            }
        </button>
        ${me?.role === "owner" && html`<${ComputerRailButtons} />`}
        <${ExtensionRailButtons} />
        <${RailMe} me=${me} />
    </nav>`;
}

/** You, at the rail's foot: your face opens the account menu; a dot says the owner's Stop all is on (`menu.js`). */
function RailMe({ me }) {
    const role = { owner: "owner", viewer: "view only" }[me?.role] ?? "guest";
    const pausedAll = me?.role === "owner" && store.state.server?.pausedAll === true;

    return html`<button
        class="rail-button rail-me"
        data-part="rail-button"
        title=${`${me?.name ?? ""} · ${role}${pausedAll ? " · Everything paused" : ""}`}
        aria-label=${pausedAll ? "You and settings, everything paused" : "You and settings"}
        aria-haspopup="menu"
        aria-expanded=${store.state.sheet?.type === "account"}
        onClick=${() => openSheet({ type: "account" })}
    >
        ${me && html`<${Avatar} person=${me} size=${RAIL_MAIN_FACE / FACE_SCALE} />`}
        ${pausedAll && html`<span class="rail-trouble" aria-hidden="true"></span>`}
    </button>`;
}

/** Not drawn again as an answer streams: it reads no conversation's view. */
export const RailNav = apartFromViews(Rail);

/**
 * Drag the sidebar's edge to resize it, or step it with the arrow keys; a double click puts back its usual width. No
 * wider than the stylesheet lets it be: 40% of the screen.
 */
export function ResizeHandle() {
    const ref = useRef(null);
    // A theme may put the sidebar on the right: the handle goes to its other edge, and drags the other way.
    const side = useSide(ref, (handle) => handle.parentElement);

    return html`<span class="splitter-host" ref=${ref} hidden></span>
        <${Splitter}
            edge=${side === "right" ? "left" : "right"}
            label="Resize the sidebar"
            variable="--sidebar-w"
            min=${SIDEBAR_MIN}
            max=${() => Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_WIDTH, innerWidth * 0.4))}
            commit=${(width) => setPrefs({ sidebarWidth: width })}
            reset=${() => setPrefs({ sidebarWidth: SIDEBAR_WIDTH })}
        />`;
}

/** The rail and the session list, sliding in from the left on narrow screens. */
export function Drawer({ SessionList: List, children } = {}) {
    const [open, leaving] = usePresence(store.state.drawer || null, 200);
    const ref = useRef(null);
    const close = () => store.set({ drawer: false });
    // A theme may slide it in from the right: it is dragged back that way.
    const side = useSide(ref);

    useBack(store.state.drawer === true, close);
    // Not under a row's actions, which a long press opens over it: the finger that opened them may still move.
    useDragToClose(ref, {
        dir: side,
        onClose: close,
        enabled: Boolean(open) && !leaving && !store.state.sheet,
    });
    // Esc closes it, as it does a sheet; one over it closes first.
    useEffect(() => {
        if (!open || leaving) {
            return undefined;
        }

        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !store.state.sheet &&
                !store.state.launcher
            ) {
                event.preventDefault();
                close();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [open, leaving]);

    if (!open) {
        return null;
    }

    return html`<div class=${leaving ? "leaving" : ""} inert=${leaving}>
        <div
            class="overlay drawer-overlay"
            data-part="scrim"
            data-for="drawer"
            onMouseDown=${scrimPress(close)}
        >
            <aside
                class="drawer"
                data-part="drawer"
                data-state=${leaving ? "closing" : undefined}
                ref=${ref}
            >
                <${RailNav} />
                ${List ? html`<${List} compact=${true} />` : children}
            </aside>
        </div>
    </div>`;
}
