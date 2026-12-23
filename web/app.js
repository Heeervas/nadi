// Nadi web app. No build step: edit a file under web/ and every open browser reloads.
import { render } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { AgentTile } from "./bots/agent-tile.js";
import { folderColor } from "./bots/avatar.js";
import { canGoBack, goBack, replaceAddress, startHistory, useBack } from "./shell/back.js";
import {
    CLOSED_SLICE,
    filesCwd,
    LAUNCHER_KEYS,
    PANEL_KEYS,
    PEOPLE_KEYS,
    pick,
    selectAppShell,
    selectBadge,
    selectChatTabs,
    selectDrawer,
    selectHome,
    selectNotices,
    selectOnboarding,
    selectPeeks,
    selectPlaced,
    selectSessionBody,
    selectSessionStrips,
    selectSettings,
    selectSheets,
    selectSidebar,
    selectSignIn,
    selectStarterUpdates,
    selectTopbar,
    Slice,
} from "./app-slices.js";
import { BrowserButton, BrowserPanel } from "./browser/browser-panel.js";
import { browserAvailable, setBrowserOpen, toggleBrowser } from "./browser/browser.js";
import { PanelHost } from "./shell/panel-host.js";
import { ShelfButton, ShelfPanel } from "./sessions/settings/shelf.js";
import { PeopleButton, PeoplePanel } from "./sessions/transcript/chat.js";
import { Composer, openingByAlt } from "./sessions/composer/composer.js";
import { useChanges } from "./files/diff.js";
import {
    FilesButton,
    FilesPanel,
    filesAvailable,
    setFilesOpen,
    toggleFiles,
} from "./files/files-panel.js";
import { ExtensionPage } from "./extensions/extension-ui.js";
import { startEdgeBack, startSwipes } from "./shell/gestures.js";
import { Notices } from "./shell/notices.js";
import { Home } from "./bots/home.js";
import { LookButton, LookPanel } from "./appearance/look-panel.js";
import { registerWorker, updateBadge } from "./triggers/notify.js";
import { PeekHost, PeeksButton, PeekStrip, peekTiles, togglePeeks } from "./shell/peeks.js";
import { mainBot, toMainBot } from "./extensions/nadi.js";
import { ProfileDraft } from "./sessions/composer/profile-draft.js";
import { isSessionTarget, pageTarget } from "./sessions/target.js";
import { ChatTabs, MobileTopbarCarousel, useMobileCarousel } from "./sessions/tabs/tabs.js";
import {
    canOpenBeside,
    openBeside,
    openPanesLauncher,
    Panes,
    switchActivePaneTab,
    usePaneLayout,
} from "./sessions/panes/panes.js";
import { Face, faceOf } from "./faces/face.js";
import {
    botDoing,
    botFaceState,
    Drawer,
    RailNav,
    ResizeHandle,
    SessionList,
    toSessions,
} from "./sessions/list/sessions.js";
// Loaded for what it does: it gives replies' Markdown the component for pages, images, and diffs in code blocks.
import "./sessions/transcript/format/rich.js";
import { takeShare } from "./triggers/share.js";
import { Sheets } from "./extensions/sheets.js";
import { initOnboarding, isUnrestrictedOwner } from "./onboarding/state.js";
import { lazyView } from "./shell/lazy.js";
import { branchAvailable, headLabel } from "./sessions/settings/branch.js";
import { openSubagents } from "./subagents/subagents.js";
import { GroupRoomStrip, LinkedSessions } from "./sessions/list/linked-sessions.js";

const Launcher = lazyView(
    () => import("./launcher.js"),
    (mod) => mod.Launcher,
);
const Settings = lazyView(
    () => import("./shell/sheets/settings.js"),
    (mod) => mod.Settings,
);
const OnboardingHost = lazyView(
    () => import("./onboarding/onboarding.js"),
    (mod) => mod.OnboardingHost,
);
const ToolPage = lazyView(
    () => import("./shell/tool-page.js"),
    (mod) => mod.ToolPage,
);
const SignIn = lazyView(
    () => import("./access/signin.js"),
    (mod) => mod.SignIn,
);
const SubagentsBoard = lazyView(
    () => import("./subagents/subagents-board.js"),
    (mod) => mod.SubagentsBoard,
);

import {
    actions,
    api,
    attempt,
    canSteer,
    dismiss,
    isCurrentWebBuild,
    navigate,
    notify,
    openSettings,
    openSheet,
    setShelfOpen,
    shallowEqual,
    scoped,
    start,
    store,
    storedJSON,
    storeJSON,
    useStoreSelector,
    workspaceOrder,
} from "./sessions/stream/store.js";
import { prefs, setPrefs, startTheme } from "./appearance/theme.js";
import { Transcript } from "./sessions/transcript/transcript.js";
import { Scratch } from "./sessions/scratch/scratch.js";
import {
    APPLE,
    Boot,
    BOTTOM_SHEETS,
    html,
    Icon,
    iconPath,
    shortPath,
    Spinner,
    useMatches,
    usePresence,
} from "./shell/ui.js";
import { toggleDictation } from "./sessions/composer/voice.js";

