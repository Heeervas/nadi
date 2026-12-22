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

// The return belongs to this one opening. Its source may be a different chat from the artifact's.
function viewerChange(sheet, state) {
    if (!state.shelfOpen || sheet.target?.posted || state.conversationId === null) {
        return { sheet };
    }

    const shelfReturn = { roomId: state.conversationId, tab: state.shelfTab };

    return { shelfOpen: false, sheet: { ...sheet, shelfReturn } };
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
