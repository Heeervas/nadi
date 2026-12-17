// Conversation and pane destinations in local navigation. Only numeric ids can ever be session rooms.
import { groupKey } from "./list/sidebar-layout.js";

const GROUP_ID = /^[\w-]{1,64}$/;
const PAGE_PART = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PAGE_TARGET = /^page:([A-Za-z0-9][A-Za-z0-9_.-]{0,63}):([A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/;

export const isSessionTarget = (target) => Number.isSafeInteger(target) && target > 0;

export function groupTarget(id) {
    return typeof id === "string" && GROUP_ID.test(id) ? groupKey(id) : null;
}

export function targetGroupId(target) {
    if (typeof target !== "string") {
        return null;
    }

    const id = target.slice(6);

    return groupTarget(id) === target ? id : null;
}

export const isGroupTarget = (target) => targetGroupId(target) !== null;

export function pageTarget(module, id) {
    return typeof module === "string" &&
        typeof id === "string" &&
        PAGE_PART.test(module) &&
        PAGE_PART.test(id)
        ? `page:${module}:${id}`
        : null;
}

export function parsePageTarget(target) {
    if (typeof target !== "string") {
        return null;
    }

    const match = PAGE_TARGET.exec(target);

    return match ? { module: match[1], id: match[2] } : null;
}

export const isPageTarget = (target) => parsePageTarget(target) !== null;

export function queryPageTarget(search) {
    const params = search instanceof URLSearchParams ? search : new URLSearchParams(search);
    const raw = !params.has("ext") ? params.get("page") : null;

    return raw ? parsePageTarget(`page:${raw}`) : null;
}

export const validTarget = (id) => isSessionTarget(id) || isGroupTarget(id) || isPageTarget(id);
export const routeTarget = (state) => state.pageTarget ?? state.groupTarget ?? state.conversationId;
export const ownsGroups = (me) => me?.role === "owner" && !Array.isArray(me.sessions);
export const canPaneSession = (chat) => !chat.archived && chat.groupRoom === undefined;

export function listedGroup(target, state) {
    const id = targetGroupId(target);

    if (id && ownsGroups(state.me) && state.groupsLoaded) {
        return state.groups.find((group) => group.id === id);
    }

    return undefined;
}

// Unknown destinations survive slow or failed list reads but are not rendered or watched.
export function pendingTarget(id, state) {
    if (isGroupTarget(id)) {
        return ownsGroups(state.me) && !state.groupsLoaded;
    }

    if (isPageTarget(id)) {
        return false;
    }

    return isSessionTarget(id) && !state.sessionsLoaded;
}
