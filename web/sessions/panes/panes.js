import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import { LookButton } from "../../appearance/look-panel.js";
import { BrowserButton } from "../../browser/browser-panel.js";
import { closePage, ExtensionPage, extensionPageInfo } from "../../extensions/extension-ui.js";
import { Face, faceOf } from "../../faces/face.js";
import { FilesButton } from "../../files/files-panel.js";
import { Tabs, tabPanelId } from "../../shell/controls.js";
import { PeeksButton } from "../../shell/peeks.js";
import { APPLE, html, Icon, useMatches } from "../../shell/ui.js";
import { openSubagents } from "../../subagents/subagents.js";
import { Composer } from "../composer/composer.js";
import { LinkedSessions } from "../list/linked-sessions.js";
import { toSessions } from "../list/session-state.js";
import { lazyView } from "../../shell/lazy.js";
import {
    canPaneSession,
    isGroupTarget,
    isPageTarget,
    isSessionTarget,
    listedGroup,
    pageTarget,
    parsePageTarget,
    pendingTarget,
    routeTarget,
} from "../target.js";
import { ConversationView } from "../stream/conversation-view.js";
import {
    navigate,
    notify,
    openSheet,
    refreshGroups,
    storedJSON,
    storeJSON,
    store,
    uiOf,
    unwatchRoom,
    watchRoom,
} from "../stream/store.js";
import { GroupTabFaces, tabStatus, tabTitle } from "../tabs/tabs.js";
import { PeopleButton } from "../transcript/chat.js";
import { Transcript } from "../transcript/transcript.js";
import {
    activateTab,
    addTabToLeaf,
    closeTab,
    collectLeaves,
    findLeafBySession,
    KEY_V1,
    KEY_V2,
    makeLeaf,
    MAX_RATIO,
    MIN_RATIO,
    parseLayout,
    reconcileTree,
    resizeSplit,
    serializeLayout,
    splitLeaf,
    swapOrReplaceLeaf,
    toV1Ids,
} from "./split-tree.js";

const GroupThread = lazyView(
    () => import("../../bots/settings/groups.js"),
    (mod) => mod.GroupThread,
);
const DRAG_TYPE = "application/x-nadi-session";
const DRAG_LEAF_TYPE = "application/x-nadi-pane-leaf";

export const DESKTOP_PANES = matchMedia("(min-width: 700px)");

const savedV2 = storedJSON(KEY_V2);
const savedV1 = storedJSON(KEY_V1);
let tree = parseLayout(savedV2, null);
let pendingV1 = !tree && Array.isArray(savedV1) ? savedV1 : null;
let savedJson = JSON.stringify(savedV2);
let savedV1Json = JSON.stringify(savedV1);
let lastActive = null;
let dragMeta = null;

function saveTree(next) {
    const serialized = serializeLayout(next);
    const v1 = toV1Ids(next);
    const json = JSON.stringify(serialized);
    const v1Json = JSON.stringify(v1);

    if (json === savedJson && v1Json === savedV1Json && next === tree) {
        return false;
    }

    tree = next;
    savedJson = json;
    savedV1Json = v1Json;
    storeJSON(KEY_V2, serialized);
    storeJSON(KEY_V1, v1);

    return true;
}

export { canPaneSession };

function pageInfo(id) {
    const parsed = parsePageTarget(id);

    return parsed ? extensionPageInfo(parsed.module, parsed.id) : null;
}

function summary(id, sessions) {
    if (isGroupTarget(id)) {
        return listedGroup(id, store.state);
    }

    if (isPageTarget(id)) {
        return pageInfo(id);
    }

    return isSessionTarget(id) ? sessions.find((session) => session.id === id) : undefined;
}

function available(id, state) {
    if (isGroupTarget(id)) {
        return Boolean(listedGroup(id, state));
    }

    if (isPageTarget(id)) {
        return (
            Boolean(state.me) &&
            (Boolean(pageInfo(id)?.live) || findLeafBySession(tree, id) !== null)
        );
    }

    return (
        isSessionTarget(id) &&
        !state.rooms[id]?.missing &&
        state.sessions.some((chat) => chat.id === id && canPaneSession(chat))
    );
}

function dropTarget(event) {
    const value = event.dataTransfer.getData(DRAG_TYPE);

    if (isGroupTarget(value) || isPageTarget(value)) {
        return value;
    }

    const id = Number(value);

    return isSessionTarget(id) ? id : null;
}

