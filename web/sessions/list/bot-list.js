// Sidebar bot list: active bots, folders, pins, reordering, main bot hero row, retired bots, and live bot activity.
import { useEffect, useRef, useState } from "preact/hooks";
import * as Profiles from "../../bots/bot-profile.js";
import { Face, faceOf } from "../../faces/face.js";
import { usePinnedPulseVitals } from "../../triggers/vitals-pane.js";
import { PopoverMenu } from "../../shell/controls.js";
import { html, Icon } from "../../shell/ui.js";
import { paneRowFor } from "../panes/panes.js";
import {
    activeGroupId,
    attempt,
    editSidebar,
    navigate,
    openSheet,
    openTool,
    readBrowserPreference,
    scoped,
    store,
} from "../stream/store.js";
import { isGroupUnread } from "./seen.js";
import { atWork, failedRun, isSessionUnread, SectionHead, sessionMark } from "./session-state.js";
import {
    assignItemToFolder,
    botKey,
    createFolder,
    deleteFolder,
    folderOfItem,
    groupKey,
    isItemPinned,
    moveItemInFolder,
    moveTopOrder,
    parseItemKey,
    pinnedSessionIds,
    renameFolder,
    resolveSidebarItems,
    setSidebarFilter,
    toggleFolderCollapsed,
    toggleFolderSeparator,
    togglePinnedCollapsed,
    togglePinnedItem,
    togglePinnedSession,
} from "./sidebar-layout.js";
import {
    FolderAssignButton,
    PinnedStrip,
    PinToggleButton,
    SidebarControls,
    SidebarFolderSection,
    SidebarGroupRow,
} from "./sidebar-unified.js";

const { BotProfile } = Profiles;

/** A bot's face shows how it is: at work, waiting for you, failed, or idle. */
const FACE_STATES = { waiting: "waiting", working: "working", failed: "error" };

/** Whether the retired bots list is open on this device; it starts folded. */
const RETIRED_OPEN_KEY = "nadi.retiredBotsOpen";

function compareBots(a, b, order) {
    return (
        Number(b.main === true) - Number(a.main === true) ||
        (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size) ||
        a.name.localeCompare(b.name)
    );
}

/** Every non-archived session belonging to this bot: its anchor, fresh chats, delegations, linked runs, and forks. */
function botRelatedSessions(session, sessions) {
    const botId = session?.bot?.id;

    if (!botId || !Array.isArray(sessions)) {
        return session ? [session] : [];
    }

    const list = [];
    let hasSelf = false;

    for (const chat of sessions) {
        if (chat.id === session.id) {
            list.push(chat);
            hasSelf = true;

            continue;
        }

        if (chat.archived) {
            continue;
        }

        if (
            chat.bot?.id === botId ||
            chat.profileId === botId ||
            chat.worksFor?.id === botId ||
            chat.forkedFrom?.ownerBot?.botId === botId ||
            chat.forkedFrom?.id === session.id
        ) {
            list.push(chat);
        }
    }

    if (!hasSelf) {
        list.unshift(session);
    }

    return list;
}

function botGroupWorking(session, groups) {
    const botId = session?.bot?.id;

    if (!botId || !Array.isArray(groups)) {
        return false;
    }

    return groups.some(
        (group) =>
            group?.answering === true &&
            (group.answeringBot === botId ||
                (group.answeringBot === undefined &&
                    Array.isArray(group.members) &&
                    group.members.includes(botId))),
    );
}

/** Combined activity for a bot across its anchor, fresh sessions, hidden delegations, forks, and active groups. */
function botActivity(session, sessions = store.state.sessions, groups = store.state.groups) {
    if (!session?.bot) {
        const mark = sessionMark(session, sessions);
        const key = mark.shape.split(" ")[0];

        return {
            state: FACE_STATES[key] ?? "idle",
            label: ["working", "waiting", "failed"].includes(key) ? mark.label : undefined,
        };
    }

    const related = botRelatedSessions(session, sessions);
    let workingLabel;
    let waitingLabel;
    let failedLabel;

    for (const chat of related) {
        const mark = sessionMark(chat, sessions);
        const key = mark.shape.split(" ")[0];

        if (key === "working" && workingLabel === undefined) {
            workingLabel = mark.label;
        } else if (key === "waiting" && waitingLabel === undefined) {
            waitingLabel = mark.label;
        } else if (
            key === "failed" &&
            failedLabel === undefined &&
            (chat.id === session.id || mark.shape === "failed")
        ) {
            failedLabel = mark.label;
        }
    }

    if (workingLabel === undefined && botGroupWorking(session, groups)) {
        workingLabel = "Working";
    }

    if (waitingLabel !== undefined) {
        return { state: "waiting", label: waitingLabel };
    }

    if (workingLabel !== undefined) {
        return { state: "working", label: workingLabel };
    }

    if (failedLabel !== undefined) {
        return { state: "error", label: failedLabel };
    }

    return { state: "idle", label: undefined };
}