/** What changed in the session's folder: lines added and removed, and how many files. It opens Changes. */
function ChangesButton() {
    const { changes } = useChanges("badge");
    // Outside a repository Pi's edits are all there is to review (in one, they are what was committed since).
    const files = [...(changes?.files ?? []), ...(changes?.repo ? [] : (changes?.piOnly ?? []))];

    if (files.length === 0) {
        return null;
    }

    // Git counts the lines of changed files, not of new or binary ones: each side shows when it has some.
    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
    const lines = added > 0 || removed > 0;
    const count = files.length + (changes.more ?? 0);
    const counted = `${count} ${count === 1 ? "file" : "files"}`;

    return html`<button
        class="changes-button quiet-phone"
        title="Uncommitted changes in this session's folder"
        aria-label=${`Changes: ${counted}${lines ? `, ${added} lines added and ${removed} removed` : ""}`}
        onClick=${() => setFilesOpen(true, "changes")}
    >
        ${added > 0 && html`<span class="added">+${added}</span>`}
        ${removed > 0 && html`<span class="removed">−${removed}</span>`}
        <span class=${lines ? "changes-files" : ""}>${counted}</span>
    </button>`;
}

function SamskaraOffBadge({ off }) {
    return off
        ? html`<span class="title-worktree" title="Automatic Samskara context is off for this chat">
        Samskara off
    </span>`
        : null;
}

function TopbarBranch({ branch, detached }) {
    if (!branch) {
        return null;
    }

    if (!branchAvailable()) {
        return html`<span class="title-branch" title="The git branch">
            <${Icon} name="fork" size=${10} /><span class="title-branch-name">${branch}</span>
        </span>`;
    }

    const label = detached
        ? `No branch, at ${branch}: switch to one`
        : `Branch ${branch}: switch or make a branch`;
    const title = detached ? "No branch: switch to one" : "Switch or make a branch";

    return html`<button
        class="title-branch"
        aria-label=${label}
        title=${title}
        onClick=${() => openSheet({ type: "branch" })}
    >
        <${Icon} name="fork" size=${10} /><span class="title-branch-name">${branch}</span>
    </button>`;
}

function TopbarWhere({ conversation, folder, branch, view, botLine }) {
    if (conversation?.kind === "subagent") {
        return html`<span class="title-folder title-parent">
            subagent of ${conversation.parent?.title ?? "?"}
        </span>`;
    }

    if (botLine !== undefined) {
        return botLine ? html`<span class="title-folder title-role">${botLine}</span>` : null;
    }

    return html`${folder && html`<span class="title-folder" aria-hidden="true">${folder}</span>`}
        <${TopbarBranch} branch=${branch} detached=${view.branch?.detached} />
        ${
            conversation?.worktree &&
            html`<span class="title-worktree" aria-hidden="true">worktree</span>`
        }`;
}

function TopbarIdentity({
    botSession,
    worker,
    openSession,
    view,
    server,
    title,
    sessionSub,
    folder,
    branch,
    botLine,
    menuLabel,
}) {
    const conversation = view.conversation;
    const cwd = view.agent?.cwd ?? conversation?.cwd;

    return html`${
        worker &&
        html`<span class="topbar-face">
            <${Face} ...${faceOf(worker)} size=${44} label=${worker.name} />
        </span>`
    }${
        !worker &&
        botSession &&
        html`<button
            class="topbar-face"
            aria-label=${`Edit ${botSession.bot.name}`}
            title=${`${botSession.bot.name}: edit`}
            onClick=${() => openSheet({ type: "bot", id: botSession.id })}
        >
            <${Face}
                ...${faceOf(botSession.bot)}
                state=${botFaceState(botSession)}
                size=${44}
                label=${botSession.bot.name}
            />
        </button>`
    }
    <div class="title">
        <button
            class="title-open"
            aria-label=${`${menuLabel}: conversation menu`}
            title=${cwd ? `${shortPath(cwd, server?.home)}\nConversation menu` : "Conversation menu"}
            disabled=${!conversation}
            onClick=${() => openSheet({ type: "menu" })}
        ></button>
        <span class="title-main" data-part="topbar-title" aria-hidden="true">${title}</span>
        <span class="title-sub" data-part="topbar-sub">
            <${SamskaraOffBadge} off=${openSession?.samskaraOff} />
            ${sessionSub && html`<span class="title-session">${sessionSub}</span>`}
            ${
                folder &&
                botLine === undefined &&
                html`<span
                    class="folder-mark"
                    style=${`--folder:${folderColor(cwd)}`}
                    aria-hidden="true"
                ></span>`
            }
            <${TopbarWhere}
                conversation=${conversation}
                folder=${folder}
                branch=${branch}
                view=${view}
                botLine=${botLine}
            />
        </span>
    </div>`;
}