// Keep unconfirmed tabs on disk, never in the rendered tree or the room watch list.
function visibleTree(state) {
    return reconcileTree(tree, { isAvailable: (id) => available(id, state) });
}

function admittedRoute(root, state) {
    const id = routeTarget(state);

    if (!available(id, state)) {
        return null;
    }

    // On cold entry don't replace an unconfirmed Group with a deep link.
    if (
        !findLeafBySession(root, id) &&
        collectLeaves(root).some((leaf) => pendingTarget(leaf.active, state))
    ) {
        return null;
    }

    return id;
}

// A normal navigation uses the active slot. Activating an existing pane keeps the tree unchanged.
function reconcileLayout(state) {
    if (!state.me || !state.sessionsLoaded) {
        return false;
    }

    let current = tree;
    let migrated = false;

    if (pendingV1 !== null) {
        const filtered = pendingV1.filter((id) => available(id, state));

        pendingV1 = null;
        current = parseLayout(null, filtered);
        migrated = true;
    }

    if (!current) {
        return migrated ? saveTree(null) : false;
    }

    const active = admittedRoute(current, state);
    const next = reconcileTree(current, {
        isAvailable: (id) => available(id, state) || pendingTarget(id, state),
        activeSessionId: active,
        lastActiveSessionId: lastActive,
    });

    if (active !== null) {
        lastActive = active;
    }

    return saveTree(next);
}

store.subscribe((state) => {
    reconcileLayout(state);
    const id = state.groupTarget;

    if (
        !id ||
        !state.me ||
        !state.sessionsLoaded ||
        pendingTarget(id, state) ||
        available(id, state)
    ) {
        return;
    }

    // Deletion or loss of access. Never let a late response redirect a newer route.
    queueMicrotask(() => {
        const current = store.state;

        if (id === current.groupTarget && !pendingTarget(id, current) && !available(id, current)) {
            const next = DESKTOP_PANES.matches
                ? collectLeaves(visibleTree(current))[0]?.active
                : null;

            navigate(next ?? null, { replace: true });
        }
    });
});

export function canOpenBeside(id, state = store.state) {
    return DESKTOP_PANES.matches && available(id, state) && available(routeTarget(state), state);
}

export function openPageBeside(module, id) {
    const target = pageTarget(module, id);

    if (target) {
        openBeside(target);
    }
}

export function openBeside(id) {
    const state = store.state;

    if (!DESKTOP_PANES.matches || !available(id, state)) {
        return;
    }

    if (state.page !== null) {
        closePage();
    }

    const current = store.state;
    const active = routeTarget(current);

    if (!available(active, current)) {
        navigate(id);

        return;
    }

    reconcileLayout(current);
    const base = tree ?? makeLeaf(active);
    const existing = findLeafBySession(base, id);

    if (existing) {
        saveTree(activateTab(base, existing.id, id));
        navigate(id);

        return;
    }

    const leaves = collectLeaves(base);
    const target = leaves.at(-1);
    const edge = leaves.length === 2 ? "bottom" : "right";
    const result = splitLeaf(base, target.id, edge, id);

    if (result.limitReached) {
        notify("info", "You can open up to 4 panes.");

        return;
    }

    lastActive = active;
    saveTree(result.root);
    store.set({ drawer: false });
}

function closePaneTab(leafId, sessionId) {
    const { root: next, nextActiveSessionId } = closeTab(tree, leafId, sessionId);

    saveTree(next);

    if (sessionId === routeTarget(store.state)) {
        navigate(nextActiveSessionId ?? null, { replace: true });
    } else {
        store.set({});
    }
}

function activatePaneTab(leafId, sessionId) {
    if (!tree || !available(sessionId, store.state)) {
        return;
    }

    const next = activateTab(tree, leafId, sessionId);

    saveTree(next);
    navigate(sessionId);
}