/** The face state of a bot's session, including hidden fresh sessions and delegations. */
export function botFaceState(
    session,
    sessions = store.state.sessions,
    groups = store.state.groups,
) {
    return botActivity(session, sessions, groups).state;
}

/** What a bot is doing, when that matters: working, waiting for approval, or failed; else undefined. */
export function botDoing(session, sessions = store.state.sessions, groups = store.state.groups) {
    return botActivity(session, sessions, groups).label;
}

/** Whether any non-archived session belonging to this bot (anchor, chats, forks, routines) is unread. */
export function botHasUnread(session, sessions = store.state.sessions, state = store.state) {
    if (!session?.bot) {
        return isSessionUnread(session, state) && session?.id !== state.conversationId;
    }

    return botRelatedSessions(session, sessions).some(
        (chat) => chat.id !== state.conversationId && isSessionUnread(chat, state),
    );
}

/** Aggregate live signals for a collapsed sidebar folder: waiting, unseen failed, working, unread. */
function folderSignals(folder, { botSessionById, groupById, sessions, state }) {
    const waiting = { count: 0, sessionId: null, groupId: null };
    const failed = { count: 0, sessionId: null };
    let working = 0;
    let unread = 0;
    const seenSessions = new Set();

    for (const key of folder.items) {
        const parsed = parseItemKey(key);

        if (!parsed) {
            continue;
        }

        if (parsed.kind === "group") {
            const group = groupById.get(parsed.id);

            if (!group) {
                continue;
            }

            if (group.waiting === true) {
                waiting.count += 1;

                if (waiting.sessionId === null && waiting.groupId === null) {
                    waiting.groupId = group.id;
                }
            } else if (group.answering === true) {
                working += 1;
            } else if (isGroupUnread(group, state)) {
                unread += 1;
            }

            continue;
        }

        const botSession = botSessionById.get(parsed.id);

        if (!botSession) {
            continue;
        }

        for (const chat of botRelatedSessions(botSession, sessions)) {
            if (seenSessions.has(chat.id)) {
                continue;
            }

            seenSessions.add(chat.id);

            if (chat.waiting === true) {
                waiting.count += 1;

                if (waiting.sessionId === null) {
                    waiting.sessionId = chat.id;
                }
            } else if (failedRun(chat, state)) {
                failed.count += 1;

                if (failed.sessionId === null) {
                    failed.sessionId = chat.id;
                }
            } else if (atWork(chat)) {
                working += 1;
            } else if (chat.id !== state.conversationId && isSessionUnread(chat, state)) {
                unread += 1;
            }
        }
    }

    return { waiting, failed, working, unread };
}

/** What a bot's row says under its name: what it is doing when that matters, else what it last said, else its role. */
const botLine = (session) => botDoing(session) ?? session.said ?? session.bot.role;

/** The Bots tab and folded rail share this browser's order, with the main bot always first. */
export function botSessions(sessions, hiddenBy = "botRetired") {
    const order = new Map(store.state.botOrder.map((id, index) => [id, index]));

    return sessions
        .filter((session) => session.bot !== undefined && !session[hiddenBy])
        .sort((a, b) => compareBots(a.bot, b.bot, order));
}

/** The main bot at the top of the list: dedicated Hero Om row with face, name, and live status. */
export function MainBot({ session, active, size }) {
    const { bot } = session;
    const groupsOpen = store.state.tool?.kind === "groups";
    const selected = !groupsOpen && (active || store.state.profileDraft?.anchor === session.id);
    const state = botFaceState(session);
    const line = botLine(session);

    return html`<button
        class=${`bot-main ${selected ? "active" : ""}`}
        data-part="bot-row"
        data-state=${state}
        aria-current=${selected ? "page" : undefined}
        title=${session.said ?? bot.role ?? bot.name}
        onClick=${() => Profiles.openBotDraftOrChat(session)}
    >
        <${Face}
            ...${faceOf(bot)}
            state=${state}
            size=${size}
            label=${bot.name}
        />
        <span class="bot-text">
            <span class="bot-name">${bot.name}</span>
            ${line && html`<span class="bot-role">${line}</span>`}
        </span>
    </button>`;
}

