import { useLayoutEffect, useRef } from "preact/hooks";
import { Face, faceOf } from "../../faces/face.js";
import { BOTTOM_SHEETS, html, Icon, useMatches } from "../../shell/ui.js";
import { displaySessionTitle, displayBotOf } from "../list/session-kind.js";
import { atWork, isSessionUnread, linkedAtWork, needOf } from "../list/session-state.js";
import { SidebarGroupFaces } from "../list/sidebar-unified.js";
import { isGroupUnread } from "../list/seen.js";
import { groupKey } from "../list/sidebar-layout.js";
import {
    canPaneSession,
    isGroupTarget,
    isPageTarget,
    ownsGroups,
    parsePageTarget,
    pendingTarget,
    routeTarget,
} from "../target.js";
import { navigate, openSheet, store, storedJSON, storeJSON } from "../stream/store.js";

const KEY = "nadi.tabs.v1";
const MAX_TABS = 4;
const saved = storedJSON(KEY);
// Most recently opened first for LRU eviction; display order preserves opening sequence (no jump on switch).
let ids = Array.isArray(saved) ? saved : [];
let order = [...ids].reverse();
let sessionList;
let groupList;
let previousRoute;
let visible = new Map();
let bots = new Map();
let current = null;

function saveTabs(next) {
    if (ids.length !== next.length || next.some((id, index) => id !== ids[index])) {
        ids = next;
        storeJSON(KEY, ids);
    }

    const keep = new Set(ids);

    order = order.filter((id) => keep.has(id));

    for (const id of [...ids].reverse()) {
        if (!order.includes(id)) {
            order.push(id);
        }
    }
}

// Track routes even when the row isn't mounted, and wait for an authoritative list before pruning.
function updateTabs(state) {
    const { me, sessions, groups } = state;
    const target = routeTarget(state);
    const allowed = ownsGroups(me) && state.groupsLoaded ? groups : null;

    if (
        !me ||
        !state.sessionsLoaded ||
        (sessionList === sessions && groupList === allowed && previousRoute === target)
    ) {
        return;
    }

    sessionList = sessions;
    groupList = allowed;
    previousRoute = target;
    visible = new Map(sessions.filter(canPaneSession).map((chat) => [chat.id, chat]));
    bots = new Map(sessions.filter((chat) => chat.bot).map((chat) => [chat.bot.id, chat]));

    for (const group of allowed ?? []) {
        visible.set(groupKey(group.id), group);
    }

    const active = visible.has(target) ? target : null;
    let next = [...new Set(ids.filter((id) => visible.has(id) || pendingTarget(id, state)))];

    if (active !== null && active !== current) {
        next = [active, ...next.filter((id) => id !== active)];
    }

    current = active;
    saveTabs(next.slice(0, MAX_TABS));
}

store.subscribe(updateTabs);

function closeCurrent() {
    const next = ids.filter((id) => id !== current);

    saveTabs(next);
    navigate(next.find((id) => visible.has(id)) ?? null, { replace: true });
}

function groupStatus(group, state) {
    if (group.waiting) {
        return { mark: "needs", label: "Needs you" };
    }

    // Summaries omit answering. Only the owner's live room list knows which Group is busy.
    if (state.sessions.some((chat) => chat.groupRoom?.groupId === group.id && chat.busy)) {
        return { mark: "working", label: "Working" };
    }

    return isGroupUnread(group, state) ? { mark: "unread", label: "Unread" } : null;
}

export function tabTitle(id, chat, botName) {
    if (isGroupTarget(id)) {
        return chat.name;
    }

    const page = parsePageTarget(id);

    if (page) {
        return chat?.title ?? page.id;
    }

    const title = displaySessionTitle(chat, botName);

    return chat?.workerBot && !botName && title !== chat.workerBot.name
        ? `${chat.workerBot.name} · ${title}`
        : title;
}

export function GroupTabFaces({ group }) {
    return html`<${SidebarGroupFaces}
        className="group-faces"
        members=${group.members}
        getBot=${(id) => bots.get(id)?.bot}
        size=${18}
        limit=${2}
    />`;
}

export function tabStatus(chat, state, id) {
    if (isPageTarget(id)) {
        return null;
    }

    if (isGroupTarget(id)) {
        return groupStatus(chat, state);
    }

    if (!chat) {
        return null;
    }

    if (needOf(chat, state)) {
        return { mark: "needs", label: "Needs you" };
    }

    if (atWork(chat) || linkedAtWork(state.sessions).has(chat.id)) {
        return { mark: "working", label: "Working" };
    }

    if (isSessionUnread(chat, state)) {
        return { mark: "unread", label: "Unread" };
    }

    return null;
}

export function useMobileCarousel() {
    const phone = useMatches(BOTTOM_SHEETS);
    const state = store.state;

    return (
        phone &&
        !state.missing &&
        current !== null &&
        ids.filter((id) => visible.has(id)).length >= 2
    );
}

function slideLabel(name, active, status) {
    if (status) {
        return `${name}, ${status.label}`;
    }

    return active ? `${name}: conversation menu` : name;
}