function dropOnPane(targetLeafId, zone, sessionId) {
    const state = store.state;

    if (!DESKTOP_PANES.matches || !available(sessionId, state)) {
        return;
    }

    const active = routeTarget(state);
    const base = tree ?? (available(active, state) ? makeLeaf(active) : null);

    if (!base) {
        navigate(sessionId);

        return;
    }

    if (zone === "tab") {
        saveTree(addTabToLeaf(base, targetLeafId, sessionId));
        navigate(sessionId);

        return;
    }

    if (zone === "center") {
        const isSwap = findLeafBySession(base, sessionId) !== null;
        const focusedTarget = findLeafBySession(base, active)?.id === targetLeafId;
        const next = swapOrReplaceLeaf(base, targetLeafId, sessionId);

        saveTree(next);

        if (!isSwap && focusedTarget) {
            navigate(sessionId);
        } else {
            store.set({ drawer: false });
        }

        return;
    }

    const result = splitLeaf(base, targetLeafId, zone, sessionId);

    if (result.limitReached) {
        notify("info", "You can open up to 4 panes.");

        return;
    }

    if (result.changed) {
        saveTree(result.root);
        store.set({ drawer: false });
    }
}

function commitSplitRatio(splitId, ratio) {
    if (!tree) {
        return;
    }

    if (saveTree(resizeSplit(tree, splitId, ratio))) {
        store.set({});
    }
}

export function switchActivePaneTab(index) {
    const state = store.state;

    if (!DESKTOP_PANES.matches || !tree) {
        return false;
    }

    const leaf = findLeafBySession(visibleTree(state), routeTarget(state));

    if (!leaf || leaf.tabs.length < 2) {
        return false;
    }

    const targetId = leaf.tabs[index];

    if (targetId === undefined) {
        return false;
    }

    activatePaneTab(leaf.id, targetId);

    return true;
}

export function paneRow(session, editMode) {
    return !canPaneSession(session) || editMode ? {} : paneRowFor(session.id);
}

export function paneRowFor(id) {
    return {
        action: {
            id: "open-beside",
            icon: "sidebar",
            label: "Open to the side",
            className: "session-open-beside",
            run: () => openBeside(id),
        },
        drag: {
            draggable: true,
            onDragStart: (event) => dragSession(event, id),
            onDragEnd: endSessionDrag,
        },
    };
}

export function openPanesLauncher(event) {
    const mod = APPLE ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

    if (!mod || event.altKey || !event.shiftKey || event.key.toLowerCase() !== "o") {
        return;
    }

    if (event.isComposing || event.defaultPrevented || !DESKTOP_PANES.matches || !store.state.me) {
        return;
    }

    event.preventDefault();
    store.set({ launcher: "beside", drawer: false });
}

function attachDragGhost(event, id) {
    if (typeof event.dataTransfer.setDragImage !== "function") {
        return;
    }

    const chat = summary(id, store.state.sessions);
    const ghost = document.createElement("div");

    ghost.className = "pane-drag-ghost";
    ghost.textContent = tabTitle(id, chat);
    document.body.append(ghost);
    event.dataTransfer.setDragImage(ghost, 20, 16);
    requestAnimationFrame(() => ghost.remove());
}

function dragSession(event, id, leafId = null) {
    if (!DESKTOP_PANES.matches || event.ctrlKey || event.metaKey || event.shiftKey) {
        event.preventDefault();

        return;
    }

    dragMeta = { id, leafId };
    event.dataTransfer.effectAllowed = leafId ? "move" : "copy";
    event.dataTransfer.setData(DRAG_TYPE, String(id));

    if (leafId) {
        event.dataTransfer.setData(DRAG_LEAF_TYPE, leafId);
    }

    attachDragGhost(event, id);
    document.documentElement.classList.add("dragging-session-pane");
}

function endSessionDrag() {
    dragMeta = null;
    document.documentElement.classList.remove("dragging-session-pane");
    document.querySelectorAll("[data-pane-drop]").forEach((el) => {
        el.removeAttribute("data-pane-drop");
    });
}

function detectDropZone(event, element) {
    if (event.clientX === 0 && event.clientY === 0) {
        return "right";
    }

    const rect = element.getBoundingClientRect();

    if (rect.width <= 0 || rect.height <= 0) {
        return "right";
    }

    const rx = (event.clientX - rect.left) / rect.width;
    const ry = (event.clientY - rect.top) / rect.height;

    if (rx >= 0.25 && rx <= 0.75 && ry >= 0.25 && ry <= 0.75) {
        return "center";
    }

    const distances = [
        ["left", rx],
        ["right", 1 - rx],
        ["top", ry],
        ["bottom", 1 - ry],
    ];

    distances.sort((a, b) => a[1] - b[1]);

    return distances[0][0];
}

