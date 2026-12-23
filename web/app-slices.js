// Fine-grained store selectors and subscribed slice boundary for `web/app.js`.
import { h } from "preact";
import { prefs } from "./appearance/theme.js";
import { browserAvailable } from "./browser/browser.js";
import { isUnrestrictedOwner } from "./onboarding/state.js";
import { displayBotOf, profileAnchorOf } from "./sessions/list/session-kind.js";
import { paneLayoutRev } from "./sessions/panes/panes.js";
import {
    filesShown,
    getSessionIndex,
    peopleDocked,
    shallowEqual,
    store,
    useStoreSelector,
} from "./sessions/stream/store.js";
import { routeTarget } from "./sessions/target.js";
import { PEEK_WIDE, peeksWanted } from "./shell/peeks.js";

export const CLOSED_SLICE = Object.freeze([]);
export const pick = (state, list) => list.map((key) => state[key]);

export const Slice = ({ select, eq = shallowEqual, render: draw, as: Tag }) => {
    const slice = useStoreSelector(select, eq);

    return Tag ? h(Tag) : draw(slice, store.state);
};

const k = (list) => list.split(" ");
const pickSel = (list) =>
    (
        (ks) => (s) =>
            pick(s, ks)
    )(k(list));
const K = {
    top: k(
        "conversationId missing server me browserOpen browser filesOpen shelfOpen peopleOpen lookPanel chat chatRead presence peeks peekSeen groupSeen pinned groups appearance redrawRev",
    ),
    topView: k(
        "conversation branch artifacts pins decisions schedules goal watch subagents delegations held",
    ),
    side: k(
        "sessions sessionsLoaded sessionsRevision groups groupsLoaded groupsUnavailable groupsRevision conversationId profileDraft groupTarget pageTarget me users server pinned botOrder sidebarLayout moving unread collapsedBots expandedLinked collapsedLinked attention peekSeen groupSeen chatRead tool board appearance extensionsRev archiveChanges redrawRev",
    ),
    body: k(
        "conversationId view rooms history transcriptFrom missing me server models modelRefresh sessions groups groupsLoaded groupsUnavailable groupsRevision groupTarget pageTarget composerInsert composerPrefill templates templatesRev trust pendingShells filesLoaded extensionsRev appearance redrawRev folderFavorites pinned unread attention peekSeen groupSeen chatRead browserOpen filesOpen shelfOpen peopleOpen lookPanel profileDraft archiveChanges sidebarLayout",
    ),
    placed: k("boardAgents page models modelRefresh folderFavorites memoryRev sheet guard"),
    strip: k(
        "sessions sessionsRevision conversationId subagentsOpen me server unread attention peekSeen redrawRev",
    ),
};

export const LAUNCHER_KEYS = k(
    "launcher sessions groups conversationId groupTarget pageTarget server me pinned folderFavorites modelRefresh themeList desktopTheme browserOpen filesOpen filesTab shelfOpen peopleOpen redrawRev",
);
export const PEOPLE_KEYS = k(
    "conversationId chat presence notes chatQuote chatRead peopleAsk users me server sessions redrawRev",
);
export const PANEL_KEYS = {
    browser: k("browser conversationId browserPage server me redrawRev"),
    files: k("conversationId filesTab filesTarget filesAsk filesLoaded server me redrawRev"),
    shelf: k(
        "conversationId profileDraft shelfTab botShelfTab view notes rooms sessions server me extensionsRev redrawRev",
    ),
    look: k("lookPanel sessions me server appearance redrawRev"),
};

export const selectNotices = pickSel("notices updateAvailable me");
export const selectSignIn = pickSel("me auth connection server redrawRev");
export const selectSidebar = (s) => [...pick(s, K.side), s.sheet?.type === "account"];
export const selectHome = (s) => [...selectSidebar(s), s.models, s.folderFavorites, s.onboarding];
export const selectPlaced = (s) => [...selectSidebar(s), ...pick(s, K.placed), s.page && s.view];
export const selectChatTabs = pickSel(
    "sessions groups groupsRevision conversationId groupTarget pageTarget me unread attention peekSeen groupSeen chatRead appearance redrawRev",
);
export const selectPeeks = pickSel(
    "peeks peekSeen pinned sessions conversationId me server appearance redrawRev",
);
export const selectSessionStrips = (s) => [
    ...pick(s, K.strip),
    s.view.subagents,
    s.view.subagentsHeld,
    s.view.delegations,
    s.view.held,
    s.view.conversation?.spend,
];
export const selectSessionBody = (s) => [...pick(s, K.body), s.sheet?.type === "menu"];
export const selectDrawer = (s) =>
    s.drawer ? [true, Boolean(s.sheet), Boolean(s.launcher), ...selectSidebar(s)] : CLOSED_SLICE;