function Topbar() {
    const carousel = useMobileCarousel();
    const [openSession, botSession, worker, botName, waiting, busySubagents, cwd, menuOpen] =
        useStoreSelector((state) => selectTopbar(state, carousel), shallowEqual);
    const { view, server, conversationId, missing } = store.state;
    const conversation = view.conversation;
    const folder = String(cwd ?? "")
        .replace(/\/+$/, "")
        .split("/")
        .pop();
    const branch = headLabel(view.branch) || conversation?.worktree?.branch;
    const rawTitle = conversation?.title ?? openSession?.title;
    const fallbackTitle = missing ? "Not found" : "Loading…";
    const title = botName || rawTitle || fallbackTitle;
    const sessionSub =
        botName &&
        rawTitle &&
        rawTitle.trim().toLowerCase() !== botName.toLowerCase() &&
        rawTitle !== fallbackTitle
            ? rawTitle.trim()
            : "";
    const menuLabel = [title, sessionSub, folder ? `in ${folder}` : ""].filter(Boolean).join(", ");
    // A bot on the shared computer works in a folder named for it: just its name, and what it is doing while it works.
    const botLine =
        botSession !== undefined && botSession.bot.kind !== "host"
            ? (botDoing(botSession) ?? "")
            : undefined;

    return html`<header class=${`topbar ${carousel ? "has-carousel" : ""}`} data-part="topbar">
        <button
            class="icon-button badge-host topbar-back"
            aria-label=${waiting > 0 ? `Back to sessions, ${waiting} waiting for you` : "Back to sessions"}
            title="Sessions"
            onClick=${toSessions}
        >
            <${Icon} name="back" size=${22} />
            ${waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
        </button>
        ${
            carousel
                ? html`<${MobileTopbarCarousel} onMenu=${() => openSheet({ type: "menu" })} />`
                : html`<${TopbarIdentity}
                      botSession=${botSession}
                      worker=${worker}
                      openSession=${openSession}
                      view=${view}
                      server=${server}
                      title=${title}
                      sessionSub=${sessionSub}
                      folder=${folder}
                      branch=${branch}
                      botLine=${botLine}
                      menuLabel=${menuLabel}
                  />`
        }
        ${
            busySubagents > 0 &&
            html`<button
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
                class="icon-button"
                aria-label=${`Background: ${openSession.background} running`}
                title="Background commands running"
                onClick=${() => openSheet({ type: "background" })}
            >
                <${Icon} name="terminal" size=${16} />
                <span class="count">${openSession.background}</span>
            </button>`
        }
        ${filesAvailable() && html`<${ChangesButton} key=${conversationId} />`}
        <${PeeksButton} />
        <${LookButton} botSession=${botSession} />
        <${FilesButton} />
        <${BrowserButton} />
        <${ShelfButton} roomId=${conversationId} />
        <${PeopleButton} />
        <button
            class="icon-button"
            aria-label="Menu"
            title="Menu"
            aria-haspopup="dialog"
            aria-expanded=${menuOpen}
            onClick=${() => openSheet({ type: "menu" })}
        >
            <${Icon} name="more" />
        </button>
    </header>`;
}

const LAST_SEEN_VERSION = "nadi:last-seen-version";
const STARTER_UPDATES_SHOWN = "nadi:starter-updates-shown";

function canShowStarterUpdates(state) {
    const { onboarding, settings, sheet, launcher } = state;

    return (
        isUnrestrictedOwner(state.me) &&
        isCurrentWebBuild() &&
        onboarding?.loaded &&
        !onboarding.open &&
        !onboarding.show &&
        !sheet &&
        !launcher &&
        (!settings || settings.page === "server")
    );
}

function starterUpdateKey(lastUpdate, seenVersion, version) {
    if (lastUpdate?.ok === true) {
        return `update:${lastUpdate.toSha || lastUpdate.targetRef}:${lastUpdate.at}`;
    }

    return seenVersion && seenVersion !== version ? `version:${version}` : null;
}