function ClosePane({ leafId, id, title }) {
    const label = `Close pane: ${title}`;

    return html`<button
        type="button"
        class="icon-button pane-close"
        aria-label=${label}
        title=${label}
        onClick=${() => closePaneTab(leafId, id)}
    >
        <${Icon} name="close" size=${14} />
    </button>`;
}

// The shell and its contents share one projection of the authorized, visible panes.
export function usePaneLayout(state) {
    const desktop = useMatches(DESKTOP_PANES);
    const active = routeTarget(state);
    const eligible = desktop && !state.missing && available(active, state);
    const visible = eligible ? visibleTree(state) : null;
    const leaves = collectLeaves(visible);
    const multiple = leaves.length > 1 || leaves[0]?.tabs.length > 1;
    const rootNode = multiple && leaves.some(({ tabs }) => tabs.includes(active)) ? visible : null;

    return { active, eligible, rootNode, leaves };
}

function paneBotSession(session, sessions) {
    if (session?.bot !== undefined) {
        return session;
    }

    return session?.profileId === undefined
        ? undefined
        : sessions.find(({ bot }) => bot?.id === session.profileId);
}

function PaneActiveActions({ botSession }) {
    const { view, sessions, conversationId } = store.state;
    const openSession = sessions.find((session) => session.id === conversationId);
    const artifacts = view.artifacts?.length ?? 0;
    const busySubagents = (view.subagents ?? []).filter((agent) => agent.busy).length;

    return html`<span class="pane-active-actions">
        ${
            busySubagents > 0 &&
            html`<button
                type="button"
                class="icon-button"
                aria-label=${`Subagents: ${busySubagents} working`}
                title="Subagents working"
                onClick=${openSubagents}
            >
                <span class="pulse"></span>
                <span class="count">${busySubagents}</span>
            </button>`
        }
        ${
            openSession?.background > 0 &&
            html`<button
                type="button"
                class="icon-button"
                aria-label=${`Background: ${openSession.background} running`}
                title="Background commands running"
                onClick=${() => openSheet({ type: "background" })}
            >
                <${Icon} name="terminal" size=${15} />
                <span class="count">${openSession.background}</span>
            </button>`
        }
        <${PeeksButton} />
        <${LookButton} botSession=${botSession} />
        <${FilesButton} />
        <${BrowserButton} />
        <button
            type="button"
            class=${`icon-button badge-host ${artifacts > 0 ? "" : "quiet"}`}
            aria-label="Artifacts"
            title="Artifacts"
            onClick=${() => openSheet({ type: "artifacts", roomId: view.conversation?.id, artifacts: view.artifacts })}
        >
            <${Icon} name="artifact" size=${16} />
            ${artifacts > 0 && html`<span class="badge">${artifacts}</span>`}
        </button>
        <${PeopleButton} />
    </span>`;
}

function PaneMenuButton({ id, active }) {
    const open = active && store.state.sheet?.type === "menu";

    return html`<button
        type="button"
        class="icon-button pane-menu"
        aria-label="Menu"
        title="Menu"
        aria-haspopup="dialog"
        aria-expanded=${open}
        onClick=${() => {
            if (!active) {
                navigate(id, { sheet: { type: "menu" } });

                return;
            }

            openSheet({ type: "menu" });
        }}
    >
        <${Icon} name="more" size=${16} />
    </button>`;
}

function PaneTabItem({ leafId, tabId, selected, paneActive, multiTab, sessions }) {
    const chat = summary(tabId, sessions);
    const botSession = paneBotSession(chat, sessions);
    const title = tabTitle(tabId, chat);
    const isCurrent = paneActive && selected;
    const status = isCurrent ? null : tabStatus(chat, store.state, tabId);
    const closeLabel = `Close tab: ${title}`;

    return html`<div
        class=${`pane-tab-item ${selected ? "selected" : ""}`}
        data-tab-id=${tabId}
        onAuxClick=${(event) => {
            if (event.button === 1) {
                event.preventDefault();
                closePaneTab(leafId, tabId);
            }
        }}
    >
        <button
            class=${`pane-head-tab ${selected ? "session-pane-title" : ""}`}
            type="button"
            title=${title}
            draggable=${true}
            aria-current=${isCurrent ? "page" : undefined}
            onDragStart=${(event) => dragSession(event, tabId, leafId)}
            onDragEnd=${endSessionDrag}
            onClick=${() => activatePaneTab(leafId, tabId)}
        >
            <span class="pane-head-face" aria-hidden="true">
                ${
                    isGroupTarget(tabId)
                        ? html`<${GroupTabFaces} group=${chat} />`
                        : isPageTarget(tabId)
                          ? html`<${Icon} path=${chat.iconPath} size=${15} />`
                          : html`<${Face} id=${tabId} ...${faceOf(botSession?.bot)} size=${18} />`
                }
            </span>
            <span class="pane-head-name">${title}</span>
            ${
                status &&
                html`<span
                    class=${`chat-tab-mark ${status.mark}`}
                    role="img"
                    aria-label=${status.label}
                ></span>`
            }
        </button>
        ${
            multiTab &&
            html`<button
                type="button"
                class="icon-button pane-tab-close"
                aria-label=${closeLabel}
                title=${closeLabel}
                onClick=${(event) => {
                    event.stopPropagation();
                    closePaneTab(leafId, tabId);
                }}
            >
                <${Icon} name="close" size=${12} />
            </button>`
        }
    </div>`;
}

