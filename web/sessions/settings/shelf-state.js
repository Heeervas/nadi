// The right-hand tools share one slot. Persist the existing panel preferences together,
// so a reload cannot resurrect a panel displaced by the Shelf.
export function panelChange(panel) {
    const peopleOpen = panel === "people";
    const filesOpen = panel === "files";
    const browserOpen = panel === "browser";

    sessionStorage.setItem("nadi.people", peopleOpen ? "1" : "0");
    sessionStorage.setItem("nadi.files", filesOpen ? "1" : "0");
    sessionStorage.setItem("nadi.browser", browserOpen ? "1" : "0");

    const root = document.documentElement;

    if (root.dataset.focus?.endsWith("-panel")) {
        root.dataset.focus = "pane";
    }

    return {
        peopleOpen,
        filesOpen,
        browserOpen,
        shelfOpen: panel === "shelf",
        lookPanel: null,
        drawer: false,
        sheet: null,
    };
}

// Only a deliberate pick persists. Commands and the viewer can request a tab for one opening.
export function shelfChange(tab) {
    return { ...panelChange("shelf"), shelfTab: tab ?? sessionStorage.getItem("nadi.shelfTab") };
}

export function botShelfChange(tab) {
    return {
        ...panelChange("shelf"),
        botShelfTab: tab ?? sessionStorage.getItem("nadi.botShelfTab") ?? "cards",
    };
}

/** Clear Shelf when entering, leaving, or switching Bot Home drafts so it never covers the next route. */
export function draftShelfReset(prevDraft, nextDraft) {
    const changed =
        Boolean(prevDraft) !== Boolean(nextDraft) || prevDraft?.anchor !== nextDraft?.anchor;

    return changed ? { shelfOpen: false } : {};
}

export function routeShelfOverlay(options) {
    return options.shelf ? shelfChange(options.shelf) : {};
}

export function botShelfOpenPatch(state, botAnchor, tab) {
    const anchor = state.sessions.find(({ id, bot }) => id === botAnchor && bot);
    const allowed =
        state.me?.role === "owner" &&
        state.me.sessions === undefined &&
        state.profileDraft?.anchor === botAnchor &&
        anchor &&
        !anchor.botRetired;

    return allowed ? botShelfChange(tab) : null;
}

export function defaultShelfOpenArgs(state) {
    if (state.conversationId === null && state.profileDraft !== null) {
        return { botAnchor: state.profileDraft.anchor };
    }

    return {};
}

export function filesPanelPatch(open, state, tab, filesTarget = null) {
    if (!open) {
        if (document.documentElement.dataset.focus === "files-panel") {
            document.documentElement.dataset.focus = "pane";
        }

        sessionStorage.setItem("nadi.files", "0");

        return { filesOpen: false, filesTarget, drawer: false };
    }

    const filesTab = tab ?? state.filesTab;

    sessionStorage.setItem("nadi.filesTab", filesTab);

    return {
        ...panelChange("files"),
        filesTarget,
        filesTab,
        filesAsk: { tab: filesTab, at: Date.now() },
    };
}

export function runOpenShelf(
    store,
    navigate,
    { roomId = store.state.conversationId, botAnchor, tab } = {},
) {
    if (botAnchor !== undefined) {
        const patch = botShelfOpenPatch(store.state, botAnchor, tab);

        if (patch) {
            store.set(patch);
        }

        return;
    }

    if (roomId !== store.state.conversationId) {
        navigate(roomId);
    }

    if (roomId !== null && roomId === store.state.conversationId && !store.state.missing) {
        store.set(shelfChange(tab));
    }
}

export function closePeoplePatch(key) {
    sessionStorage.setItem(key, "0");

    if (document.documentElement.dataset.focus === "people-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    return { peopleOpen: false };
}

// The return belongs to this one opening. Its source may be a different chat from the artifact's.
function viewerChange(sheet, state) {
    if (!state.shelfOpen || sheet.target?.posted) {
        return { sheet };
    }

    if (state.conversationId !== null) {
        const shelfReturn = { roomId: state.conversationId, tab: state.shelfTab };

        return { shelfOpen: false, sheet: { ...sheet, shelfReturn } };
    }

    if (state.profileDraft !== null) {
        const shelfReturn = {
            botAnchor: state.profileDraft.anchor,
            tab: state.botShelfTab ?? "cards",
        };

        return { shelfOpen: false, sheet: { ...sheet, shelfReturn } };
    }

    return { sheet };
}

/**
 * What showing a sheet changes. On wide screens the chat docks beside the conversation instead, as the People panel, and
 * takes the Browser panel's place: both beside the conversation leave it too narrow.
 */
export function sheetChange(sheet, state, beside) {
    // Running now was a sheet; it is a board in the conversation's place now, wherever an old caller asks for it.
    if (sheet?.type === "running") {
        return { sheet: null, board: "running", boardAgents: null, page: null };
    }

    if (sheet?.type === "viewer") {
        return viewerChange(sheet, state);
    }

    if (sheet?.type !== "chat") {
        return { sheet };
    }

    if (!beside) {
        return { sheet, shelfOpen: false };
    }

    return {
        ...panelChange("people"),
        peopleAsk: {
            tab: sheet.tab ?? null,
            highlight: sheet.highlight ?? null,
            n: state.peopleAsk.n + 1,
        },
    };
}