export const selectSettings = pickSel(
    "settings me server users models modelRefresh guard sessions groups folderFavorites themeList desktopTheme appearance extensionsRev memoryRev onboarding updateAvailable sheet auth connection redrawRev",
);
export const selectSheets = (s) => (s.sheet !== null || s.auth !== null ? [true, s] : CLOSED_SLICE);
export const selectOnboarding = pickSel(
    "onboarding me server models modelRefresh sessions view auth redrawRev",
);
export const selectBadge = pickSel("me sessions chatRead conversationId");
export const filesCwd = (s) => s.view.agent?.cwd ?? s.view.conversation?.cwd;
export const selectStarterUpdates = (s) => [
    s.server?.build,
    s.server?.nadiVersion,
    s.me,
    s.onboarding?.loaded,
    s.onboarding?.open,
    s.onboarding?.show,
    Boolean(s.sheet),
    Boolean(s.launcher),
    s.settings ? (s.settings.page ?? true) : false,
];

export const selectTopbar = (state, carousel) => {
    const { view, conversationId, sessions } = state;
    const openSession = getSessionIndex(sessions).sessionsById.get(conversationId);
    const botSession = profileAnchorOf(openSession, sessions);
    const worker = openSession?.workerBot && displayBotOf(openSession, sessions).bot;

    return [
        openSession,
        botSession,
        worker,
        (worker ?? botSession?.bot)?.name?.trim(),
        sessions.filter((s) => s.waiting && !s.archived && s.id !== conversationId).length,
        (view.subagents ?? []).filter((a) => a.busy).length,
        filesCwd(state),
        state.sheet?.type === "menu",
        ...(carousel ? [sessions, state.unread, state.attention] : CLOSED_SLICE),
        ...pick(state, K.top),
        ...pick(view, K.topView),
    ];
};

const bootCaption = ({ connection, notices }) =>
    connection === "closed" || notices.some((n) => n.level === "error")
        ? "waiting for the server"
        : "starting";

const placedKindOf = (s) =>
    s.board
        ? s.board === "running"
            ? "running"
            : "subagents"
        : s.page !== null
          ? `page:${s.page.module}:${s.page.id}`
          : s.tool !== null && s.me?.role === "owner"
            ? "tool"
            : null;

function hasBotShelfTarget(state) {
    if (!isUnrestrictedOwner(state.me) || state.profileDraft === null) {
        return false;
    }

    const anchor = state.sessions.find(({ id, bot }) => id === state.profileDraft.anchor && bot);

    return Boolean(anchor && !anchor.botRetired);
}

function canShowShelf(state, placed, liveChat) {
    if (!state.shelfOpen) {
        return false;
    }

    return liveChat || (!placed && hasBotShelfTarget(state));
}

function visiblePanels(state, placed) {
    const liveChat = state.conversationId !== null && !placed && !state.missing;
    const browsing = liveChat && state.browserOpen && browserAvailable();
    const filing = !placed && filesShown(state);
    const looking = !placed && state.lookPanel !== null && !browsing && !filing;
    const shelving = canShowShelf(state, placed, liveChat);
    const viewer = state.sheet?.type === "viewer";

    return {
        browsing,
        filing,
        looking,
        shelving,
        viewer,
        toolPanel: browsing || filing || looking || shelving || viewer,
    };
}

export const selectAppShell = (state) => {
    if (state.me == null) {
        return state.me === undefined
            ? { meState: "boot", caption: bootCaption(state) }
            : { meState: "signed-out" };
    }

    const placedKind = placedKindOf(state);
    const placed = placedKind !== null;
    const p = visiblePanels(state, placed);
    const people = !placed && !p.toolPanel && peopleDocked(state);
    const peeking = !placed && !p.viewer && peeksWanted(state);

    return {
        meState: "signed-in",
        placedKind,
        conversationId: state.conversationId,
        missing: Boolean(state.missing),
        draftAnchor: !placed && state.profileDraft ? state.profileDraft.anchor : null,
        route: !placed ? routeTarget(state) : null,
        rail: prefs().sidebar === "rail",
        hasSettings: Boolean(state.settings),
        onboardingOpen: isUnrestrictedOwner(state.me) && Boolean(state.onboarding?.open),
        sessionsLoaded: state.sessionsLoaded,
        sessionsCount: state.sessions.length,
        groups: state.groups,
        paneLayoutRev: paneLayoutRev(),
        redrawRev: state.redrawRev,
        ...p,
        browserPage: p.browsing && Boolean(state.browserPage),
        lookKind: state.lookPanel?.kind ?? "",
        lookId: state.lookPanel?.id ?? "",
        people,
        peeking,
        peekColumn: peeking && PEEK_WIDE.matches && !p.toolPanel && !people,
    };
};