function PaneStrip({ leaf, active, sessions }) {
    const multiTab = leaf.tabs.length > 1;

    return html`<div class="pane-tabs-strip">
        ${leaf.tabs.map(
            (tabId) => html`<${PaneTabItem}
                key=${tabId}
                leafId=${leaf.id}
                tabId=${tabId}
                selected=${tabId === leaf.active}
                paneActive=${active}
                multiTab=${multiTab}
                sessions=${sessions}
            />`,
        )}
    </div>`;
}

function PaneHeader({ leaf, active, sessions, onTabDragOver, onTabDrop }) {
    const activeChat = summary(leaf.active, sessions);
    const botSession = paneBotSession(activeChat, sessions);
    const title = tabTitle(leaf.active, activeChat);
    const multiTab = leaf.tabs.length > 1;
    const isSession = isSessionTarget(leaf.active);

    return html`<header
        class=${`session-pane-head ${multiTab ? "multi-tab" : ""}`}
        onDragOver=${onTabDragOver}
        onDrop=${onTabDrop}
    >
        <${PaneStrip} leaf=${leaf} active=${active} sessions=${sessions} />
        <div class="pane-head-actions">
            ${isSession && active && html`<${PaneActiveActions} botSession=${botSession} />`}
            ${isSession && html`<${PaneMenuButton} id=${leaf.active} active=${active} />`}
            <${ClosePane} leafId=${leaf.id} id=${leaf.active} title=${title} />
        </div>
    </header>`;
}

function canDropHere(event, leaf) {
    if (!event.dataTransfer.types.includes(DRAG_TYPE)) {
        return false;
    }

    return !(dragMeta?.leafId === leaf.id && leaf.tabs.length === 1);
}

function shouldActivatePane(event, active) {
    const control = event
        .composedPath()
        .some((node) =>
            node.matches?.(".composer-wrap, button, a, input, textarea, select, [contenteditable]"),
        );

    return !active && !control && Boolean(window.getSelection()?.isCollapsed);
}

function usePaneDrop(leaf, sectionRef) {
    const [dropZone, setDropZone] = useState(null);

    const onDragOver = (event) => {
        if (!canDropHere(event, leaf)) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = dragMeta?.leafId ? "move" : "copy";
        setDropZone(detectDropZone(event, sectionRef.current));
    };

    const onTabDragOver = (event) => {
        if (!event.dataTransfer.types.includes(DRAG_TYPE)) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = dragMeta?.leafId ? "move" : "copy";
        setDropZone("tab");
    };

    const onDragLeave = (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
            setDropZone(null);
        }
    };

    const onDrop = (event, forcedZone = null) => {
        if (!event.dataTransfer.types.includes(DRAG_TYPE)) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        const draggedId = dropTarget(event);
        const zone = forcedZone ?? detectDropZone(event, sectionRef.current);

        setDropZone(null);
        endSessionDrag();
        dropOnPane(leaf.id, zone, draggedId);
    };

    return { dropZone, onDragOver, onTabDragOver, onDragLeave, onDrop };
}

function dropZoneLabel(zone, isPaneDrag) {
    if (zone === "tab") {
        return "Add tab";
    }

    if (zone === "center") {
        return isPaneDrag ? "Swap panes" : "Add tab";
    }

    return "Split here";
}