async function surfaceStarterUpdates({ build, nadiVersion }) {
    const { lastUpdate } = await api("update");
    const seenVersion = localStorage.getItem(LAST_SEEN_VERSION);
    const key = starterUpdateKey(lastUpdate, seenVersion, nadiVersion);
    const unshown = key && !(storedJSON(STARTER_UPDATES_SHOWN) ?? []).includes(key);
    const updates = unshown ? await api("bot-packs/updates") : null;
    const state = store.state;

    if (state.server?.build !== build || !canShowStarterUpdates(state)) {
        return;
    }

    localStorage.setItem(LAST_SEEN_VERSION, nadiVersion);
    // Another tab may already have shown this update while the request was in flight.
    const shown = storedJSON(STARTER_UPDATES_SHOWN) ?? [];

    if (
        updates &&
        !shown.includes(key) &&
        storeJSON(STARTER_UPDATES_SHOWN, [...shown, key]) &&
        updates.bots.length
    ) {
        const focus = "starter-updates";

        if (state.settings) {
            store.set({ settings: { ...state.settings, focus } });
        } else {
            openSettings("server", undefined, { focus });
        }
    }
}

let checkedStarterBuild;

function checkStarterUpdates(state) {
    const { server } = state;

    if (
        !server?.nadiVersion ||
        checkedStarterBuild === server.build ||
        !canShowStarterUpdates(state)
    ) {
        return;
    }

    checkedStarterBuild = server.build;

    void surfaceStarterUpdates(server).catch(() => {
        // This is an optional prompt; Settings remains available to open manually.
    });
}

/** The launcher, kept on screen a moment after it closes so it can fade out. */
function LauncherHost() {
    const [opening, setOpening] = useState({ n: 0, returnTo: document.activeElement });
    const [launcher] = useStoreSelector(
        (state) => (state.launcher ? pick(state, LAUNCHER_KEYS) : CLOSED_SLICE),
        shallowEqual,
    );

    // Observe logical openings before batched renders: even a close/reopen in one task gets a fresh launcher.
    // Issue #62, reported by @arunsathiya: a retained, inert launcher must not reopen without its input focused.
    useLayoutEffect(
        () =>
            store.select(
                (state) => state.launcher,
                (next, prev) => {
                    if (next && next !== prev) {
                        const target = document.activeElement;

                        setOpening((previous) => ({
                            n: previous.n + 1,
                            beside: next === "beside",
                            returnTo:
                                target === document.body || target?.closest(".launcher-overlay")
                                    ? previous.returnTo
                                    : target,
                        }));
                    }
                },
            ),
        [],
    );

    const [open, leaving] = usePresence(launcher ? opening : null, 150);

    useBack(Boolean(launcher), () => store.set({ launcher: false }));

    return open
        ? html`<${Launcher}
              key=${open.n}
              leaving=${leaving}
              returnTo=${open.returnTo}
              beside=${open.beside}
          />`
        : null;
}

/**
 * The People panel, kept on screen a moment after it closes so it can slide out. Not when the Browser panel or the Files
 * tile takes its place.
 */
function PeopleHost({ shown, replaced }) {
    useStoreSelector(
        (s) => (shown ? [...pick(s, PEOPLE_KEYS), s.view.conversation] : CLOSED_SLICE),
        shallowEqual,
    );
    const [kept, leaving] = usePresence(shown || null, 180);

    if (kept === null || (leaving && replaced)) {
        return null;
    }

    return html`<${PeoplePanel} leaving=${leaving} />`;
}

function SessionComposer({ state, scratch }) {
    if (!state.view.conversation || state.missing) {
        return null;
    }

    return html`${scratch}<${Composer} />`;
}

function SessionBody({ panes }) {
    useStoreSelector(selectSessionBody, shallowEqual);
    const state = store.state;
    const id = state.conversationId;
    const scratch =
        state.view.conversation &&
        !state.missing &&
        state.me.role === "owner" &&
        !scoped() &&
        html`<${Scratch} id=${id} main=${state.view} />`;

    return html`<${Panes} layout=${panes} scratch=${scratch}>
        <${Transcript} key=${id} />
        <${SessionComposer} key=${id} state=${state} scratch=${scratch} />
    <//>`;
}

function SessionShell({ panes, peeking, peekColumn }) {
    const singleChat = !panes.rootNode && isSessionTarget(panes.active);

    return html`${singleChat && html`<${Topbar} /><${Slice} select=${selectChatTabs} as=${ChatTabs} />`}
        ${
            peeking &&
            !peekColumn &&
            html`<${Slice}
                select=${selectPeeks}
                render=${(_slice, state) => {
                    const tiles = peekTiles(state);

                    return tiles.length > 0
                        ? html`<${PeekStrip} tiles=${tiles} agentTile=${AgentTile} />`
                        : null;
                }}
            />`
        }
        <${Slice}
            select=${selectSessionStrips}
            render=${() => html`<${GroupRoomStrip} />${singleChat && html`<${LinkedSessions} />`}`}
        />
        <${SessionBody} panes=${panes} />`;
}

function PanelSlice({ kind, shown, panel, replaced, extra }) {
    useStoreSelector(
        (s) => (shown ? [...pick(s, PANEL_KEYS[kind]), extra?.(s)] : CLOSED_SLICE),
        shallowEqual,
    );

    return html`<${PanelHost} shown=${shown} panel=${panel} replaced=${replaced} />`;
}