export function BotRow({ session, active, size }) {
    const { bot } = session;
    const row = useRef(null);
    const state = botFaceState(session);
    const line = botLine(session);
    const fresh = botHasUnread(session);

    // The open bot stays in sight in its scrolling section.
    useEffect(() => {
        if (active) {
            row.current?.scrollIntoView({ block: "nearest" });
        }
    }, [active]);

    const face = html`<${Face} ...${faceOf(bot)} state=${state} size=${size} label=${bot.name} />`;

    return html`<${BotProfile}
        row=${row}
        id=${session.id}
        bot=${bot}
        active=${active}
        fresh=${fresh}
        state=${state}
        line=${line}
        face=${face}
    />`;
}

export function RetiredBotDelete({ session }) {
    const { id, bot } = session;
    const [confirming, setConfirming] = useState(false);
    const [deleting, setDeleting] = useState(false);

    if (bot.file !== undefined && bot.fileClaimReleased !== true) {
        return null;
    }

    const remove = () => {
        setDeleting(true);
        attempt(() => Profiles.removeRetiredBot(id, bot.name)).finally(() => {
            setDeleting(false);
            setConfirming(false);
        });
    };

    if (confirming) {
        return html`<span class="bot-retired-confirm">
            <button
                class="button small"
                type="button"
                disabled=${deleting}
                onClick=${() => setConfirming(false)}
            >
                Cancel
            </button>
            <button
                class="button small danger bot-delete"
                type="button"
                disabled=${deleting}
                onClick=${remove}
            >
                ${deleting ? "Deleting…" : "Confirm"}
            </button>
        </span>`;
    }

    return html`<button
        class="button small danger bot-delete"
        type="button"
        aria-label=${`Delete ${bot.name}`}
        title=${`Delete ${bot.name}`}
        onClick=${() => setConfirming(true)}
    >
        Delete
    </button>`;
}

export function RetiredBots({ sessions, owner }) {
    const [open, setOpen] = useState(
        () => readBrowserPreference(localStorage, RETIRED_OPEN_KEY) === "1",
    );

    if (sessions.length === 0) {
        return null;
    }

    const fold = () => {
        localStorage.setItem(RETIRED_OPEN_KEY, open ? "0" : "1");
        setOpen(!open);
    };

    return html`<section class=${`bot-retired${open ? "" : " folded"}`} aria-label="Retired bots">
        <${SectionHead}
            name="Retired"
            count=${sessions.length}
            part="retired-bots-title"
            folded=${!open}
            onFold=${fold}
        />
        ${
            open &&
            sessions.map(
                (session) => html`<div class="bot-retired-row" key=${session.id}>
                    <span>${session.bot.name}</span>
                    ${
                        owner &&
                        html`<span class="bot-retired-actions">
                            <${Profiles.BotRetirementAction} session=${session} retired />
                            <${RetiredBotDelete} session=${session} />
                        </span>`
                    }
                </div>`,
            )
        }
    </section>`;
}

export function SidebarBot({
    session,
    compact,
    owner,
    order,
    reorderControls,
    hideActions = false,
    extraActions,
    menuOpen = false,
    pinnedSessionIds = [],
    onTogglePinSession,
    onArchiveSession,
}) {
    const { bot } = session;
    const main = bot.main === true;
    const groupsOpen = store.state.tool?.kind === "groups";
    const Row = main ? MainBot : BotRow;
    const [mainSize, botSize] = compact ? [48, 34] : [52, 36];
    const reorder =
        !main &&
        (reorderControls ??
            (order
                ? html`<${Profiles.BotOrderControls}
                      bot=${bot}
                      orderedIds=${order}
                      index=${order.indexOf(bot.id)}
                  />`
                : undefined));
    const actions =
        !main && !hideActions
            ? html`${extraActions}${owner && html`<${Profiles.BotRetirementAction} session=${session} />`}`
            : undefined;

    return html`<${Profiles.BotGroup}
        bot=${bot}
        statusOf=${botDoing}
        actions=${actions}
        reorder=${reorder || undefined}
        hideActions=${hideActions}
        menuOpen=${menuOpen}
        pinnedSessionIds=${pinnedSessionIds}
        onTogglePinSession=${onTogglePinSession}
        onArchiveSession=${onArchiveSession}
    >
        <${Row}
            session=${session}
            active=${!groupsOpen && session.id === store.state.conversationId}
            size=${main ? mainSize : botSize}
        />
    <//>`;
}