function groupBody(target, pane = null) {
    const group = listedGroup(target, store.state);

    if (!group && store.state.groupsUnavailable) {
        return html`<div class="group-empty">
            <span class="error" role="alert">Could not load Groups.</span>
            <button type="button" class="button" onClick=${() => refreshGroups({ quiet: false })}>Retry</button>
            <button type="button" class="button" onClick=${() => navigate(null)}>Sessions</button>
        </div>`;
    }

    if (!group) {
        return html`<div class="group-empty" role="status">Loading…</div>`;
    }

    return html`<${GroupThread} key=${target} id=${group.id} pane=${pane} />`;
}

function pageBody(target, onClose, { inPane = false, asRoute = false } = {}) {
    const parsed = parsePageTarget(target);

    return parsed
        ? html`<${ExtensionPage} key=${target} target=${parsed} inPane=${inPane} asRoute=${asRoute} onClose=${onClose} />`
        : null;
}

function paneContent(props, scratch) {
    const { leaf, active, sessions, closeActivePage } = props;
    const id = leaf.active;

    if (isGroupTarget(id)) {
        return groupBody(id, {
            ...props,
            strip: html`<${PaneStrip} ...${props} />`,
            picker: active && props.picker,
            close: html`<${ClosePane} leafId=${leaf.id} id=${id} title=${summary(id, sessions).name} />`,
        });
    }

    if (isPageTarget(id)) {
        return html`<${PaneHeader} ...${props} />${pageBody(id, closeActivePage, { inPane: true })}`;
    }

    const room = uiOf(id);

    return html`<${PaneHeader} ...${props} />
        <${ConversationView} key=${id} id=${id}>
            <${LinkedSessions} />
            <${Transcript} />
            ${active && scratch}
            ${room.view.conversation && !room.missing && html`<${Composer} />`}
        <//>`;
}

function Pane({ leaf, active, sessions, scratch, picker }) {
    const id = leaf.active;
    const sectionRef = useRef(null);
    const closeActivePage = useCallback(() => closePaneTab(leaf.id, id), [leaf.id, id]);
    const { dropZone, onDragOver, onTabDragOver, onDragLeave, onDrop } = usePaneDrop(
        leaf,
        sectionRef,
    );

    const title = tabTitle(id, summary(id, sessions));

    return html`<section
        ref=${sectionRef}
        class="session-pane"
        aria-label=${title}
        data-leaf-id=${leaf.id}
        data-id=${id}
        data-active=${active ? "true" : undefined}
        data-room=${active ? undefined : id}
        data-pane-drop=${dropZone ?? undefined}
        onClick=${(event) => shouldActivatePane(event, active) && navigate(id)}
        onDragOver=${onDragOver}
        onDragLeave=${onDragLeave}
        onDrop=${(event) => onDrop(event)}
    >
        ${paneContent(
            {
                leaf,
                active,
                sessions,
                picker,
                closeActivePage,
                onTabDragOver,
                onTabDrop: (event) => onDrop(event, "tab"),
            },
            scratch,
        )}
        ${
            dropZone &&
            html`<div class="pane-drop-zone" data-zone=${dropZone} aria-hidden="true">
                <span class="pane-drop-pill">${dropZoneLabel(dropZone, Boolean(dragMeta?.leafId))}</span>
            </div>`
        }
    </section>`;
}

function startGutterDrag(event, node, containerRef) {
    const isRow = node.axis === "row";

    if (event.button !== 0 || !containerRef.current) {
        return;
    }

    event.preventDefault();
    const container = containerRef.current;
    const box = container.getBoundingClientRect();
    const span = isRow ? box.width : box.height;

    if (span <= 0) {
        return;
    }

    const rootEl = document.documentElement;
    const { pointerId } = event;
    let ratio = node.ratio;

    rootEl.classList.add("resizing");

    const move = (ev) => {
        if (ev.pointerId !== pointerId) {
            return;
        }

        if (ev.buttons === 0) {
            stop();

            return;
        }

        const pos = isRow ? ev.clientX - box.left : ev.clientY - box.top;

        ratio = Math.min(MAX_RATIO, Math.max(MIN_RATIO, pos / span));
        container.style.setProperty("--split-a", `${ratio}fr`);
        container.style.setProperty("--split-b", `${1 - ratio}fr`);
    };

    const stop = () => {
        rootEl.classList.remove("resizing");
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", stop);
        removeEventListener("pointercancel", stop);
        removeEventListener("blur", stop);
        commitSplitRatio(node.id, ratio);
    };

    addEventListener("pointermove", move);
    addEventListener("pointerup", stop);
    addEventListener("pointercancel", stop);
    addEventListener("blur", stop);
}