function ToolPanels({ conversationId, lookKind, lookId, panels, people }) {
    const { browsing, filing, looking, shelving, toolPanel, draftAnchor } = panels;

    return html`
        <${PanelSlice} key=${`browser:${conversationId}`} kind="browser" shown=${browsing} panel=${BrowserPanel} />
        <${PanelSlice} key=${`files:${conversationId}`} kind="files" shown=${filing} panel=${FilesPanel} extra=${filesCwd} />
        <${PanelSlice} key=${`shelf:${conversationId ?? `bot:${draftAnchor}`}`} kind="shelf" shown=${shelving} panel=${ShelfPanel} replaced=${toolPanel || people} />
        <${PanelSlice} key=${`look:${lookKind}:${lookId}`} kind="look" shown=${looking} panel=${LookPanel} />
        ${conversationId !== null && html`<${PeopleHost} shown=${people} replaced=${toolPanel} />`}
    `;
}

function App() {
    const shell = useStoreSelector(selectAppShell, shallowEqual);
    const panes = usePaneLayout(store.state);

    if (shell.meState !== "signed-in") {
        return shell.meState === "boot"
            ? html`<${Boot} caption=${shell.caption} /><${Slice} select=${selectNotices} as=${Notices} />`
            : html`<${Slice} select=${selectSignIn} as=${SignIn} /><${Slice} select=${selectNotices} as=${Notices} />`;
    }

    const { placedKind, conversationId, draftAnchor, route, rail, peeking, peekColumn } = shell;
    const placed = placedKind !== null;
    const session = route !== null;
    const home = !placed && !session && draftAnchor === null;

    return html`<div
        class=${`layout ${home ? "home" : ""} ${session && panes.rootNode ? "multi-pane" : ""} ${shell.browsing ? "browsing" : ""} ${shell.browserPage ? "browser-page" : ""} ${shell.filing ? "filing" : ""} ${shell.looking ? "looking" : ""} ${shell.shelving ? "shelving" : ""}`}
        data-part="app"
    >
        <aside class="sidebar window" data-part="sidebar">
            <div class="sidebar-clip">
                <${Slice}
                    select=${selectSidebar}
                    render=${() => html`<${RailNav} foldable=${true} folded=${rail} />${!rail && html`<${SessionList} />`}`}
                />
            </div>
            ${!rail && html`<${ResizeHandle} />`}
        </aside>
        <div class=${`pane window ${placed ? "boarded" : ""}`} data-part="pane">
            ${placed && html`<${Slice} select=${selectPlaced} render=${(_s, s) => replacementPane(s)} />`}
            ${draftAnchor !== null && html`<${Slice} select=${selectSessionBody} render=${(_s, s) => s.profileDraft && html`<${ProfileDraft} key=${s.profileDraft.anchor} view=${s.profileDraft} />`} />`}
            ${session && html`<${SessionShell} panes=${panes} peeking=${peeking} peekColumn=${peekColumn} />`}
            ${home && html`<div class="home-list" data-part="home-list"><${Slice} select=${selectSidebar} render=${() => html`<${RailNav} /><${SessionList} />`} /></div><${Slice} select=${selectHome} as=${Home} />`}
        </div>
        ${conversationId !== null && html`<${Slice} select=${(s) => (peekColumn ? selectPeeks(s) : CLOSED_SLICE)} render=${(_s, s) => html`<${PeekHost} shown=${peekColumn} tiles=${peekColumn ? peekTiles(s) : []} replaced=${shell.toolPanel || shell.people} agentTile=${AgentTile} />`} />`}
        <${ToolPanels} conversationId=${conversationId} lookKind=${shell.lookKind} lookId=${shell.lookId} panels=${shell} people=${shell.people} />
        <${Slice} select=${selectDrawer} as=${Drawer} />
        ${shell.hasSettings && html`<${Slice} select=${selectSettings} as=${Settings} />`}
        <${Slice} select=${selectSheets} as=${Sheets} />
        ${shell.onboardingOpen && html`<${Slice} select=${selectOnboarding} as=${OnboardingHost} />`}
        <${LauncherHost} />
        <${Slice} select=${selectNotices} as=${Notices} />
    </div>`;
}

// ─── Windows and keys ───────────────────────────────────────────────────────────

/** Which window has focus, as Hyprland shows it: the one under the mouse (Omarchy's follow_mouse), or that took a tap or a key. */
function focusWindow(event) {
    if (event.type === "pointerover" && event.pointerType !== "mouse") {
        return;
    }

    const win = event.target.closest?.(".window");

    if (!win) {
        return;
    }

    const name =
        [
            "sidebar",
            "peeks",
            "people-panel",
            "browser-panel",
            "files-panel",
            "look-panel",
            "shelf-panel",
        ].find((each) => win.matches(`[data-part~="${each}"]`)) ?? "pane";

    if (document.documentElement.dataset.focus !== name) {
        document.documentElement.dataset.focus = name;
    }
}