function botOrderToggleLabel(reorder) {
    return reorder
        ? html`<${Icon} name="check" size=${13} /><span>Done</span>`
        : html`<${Icon} name="reorder" size=${14} />`;
}

/** Up/down step controls for reordering bots and groups inside a folder (touch- and desktop-safe). */
function FolderItemOrderControls({ name, count, index, onStep }) {
    return html`<div class="bot-order-steps" data-part="folder-order-steps">
        <button
            class="icon-button bot-order-step"
            type="button"
            aria-label=${`Move ${name} up`}
            title="Move up"
            disabled=${index === 0}
            onClick=${(event) => {
                event.stopPropagation();
                onStep(-1);
            }}
        >
            <${Icon} name="chevron-up" size=${14} />
        </button>
        <button
            class="icon-button bot-order-step"
            type="button"
            aria-label=${`Move ${name} down`}
            title="Move down"
            disabled=${index === count - 1}
            onClick=${(event) => {
                event.stopPropagation();
                onStep(1);
            }}
        >
            <${Icon} name="down" size=${14} />
        </button>
    </div>`;
}

export function BotList({ compact, canStart, onArchiveSession }) {
    const { sessions, me, groups, tool, sidebarLayout: layout } = store.state;
    const bots = botSessions(sessions);
    const retired = sessions.filter((session) => session.bot !== undefined && session.botRetired);
    const mainBot = bots.find(({ bot }) => bot.main === true);
    const nonMainBots = bots.filter(({ bot }) => bot.main !== true);

    const ids = nonMainBots.map(({ bot }) => bot.id);
    const owner = me?.role === "owner" && !scoped();
    const [reordering, setReordering] = useState(false);
    const [openMenu, setOpenMenu] = useState(null);
    const [creatingFolder, setCreatingFolder] = useState(false);
    const [pendingFolderItem, setPendingFolderItem] = useState(null);
    const groupsOpen = tool?.kind === "groups";
    const currentGroupId = activeGroupId(store.state);
    const ownerGroups = owner ? groups : [];

    usePinnedPulseVitals(owner, layout);

    if (bots.length === 0 && retired.length === 0 && ownerGroups.length === 0 && !canStart) {
        return null;
    }

    const updateLayout = (transform) =>
        editSidebar({ sidebarLayout: transform(store.state.sidebarLayout) });

    const botSessionById = new Map(nonMainBots.map((session) => [session.bot.id, session]));
    const allBotsById = new Map(bots.map((session) => [session.bot.id, session.bot]));
    const groupById = new Map(ownerGroups.map((group) => [group.id, group]));
    const resolved = resolveSidebarItems(layout, {
        botIds: ids,
        groupIds: ownerGroups.map((group) => group.id),
    });
    const topEntries = resolved.topEntries;
    const topKeys = topEntries.map((entry) => entry.key);
    const canReorderTop = topKeys.length >= 2;
    const canReorder = canReorderTop || resolved.folders.some((folder) => folder.items.length >= 2);
    const reorder = canReorder && reordering;

    const commitOrderedLayout = (next) => {
        const nextResolved = resolveSidebarItems(next, {
            botIds: ids,
            groupIds: ownerGroups.map((group) => group.id),
        });
        const nextBotIds = [];
        const seenBots = new Set();

        for (const entry of nextResolved.topEntries) {
            if (entry.kind === "bot" && !seenBots.has(entry.id)) {
                seenBots.add(entry.id);
                nextBotIds.push(entry.id);
            } else if (entry.kind === "folder") {
                for (const itemKey of entry.folder.items) {
                    const parsed = parseItemKey(itemKey);

                    if (parsed?.kind === "bot" && !seenBots.has(parsed.id)) {
                        seenBots.add(parsed.id);
                        nextBotIds.push(parsed.id);
                    }
                }
            }
        }

        for (const id of ids) {
            if (!seenBots.has(id)) {
                nextBotIds.push(id);
            }
        }

        editSidebar({ sidebarLayout: next, botOrder: nextBotIds });
    };

    const moveTopItem = (key, targetIndex) =>
        commitOrderedLayout(moveTopOrder(store.state.sidebarLayout, topKeys, key, targetIndex));

    const moveFolderItem = (folderId, visibleItems, key, delta) =>
        commitOrderedLayout(
            moveItemInFolder(store.state.sidebarLayout, folderId, key, delta, visibleItems),
        );

    const openPinnedItem = (item) => {
        if (item.kind === "bot") {
            const target = botSessionById.get(item.id);

            if (target) {
                Profiles.openBotDraftOrChat(target);
            }
        } else {
            openTool("groups", { groupId: item.id });
        }
    };

    const pinnedItems = resolved.pinnedKeys
        .map((key) => {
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
                    name: session.bot.name,
                    bot: session.bot,
                    state,
                    waiting: state === "waiting",
                    active:
                        !groupsOpen &&
                        (session.id === store.state.conversationId ||
                            store.state.profileDraft?.anchor === session.id),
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
                name: group.name,
                members: group.members,
                botMap: allBotsById,
                waiting: group.waiting === true,
                active: currentGroupId === group.id,
            };
        })
        .filter(Boolean);

    const startNewFolder = (assignKey = null) => {
        setOpenMenu(null);
        setPendingFolderItem(assignKey);
        setCreatingFolder(true);
    };

    const finishCreateFolder = (name) => {
        updateLayout((prev) => {
            const withFolder = createFolder(prev, name);
            const made = withFolder.folders.at(-1);

            if (pendingFolderItem && made) {
                return assignItemToFolder(withFolder, pendingFolderItem, made.id);
            }

            return withFolder;
        });
        setCreatingFolder(false);
        setPendingFolderItem(null);
    };

    const itemReorderControls = (
        key,
        name,
        {
            bot,
            topIndex = -1,
            inFolder = false,
            folderId = null,
            folderItems = null,
            folderIndex = -1,
        },
    ) => {
        if (!reorder) {
            return undefined;
        }

        if (inFolder) {
            if (!folderId || !folderItems || folderItems.length < 2 || folderIndex < 0) {
                return undefined;
            }

            return html`<${FolderItemOrderControls}
                name=${name}
                count=${folderItems.length}
                index=${folderIndex}
                onStep=${(delta) => moveFolderItem(folderId, folderItems, key, delta)}
            />`;
        }

        if (!canReorderTop || topIndex < 0) {
            return undefined;
        }

        return html`<${Profiles.BotOrderControls}
            bot=${bot}
            name=${name}
            count=${topKeys.length}
            index=${topIndex}
            onMove=${(target) => moveTopItem(key, target)}
        />`;
    };

    const renderBotEntry = (session, placement = {}) => {
        const key = botKey(session.bot.id);
        const menuId = `assign:${key}`;
        const menuIsOpen = openMenu === menuId;
        const pinned = isItemPinned(layout, key);
        const currentFolderId = folderOfItem(layout, key);
        const reorderControls = itemReorderControls(key, session.bot.name, {
            ...placement,
            bot: session.bot,
        });

        return html`<${SidebarBot}
            key=${session.id}
            session=${session}
            compact=${compact}
            owner=${owner}
            reorderControls=${reorderControls}
            hideActions=${reorder}
            menuOpen=${menuIsOpen}
            pinnedSessionIds=${pinnedSessionIds(layout, session.bot.id)}
            onTogglePinSession=${(chatId) =>
                updateLayout((prev) => togglePinnedSession(prev, session.bot.id, chatId))}
            onArchiveSession=${onArchiveSession}
            extraActions=${
                !reorder &&
                html`<${PinToggleButton}
                        pinned=${pinned}
                        name=${session.bot.name}
                        onToggle=${() => updateLayout((prev) => togglePinnedItem(prev, key))}
                    />
                    <${FolderAssignButton}
                        itemName=${session.bot.name}
                        folders=${layout.folders}
                        currentFolderId=${currentFolderId}
                        open=${menuIsOpen}
                        onToggleOpen=${() => setOpenMenu(menuIsOpen ? null : menuId)}
                        onClose=${() => setOpenMenu((now) => (now === menuId ? null : now))}
                        onAssign=${(folderId) =>
                            updateLayout((prev) => assignItemToFolder(prev, key, folderId))}
                        onStartNewFolder=${() => startNewFolder(key)}
                    />`
            }
        />`;
    };

    const renderGroupEntry = (group, placement = {}) => {
        const key = groupKey(group.id);
        const menuId = `assign:${key}`;
        const menuIsOpen = openMenu === menuId;
        const reorderControls = itemReorderControls(key, group.name, placement);

        return html`<${SidebarGroupRow}
            key=${key}
            group=${group} pane=${paneRowFor(key)}
            botMap=${allBotsById}
            active=${currentGroupId === group.id}
            unread=${isGroupUnread(group, store.state)}
            pinned=${isItemPinned(layout, key)}
            folders=${layout.folders}
            currentFolderId=${folderOfItem(layout, key)}
            menuOpen=${menuIsOpen}
            reorder=${reorderControls}
            hideActions=${reorder}
            onToggleMenu=${() => setOpenMenu(menuIsOpen ? null : menuId)}
            onCloseMenu=${() => setOpenMenu((now) => (now === menuId ? null : now))}
            onOpen=${() => openTool("groups", { groupId: group.id })}
            onTogglePin=${() => updateLayout((prev) => togglePinnedItem(prev, key))}
            onAssignFolder=${(folderId) =>
                updateLayout((prev) => assignItemToFolder(prev, key, folderId))}
            onStartNewFolder=${() => startNewFolder(key)}
        />`;
    };

    const renderKey = (key, options = undefined) => {
        const parsed = parseItemKey(key);

        if (!parsed) {
            return null;
        }

        if (parsed.kind === "bot") {
            const session = botSessionById.get(parsed.id);

            return session ? renderBotEntry(session, options) : null;
        }

        const group = groupById.get(parsed.id);

        return group ? renderGroupEntry(group, options) : null;
    };

    const action =
        canReorder &&
        html`<button class="bot-order-toggle" type="button"
            title=${reorder ? "Done reordering" : "Reorder bots"}
            aria-label="Reorder bots"
            aria-pressed=${reorder}
            onClick=${() => {
                setOpenMenu(null);
                setReordering(!reorder);
            }}
        >${botOrderToggleLabel(reorder)}</button>`;

    const hasWaitingGroup = ownerGroups.some((group) => group.waiting === true);
    const canCreateGroup = bots.length >= 2;
    const addMenuOpen = openMenu === "bots-add";
    const addControl =
        canStart && owner && canCreateGroup
            ? html`<${PopoverMenu}
                  open=${addMenuOpen}
                  onClose=${() => setOpenMenu(null)}
                  label="Create bot or group"
                  trigger=${html`<button
                      type="button"
                      class="new-button"
                      title="New bot or group"
                      aria-label="New bot or group"
                      aria-haspopup="menu"
                      aria-expanded=${addMenuOpen}
                      onClick=${(event) => {
                          event.stopPropagation();
                          setOpenMenu(addMenuOpen ? null : "bots-add");
                      }}
                  >
                      <${Icon} name="plus" size=${15} />
                  </button>`}
              >
                  <button
                      type="button"
                      class="sb-menu-item"
                      role="menuitem"
                      onClick=${() => {
                          setOpenMenu(null);
                          openSheet({ type: "bot" });
                      }}
                  >
                      <${Icon} name="bot" size=${14} />
                      <span>New bot</span>
                  </button>
                  <button
                      type="button"
                      class="sb-menu-item"
                      role="menuitem"
                      onClick=${() => {
                          setOpenMenu(null);
                          openTool("groups", { create: true });
                      }}
                  >
                      <${Icon} name="users" size=${14} />
                      <span>New group</span>
                  </button>
              <//>`
            : undefined;
    const totalVisibleGroups =
        resolved.unfolderedGroups.length +
        resolved.folders.reduce(
            (sum, folder) => sum + folder.items.filter((k) => k.startsWith("group:")).length,
            0,
        );

    return html`<div class=${`bots ${reorder ? "reordering" : ""}`} data-part="bot-list">
        <${SectionHead}
            name="Bots"
            count=${bots.length}
            part="bot-list-title"
            add="New bot"
            onAdd=${!addControl && canStart && (() => openSheet({ type: "bot" }))}
            addControl=${addControl}
            action=${action}
        />
        <div class="bot-items">
            ${
                mainBot &&
                html`<div class="sb-hero-om" data-part="sidebar-hero-om">
                    <${SidebarBot}
                        key=${mainBot.id}
                        session=${mainBot}
                        compact=${compact}
                        owner=${owner}
                        pinnedSessionIds=${pinnedSessionIds(layout, mainBot.bot.id)}
                        onTogglePinSession=${(chatId) =>
                            updateLayout((prev) =>
                                togglePinnedSession(prev, mainBot.bot.id, chatId),
                            )}
                        onArchiveSession=${onArchiveSession}
                    />
                </div>`
            }
            ${
                !reorder &&
                html`<${PinnedStrip}
                        items=${pinnedItems}
                        collapsed=${resolved.pinnedCollapsed}
                        onToggleCollapse=${() => updateLayout(togglePinnedCollapsed)}
                        onOpen=${openPinnedItem}
                        onUnpin=${(key) => updateLayout((prev) => togglePinnedItem(prev, key))}
                    />
                    <${SidebarControls}
                        filter=${resolved.filter}
                        onFilter=${(filter) => updateLayout((prev) => setSidebarFilter(prev, filter))}
                        hasWaitingGroup=${hasWaitingGroup}
                        owner=${owner}
                        creatingFolder=${creatingFolder}
                        onStartFolder=${() => startNewFolder(null)}
                        onCreateFolder=${finishCreateFolder}
                        onCancelFolder=${() => {
                            setCreatingFolder(false);
                            setPendingFolderItem(null);
                        }}
                    />`
            }
            ${topEntries.map((entry, topIndex) => {
                const softSep =
                    !reorder &&
                    layout.topOrder.length === 0 &&
                    topIndex > 0 &&
                    topEntries[topIndex - 1].kind === "bot" &&
                    entry.kind === "group";

                if (entry.kind === "folder") {
                    const { folder } = entry;
                    const menuId = `folder:${folder.id}`;
                    const menuIsOpen = openMenu === menuId;
                    const folderReorder =
                        reorder && canReorderTop
                            ? html`<${Profiles.BotOrderControls}
                                  name=${folder.name}
                                  count=${topKeys.length}
                                  index=${topIndex}
                                  onMove=${(target) => moveTopItem(entry.key, target)}
                              />`
                            : undefined;

                    const signals = folder.collapsed
                        ? folderSignals(folder, {
                              botSessionById,
                              groupById,
                              sessions,
                              state: store.state,
                          })
                        : null;

                    const openFolderSignal = (target) => {
                        if (target.sessionId !== null) {
                            navigate(target.sessionId);
                        } else if (target.groupId !== null) {
                            openTool("groups", { groupId: target.groupId });
                        }
                    };

                    return html`<${SidebarFolderSection}
                        key=${entry.key}
                        folder=${folder}
                        signals=${signals}
                        onOpenSignal=${openFolderSignal}
                        menuOpen=${menuIsOpen}
                        reorder=${folderReorder}
                        onToggleMenu=${() => setOpenMenu(menuIsOpen ? null : menuId)}
                        onCloseMenu=${() => setOpenMenu((now) => (now === menuId ? null : now))}
                        onToggleCollapse=${() =>
                            updateLayout((prev) => toggleFolderCollapsed(prev, folder.id))}
                        onRename=${(name) =>
                            updateLayout((prev) => renameFolder(prev, folder.id, name))}
                        onToggleSeparator=${() =>
                            updateLayout((prev) => toggleFolderSeparator(prev, folder.id))}
                        onDelete=${() => updateLayout((prev) => deleteFolder(prev, folder.id))}
                    >
                        ${folder.items.map((itemKey, folderIndex) =>
                            renderKey(itemKey, {
                                inFolder: true,
                                folderId: folder.id,
                                folderItems: folder.items,
                                folderIndex,
                            }),
                        )}
                    <//>`;
                }

                const node = renderKey(entry.key, { topIndex });

                if (!node) {
                    return null;
                }

                return softSep
                    ? html`<div
                              key=${`sep:${entry.key}`}
                              class="sb-sep sb-sep-soft"
                              aria-hidden="true"
                          ></div>
                          ${node}`
                    : node;
            })}
            ${
                !reorder &&
                owner &&
                resolved.filter === "groups" &&
                totalVisibleGroups === 0 &&
                html`<div class="sb-groups-empty">
                    <span class="muted small">No groups yet.</span>
                    ${
                        canCreateGroup &&
                        html`<button
                            type="button"
                            class="button small"
                            onClick=${() => openTool("groups", { create: true })}
                        >
                            New group
                        </button>`
                    }
                </div>`
            }
            ${resolved.filter !== "groups" && html`<${RetiredBots} sessions=${retired} owner=${owner} />`}
        </div>
    </div>`;
}