function gutterKeyRatio(node, event) {
    const isRow = node.axis === "row";
    const step = event.shiftKey ? 0.1 : 0.05;
    const map = {
        [isRow ? "ArrowRight" : "ArrowDown"]: node.ratio + step,
        [isRow ? "ArrowLeft" : "ArrowUp"]: node.ratio - step,
        Home: MIN_RATIO,
        End: MAX_RATIO,
        Enter: 0.5,
    };

    return map[event.key];
}

function SplitGutter({ node, containerRef }) {
    const isRow = node.axis === "row";

    const onKeyDown = (event) => {
        const next = gutterKeyRatio(node, event);

        if (next !== undefined) {
            event.preventDefault();
            commitSplitRatio(node.id, next);
        }
    };

    return html`<div
        class="pane-gutter"
        data-axis=${node.axis}
        role="separator"
        tabindex="0"
        aria-label=${isRow ? "Resize panes horizontally" : "Resize panes vertically"}
        aria-orientation=${isRow ? "vertical" : "horizontal"}
        aria-valuemin=${Math.round(MIN_RATIO * 100)}
        aria-valuemax=${Math.round(MAX_RATIO * 100)}
        aria-valuenow=${Math.round(node.ratio * 100)}
        onPointerDown=${(event) => startGutterDrag(event, node, containerRef)}
        onDblClick=${() => commitSplitRatio(node.id, 0.5)}
        onKeyDown=${onKeyDown}
    ></div>`;
}

function SplitBranch({ node, ...shared }) {
    const ref = useRef(null);

    if (node.kind === "leaf") {
        return html`<${Pane}
            key=${node.id}
            leaf=${node}
            ...${shared}
            active=${node.active === shared.active}
        />`;
    }

    return html`<div
        ref=${ref}
        class="pane-split"
        data-axis=${node.axis}
        data-split-id=${node.id}
        style=${`--split-a:${node.ratio}fr;--split-b:${1 - node.ratio}fr`}
    >
        <div class="pane-branch pane-branch-a">
            <${SplitBranch} node=${node.a} ...${shared} />
        </div>
        <${SplitGutter} node=${node} containerRef=${ref} />
        <div class="pane-branch pane-branch-b">
            <${SplitBranch} node=${node.b} ...${shared} />
        </div>
    </div>`;
}

const mosaicDropFallback = {
    dragover(event) {
        if (event.dataTransfer.types.includes(DRAG_TYPE)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
        }
    },
    drop(event) {
        if (event.dataTransfer.types.includes(DRAG_TYPE)) {
            event.preventDefault();
            endSessionDrag();
            openBeside(dropTarget(event));
        }
    },
};

function dropOnSinglePane(zone, sessionId) {
    const state = store.state;
    const active = routeTarget(state);

    if (!DESKTOP_PANES.matches || !available(sessionId, state)) {
        return;
    }

    if (!available(active, state) || sessionId === active) {
        navigate(sessionId);

        return;
    }

    reconcileLayout(state);
    const base = tree ?? makeLeaf(active);
    const target = collectLeaves(base)[0];

    dropOnPane(target.id, zone === "center" ? "tab" : zone, sessionId);
}