// The conversation's window has the focus until another takes it: `data-focus` always names one, for themes too.
document.documentElement.dataset.focus ??= "pane";
document.addEventListener("pointerover", focusWindow, true);
document.addEventListener("pointerdown", focusWindow, true);
document.addEventListener("focusin", focusWindow, true);

const typingIn = (target) =>
    target instanceof HTMLElement &&
    (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
const wide = () => matchMedia("(min-width: 960px)").matches;

/** Go to the session `by` places away in workspace order, wrapping around. */
function step(by) {
    const order = workspaceOrder();

    if (order.length === 0) {
        return;
    }

    const at = order.findIndex((session) => session.id === store.state.conversationId);

    const next = order[(at + by + order.length) % order.length].id;

    openingByAlt(next);
    navigate(next);
}

function openAltDigit(digit) {
    const index = Number(digit) - 1;

    if (index < 4 && switchActivePaneTab(index)) {
        return;
    }

    const session = workspaceOrder()[index];

    if (session) {
        openingByAlt(session.id);
        navigate(session.id);
    }
}

addEventListener("keydown", openPanesLauncher);
addEventListener("keydown", function onWindowKeydown(event) {
    if (event.isComposing) {
        return;
    }

    if (event.key === "Alt") {
        document.documentElement.dataset.alt = "on";
    }

    // Cmd on Apple keyboards, where Ctrl+K and Ctrl+B edit text; Ctrl elsewhere.
    const mod = APPLE ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const key = event.key.toLowerCase();

    if (!store.state.me) {
        return;
    }

    if (mod && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        store.set({ launcher: !store.state.launcher, drawer: false });

        return;
    }

    // Settings, where apps keep them.
    if (mod && !event.altKey && !event.shiftKey && key === ",") {
        event.preventDefault();
        openSettings();

        return;
    }

    // Find in this session: the browser's own find misses the messages the transcript does not draw.
    if (
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        key === "f" &&
        store.state.view.conversation &&
        !store.state.launcher &&
        !store.state.board &&
        !store.state.page &&
        !store.state.settings &&
        !store.state.tool &&
        !store.state.onboarding?.open
    ) {
        event.preventDefault();
        openSheet({ type: "find" });

        return;
    }

    if (mod && !event.altKey && !event.shiftKey && key === "b") {
        event.preventDefault();

        if (wide()) {
            setPrefs({ sidebar: prefs().sidebar === "rail" ? "open" : "rail" });
        } else {
            store.set({ drawer: !store.state.drawer });
        }

        return;
    }

    // Option types characters on Apple keyboards, and AltGr does on many layouts: no Alt shortcuts there while typing.
    const altTypes = event.getModifierState?.("AltGraph") || (APPLE && typingIn(event.target));

    if (event.altKey && !event.ctrlKey && !event.metaKey && !altTypes) {
        const digit = /^Digit([1-9])$/.exec(event.code);

        if (digit) {
            event.preventDefault();
            openAltDigit(digit[1]);

            return;
        }

        if (event.code === "ArrowDown" || event.code === "ArrowUp") {
            event.preventDefault();
            step(event.code === "ArrowDown" ? 1 : -1);

            return;
        }

        if (event.code === "KeyN" && canSteer() && !scoped()) {
            event.preventDefault();
            openSheet({ type: "cwd", mode: "new" });

            return;
        }

        if (event.code === "KeyP" && store.state.server?.peeks === true) {
            event.preventDefault();
            togglePeeks();

            return;
        }

        if (event.code === "KeyT") {
            event.preventDefault();
            setPrefs({ showThinking: !prefs().showThinking });
            notify("info", `Show thinking: ${prefs().showThinking ? "on" : "off"}.`);

            return;
        }

        // The panels are not beside the subagents board, an extension's page, Settings, or a tool's page: a toggle there
        // would show or hide them unseen.
        const panels =
            !store.state.board &&
            !store.state.page &&
            !store.state.settings &&
            !store.state.tool &&
            !store.state.onboarding?.open;

        if (
            event.code === "KeyB" &&
            store.state.conversationId !== null &&
            panels &&
            browserAvailable()
        ) {
            event.preventDefault();
            toggleBrowser();

            return;
        }

        if (event.code === "KeyE" && panels && filesAvailable()) {
            event.preventDefault();
            toggleFiles();

            return;
        }

        // Open the main bot only when no sheet, Settings, or tool page would hide it.
        if (
            event.code === "KeyA" &&
            mainBot() !== undefined &&
            !store.state.sheet &&
            !store.state.settings &&
            !store.state.tool &&
            !store.state.onboarding?.open
        ) {
            event.preventDefault();
            toMainBot();

            return;
        }

        // Dictation into the session's message box.
        if (
            event.code === "KeyV" &&
            !store.state.sheet &&
            !store.state.launcher &&
            !store.state.onboarding?.open &&
            toggleDictation()
        ) {
            event.preventDefault();

            return;
        }
    }

    if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        closePanelOnEscape(store.state, event.target)
    ) {
        event.preventDefault();

        return;
    }

    // Esc anywhere inside an inactive room (transcript or composer) never stops the open chat.
    if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.target.closest?.("[data-room]")
    ) {
        stopOnSecondEscape();
    }

    if (
        event.key === "?" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !typingIn(event.target) &&
        !store.state.sheet &&
        !store.state.launcher &&
        !store.state.onboarding?.open
    ) {
        event.preventDefault();
        openSheet({ type: "shortcuts" });
    }
});