function SlideFace({ id, botSession, active, editable = false }) {
    const bot = botSession?.bot;
    const face = html`<span class="chat-tab-face" aria-hidden="true">
        <${Face} id=${id} ...${faceOf(bot)} size=${active ? 24 : 20} />
    </span>`;

    if (!editable) {
        return face;
    }

    return html`<button
        type="button"
        class="chat-slide-face"
        aria-label=${`Edit ${bot.name}`}
        title=${`${bot.name}: edit`}
        onClick=${() => openSheet({ type: "bot", id: botSession.id })}
    >
        ${face}
    </button>`;
}

function SlideClose({ name }) {
    const label = `Close tab: ${name}`;

    return html`<button
        class="icon-button chat-slide-close"
        type="button"
        aria-label=${label}
        title=${label}
        onClick=${closeCurrent}
    >
        <${Icon} name="close" size=${14} />
    </button>`;
}

function SlideStatus({ status }) {
    return status
        ? html`<span
              class=${`chat-tab-mark ${status.mark}`}
              role="img"
              aria-label=${status.label}
          ></span>`
        : null;
}

function SlideSub({ active, chat, botName }) {
    if (!active || (!botName && !chat?.samskaraOff)) {
        return null;
    }

    return html`<span class="chat-slide-sub" data-part="topbar-sub">
        ${
            chat?.samskaraOff &&
            html`<span class="title-worktree" title="Automatic Samskara context is off for this chat">
                Samskara off
            </span>`
        }
        ${botName && html`<span class="chat-slide-sub-name">${botName}</span>`}
    </span>`;
}

function slideIdentity(id, chat, active, state) {
    const group = isGroupTarget(id);
    const botSession = group ? null : displayBotOf(chat, bots);
    const botName = botSession?.bot?.name ?? "";
    const name = tabTitle(id, chat, botName);
    const status = active ? null : tabStatus(chat, state, id);
    const ready = !active || group || Boolean(state.view.conversation);

    return { group, botSession, botName, name, status, ready };
}

function CarouselSlide({ id, chat, active, state, onMenu }) {
    const { group, botSession, botName, name, status, ready } = slideIdentity(
        id,
        chat,
        active,
        state,
    );
    const editFace = active && Boolean(botSession) && !chat?.workerBot;

    return html`<div
        class=${`chat-slide ${active ? "current" : ""}`}
        data-id=${id}
        aria-current=${active ? "page" : undefined}
    >
        ${editFace && html`<${SlideFace} id=${id} botSession=${botSession} active=${true} editable />`}
        <button
            type="button"
            class=${`chat-slide-main ${active ? "title-open" : ""}`}
            title=${name}
            disabled=${!ready}
            aria-label=${slideLabel(name, active, status)}
            onClick=${() => (active ? onMenu() : navigate(id))}
        >
            ${group && html`<${GroupTabFaces} group=${chat} />`}
            ${!group && !editFace && html`<${SlideFace} id=${id} botSession=${botSession} active=${active} />`}
            <span class="chat-slide-text">
                <span class="chat-tab-name">${name}</span>
                <${SlideSub} active=${active} chat=${chat} botName=${botName} />
            </span>
            <${SlideStatus} status=${status} />
        </button>
        ${active && html`<${SlideClose} name=${name} />`}
    </div>`;
}

/** Mobile topbar horizontal peek-carousel: browse open chats freely by scrolling, tap any chat to switch. */
export function MobileTopbarCarousel({ onMenu }) {
    const state = store.state;
    const track = useRef(null);
    const ordered = order.filter((id) => visible.has(id));

    useLayoutEffect(() => {
        const el = track.current;
        const slide = el?.querySelector(`[data-id="${current}"]`);

        if (el && slide) {
            el.scrollLeft = slide.offsetLeft;
        }
    }, [current, ordered.length]);

    return html`<div class="chat-carousel-wrap">
        <nav class="chat-carousel" aria-label="Open chats" ref=${track}>
            ${ordered.map(
                (id) => html`<${CarouselSlide}
                    key=${id}
                    id=${id}
                    chat=${visible.get(id)}
                    active=${id === current}
                    state=${state}
                    onMenu=${onMenu}
                />`,
            )}
        </nav>
    </div>`;
}

/** Slim dot/urgency strip under the mobile topbar carousel (only when 2+ chats are open on phone). */
export function ChatTabs() {
    const shown = useMobileCarousel();
    const state = store.state;

    if (!shown) {
        return null;
    }

    const ordered = order.filter((id) => visible.has(id));

    return html`<div class="chat-carousel-dots" role="group" aria-label="Open chat indicators">
        ${ordered.map((id) => {
            const chat = visible.get(id);
            const active = id === current;
            const status = active ? null : tabStatus(chat, state, id);
            const name = tabTitle(id, chat, displayBotOf(chat, bots)?.bot?.name);

            return html`<button
                type="button"
                key=${id}
                class=${`chat-carousel-dot ${active ? "on" : status ? status.mark : ""}`}
                aria-label=${status ? `${name}, ${status.label}` : name}
                aria-current=${active ? "page" : undefined}
                onClick=${() => !active && navigate(id)}
            ></button>`;
        })}
    </div>`;
}