// The first drop opens the split tree with full edge detection. Until then keep the ordinary chat
// mounted across resizes, including a Scratch sheet already open inside it.
function SinglePaneDrop() {
    const zoneRef = useRef(null);

    useLayoutEffect(() => {
        const pane = zoneRef.current.parentElement;
        const controller = new AbortController();

        const dragover = (event) => {
            if (!event.dataTransfer.types.includes(DRAG_TYPE)) {
                return;
            }

            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            const detected = detectDropZone(event, pane);

            const zone = detected === "center" ? "tab" : detected;

            pane.setAttribute("data-pane-drop", detected);
            zoneRef.current?.setAttribute("data-zone", zone);

            const pill = zoneRef.current?.querySelector(".pane-drop-pill");

            if (pill) {
                pill.textContent = dropZoneLabel(zone, false);
            }
        };

        const dragleave = (event) => {
            if (!pane.contains(event.relatedTarget)) {
                pane.removeAttribute("data-pane-drop");
                zoneRef.current?.removeAttribute("data-zone");
            }
        };

        const drop = (event) => {
            if (!event.dataTransfer.types.includes(DRAG_TYPE)) {
                return;
            }

            event.preventDefault();
            const detected = detectDropZone(event, pane);

            pane.removeAttribute("data-pane-drop");
            zoneRef.current?.removeAttribute("data-zone");
            dropOnSinglePane(detected, dropTarget(event));
        };

        pane.addEventListener("dragover", dragover, { signal: controller.signal });
        pane.addEventListener("dragleave", dragleave, { signal: controller.signal });
        pane.addEventListener("drop", drop, { signal: controller.signal });

        return () => {
            controller.abort();
            pane.removeAttribute("data-pane-drop");
        };
    }, []);

    return html`<div class="pane-drop-zone" ref=${zoneRef} aria-hidden="true">
        <span class="pane-drop-pill">Split here</span>
    </div>`;
}

function useVisibleRoomWatches(leaves) {
    const watched = useRef(new Set());
    const key = leaves.map((leaf) => leaf.active).join(",");

    useLayoutEffect(() => {
        const next = new Set(leaves.map((leaf) => leaf.active).filter(isSessionTarget));

        for (const id of next) {
            if (!watched.current.has(id)) {
                watchRoom(id);
            }
        }

        for (const id of watched.current) {
            if (!next.has(id)) {
                unwatchRoom(id);
            }
        }

        watched.current = next;
    }, [key]);

    useLayoutEffect(
        () => () => {
            for (const id of watched.current) {
                unwatchRoom(id);
            }

            watched.current.clear();
        },
        [],
    );
}

function PaneTabs({ leaves, active, sessions }) {
    const tabs = leaves.flatMap((leaf) =>
        leaf.tabs.map((tabId) => {
            const chat = summary(tabId, sessions);

            return { id: tabId, leafId: leaf.id, chat, label: tabTitle(tabId, chat) };
        }),
    );
    const current = tabs.find((tab) => tab.id === active) ?? tabs[0];

    return html`<div class="session-pane-tabs">
        <${Tabs}
            label="Panes"
            prefix="session-panes"
            tabs=${tabs}
            current=${active}
            onPick=${(id) => {
                const hit = tabs.find((tab) => tab.id === id);

                if (hit) {
                    activatePaneTab(hit.leafId, id);
                }
            }}
        />
        ${
            !isGroupTarget(active) &&
            html`<div class="pane-head-actions">
                ${
                    isSessionTarget(active) &&
                    html`<${PaneActiveActions} botSession=${paneBotSession(current?.chat, sessions)} />
                        <${PaneMenuButton} id=${active} active=${true} />`
                }
                <${ClosePane} leafId=${current.leafId} id=${active} title=${current.label} />
            </div>`
        }
    </div>`;
}

function Mosaic({ rootNode, active, leaves, sessions, scratch }) {
    const multiple = leaves.length > 1;
    const picker =
        multiple && html`<${PaneTabs} leaves=${leaves} active=${active} sessions=${sessions} />`;

    useVisibleRoomWatches(leaves);

    return html`<div class="conversation-panes" data-count=${leaves.length}>
        ${!isGroupTarget(active) && picker}
        <div
            class="pane-mosaic"
            id=${multiple ? tabPanelId("session-panes") : undefined}
            role=${multiple ? "tabpanel" : undefined}
            aria-labelledby=${multiple ? `session-panes-tab-${active}` : undefined}
            onDragOver=${mosaicDropFallback.dragover}
            onDrop=${mosaicDropFallback.drop}
        >
            <${SplitBranch}
                node=${rootNode}
                active=${active}
                sessions=${sessions}
                scratch=${scratch}
                picker=${picker}
            />
        </div>
    </div>`;
}

export function Panes({ layout, children, scratch }) {
    const state = store.state;
    const { active, eligible, rootNode } = layout;

    if (!rootNode) {
        const content = state.groupTarget
            ? groupBody(active)
            : state.pageTarget
              ? pageBody(active, toSessions, { asRoute: true })
              : children;

        return html`${content}${eligible && html`<${SinglePaneDrop} />`}`;
    }

    return html`<${Mosaic} ...${layout} sessions=${state.sessions} scratch=${scratch} />`;
}