// A widget or field may already have taken Escape. Docked Shelf only closes when Escape comes from inside it
// so double-Escape in the composer still stops Pi.
function closePanelOnEscape(state, target) {
    if (
        state.sheet ||
        state.launcher ||
        state.drawer ||
        state.settings ||
        state.onboarding?.open ||
        state.auth
    ) {
        return false;
    }

    const panel = document.querySelector(
        ".layout > :is(.shelf-tile, .files-tile[aria-modal], .browser[aria-modal]):not(.leaving)",
    );

    if (!panel) {
        return false;
    }

    if (panel.classList.contains("shelf-tile")) {
        const covering =
            panel.hasAttribute("aria-modal") || Boolean(panel.closest(".layout.multi-pane"));

        if (!covering && !panel.contains(target)) {
            return false;
        }

        setShelfOpen(false);
    } else if (panel.classList.contains("files-tile")) {
        setFilesOpen(false);
    } else {
        setBrowserOpen(false);
    }

    return true;
}

let escapeArmed = null;
const ESCAPE_TWICE_MS = 1500;

function clearEscape() {
    const armed = escapeArmed;

    escapeArmed = null;

    if (armed) {
        dismiss(armed.notice);
    }
}

store.select(
    (state) => state.conversationId,
    (conversationId) => {
        if (escapeArmed && escapeArmed.id !== conversationId) {
            clearEscape();
        }
    },
);

/** Consume the old arm, even if its chat or deadline no longer matches. */
function takeEscape(id) {
    const armed = escapeArmed;

    clearEscape();

    return armed?.id === id && Date.now() < armed.until;
}

function armEscape(id) {
    const armed = {
        id,
        until: Date.now() + ESCAPE_TWICE_MS,
        notice: notify("info", "Press Esc again to stop Pi."),
    };

    escapeArmed = armed;
    setTimeout(() => {
        if (escapeArmed === armed) {
            clearEscape();
        }
    }, ESCAPE_TWICE_MS);
}

/** Esc twice stops Pi, as Esc does in other agents' terminals. Twice, since Esc also closes things and leaves fields. */
function stopOnSecondEscape() {
    const {
        conversationId,
        view,
        sheet,
        launcher,
        board,
        page,
        drawer,
        settings,
        tool,
        onboarding,
    } = store.state;

    // Esc closes these first; Settings and a tool's page hide the conversation, whose run it would stop unseen.
    if (
        sheet ||
        launcher ||
        board ||
        page ||
        drawer ||
        settings ||
        tool ||
        onboarding?.open ||
        conversationId === null ||
        !view.live?.busy ||
        !canSteer()
    ) {
        return;
    }

    if (takeEscape(conversationId)) {
        attempt(() => {
            if (store.state.conversationId === conversationId) {
                return actions.abort(conversationId);
            }
        });

        return;
    }

    armEscape(conversationId);
}

const altUp = () => delete document.documentElement.dataset.alt;

addEventListener("keyup", (event) => event.key === "Alt" && altUp());
addEventListener("blur", altUp);

// The whole tree re-renders from the store; Preact's diff keeps that cheap. Batched per microtask.
startTheme();
// Where the session list is not beside the conversation, a conversation opened straight away gets it under it, so back
// goes to the list rather than out of the app.
startHistory({ home: !wide() });
startEdgeBack();
// One hand on a phone: on the conversation, swipe right to go back and left for the Files tile; swipe up from the
// message box for the places.
startSwipes((where) => {
    const { conversationId, profileDraft, view, missing } = store.state;

    // The covering panels, the subagents board and extension pages only swipe back.
    if (where === "back") {
        return { right: { path: iconPath("back"), label: "Back", run: goBack } };
    }

    if (profileDraft !== null || store.state.groupTarget || store.state.pageTarget) {
        return {
            right: {
                path: iconPath("back"),
                label: "Back",
                run: () => (canGoBack() ? goBack() : toSessions()),
            },
        };
    }

    if (conversationId === null || !view.conversation || missing) {
        return {};
    }

    // Back to the list, or to the session before when that is where back goes.
    const toList = !canGoBack() || history.state?.pocket?.back === 1;

    return {
        right: {
            path: iconPath("back"),
            label: toList ? "Sessions" : "Back",
            run: () => (canGoBack() ? goBack() : toSessions()),
        },
        left: filesAvailable()
            ? { path: iconPath("folder"), label: "Files", run: () => setFilesOpen(true) }
            : null,
        up: () => openSheet({ type: "places" }),
    };
});

const closeRunning = () => store.set({ board: false, boardAgents: null });

/** Only mounted while Running now is open. Resolving the import never changes the selected pane. */
function RunningBoardHost() {
    const [Board, setBoard] = useState(null);

    // Keep the layer in the same position while the placeholder becomes the board.
    useBack(true, closeRunning);
    useEffect(() => {
        let active = true;

        import("./sessions/list/running-board.js").then(
            ({ RunningBoard }) => {
                if (active) {
                    setBoard(() => RunningBoard);
                }
            },
            () => {
                if (active) {
                    setBoard(false);
                }
            },
        );

        return () => {
            active = false;
        };
    }, []);

    return Board
        ? html`<${Board} backManaged=${true} />`
        : html`<${RunningBoardPlaceholder} failed=${Board === false} />`;
}

function RunningBoardPlaceholder({ failed }) {
    const phone = useMatches(BOTTOM_SHEETS);

    useEffect(() => {
        const escape = (event) => {
            if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !store.state.sheet &&
                !store.state.launcher
            ) {
                event.preventDefault();
                closeRunning();
            }
        };

        addEventListener("keydown", escape);

        return () => removeEventListener("keydown", escape);
    }, []);

    // Browsers remember failed module loads for this document. Retry with a fresh page and import map.
    return html`<section class=${phone ? "board phone" : "board"} aria-label="Running now in every session">
        <header class="board-head">
            <div class="board-title"><h2>Running now</h2></div>
            <button class="icon-button" aria-label="Close" onClick=${closeRunning}>
                <${Icon} name="close" />
            </button>
        </header>
        <div class="board-body">
            <div class="board-empty">
                ${
                    failed
                        ? html`<p class="err" role="alert">Could not load Running now.</p>
                            <button class="button" onClick=${() => location.reload()}>Reload app</button>`
                        : html`<span role="status"><${Spinner} hidden=${true} /> Loading…</span>`
                }
            </div>
        </div>
    </section>`;
}

/** Boards and app pages are layered above the current session or draft. */
function replacementPane(state) {
    if (state.board === "running") {
        return html`<${RunningBoardHost} />`;
    }

    if (state.board) {
        return html`<${SubagentsBoard} />`;
    }

    if (state.page !== null) {
        const hasParams = Object.keys(state.page.params ?? {}).length > 0;
        const target = hasParams ? null : pageTarget(state.page.module, state.page.id);
        const onDock = target && canOpenBeside(target, state) ? () => openBeside(target) : null;

        return html`<${ExtensionPage}
            key=${`${state.page.module}:${state.page.id}`}
            target=${state.page}
            onDock=${onDock}
        />`;
    }

    if (state.tool !== null && state.me?.role === "owner") {
        return html`<${ToolPage} />`;
    }

    return null;
}

function syncDocumentTitle(title) {
    document.title = title ? `${title} · Nadi` : "Nadi";
}

syncDocumentTitle(store.state.view.conversation?.title);
store.select((state) => state.view.conversation?.title, syncDocumentTitle);

const root = document.getElementById("app");

render(html`<${App} />`, root);

// A notification's link can ask for the chat (`/s/12?chat=1`) or a Group (`/?group=<id>`).
const startupParams = new URLSearchParams(location.search);

if (startupParams.has("chat")) {
    replaceAddress(location.pathname);
    openSheet({ type: "chat" });
}

// The worker shows notifications and receives what other apps share; it needs a secure page (https or localhost).
registerWorker();
store.select(selectBadge, (_slice, _prev, state) => updateBadge(state), shallowEqual);
initOnboarding();
store.select(
    selectStarterUpdates,
    (_slice, _prev, state) => checkStarterUpdates(state),
    shallowEqual,
);
start();
// Something shared from another app: the service worker kept it, and redirected here to choose where it goes.
const shared = new URLSearchParams(location.search).get("share");

if (shared !== null) {
    replaceAddress(location.pathname);
    takeShare(shared).then(
        (share) =>
            share
                ? store.set({ sheet: { type: "share", share } })
                : notify("error", "What was shared did not arrive. Share it again."),
        () => notify("error", "What was shared could not be read. Share it again."),
    );
}
