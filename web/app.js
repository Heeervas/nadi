// Nadi web app. No build step: edit a file under web/ and every open browser reloads.
import { render } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { AgentTile } from "./bots/agent-tile.js";
import { folderColor } from "./bots/avatar.js";
import { canGoBack, goBack, replaceAddress, startHistory, useBack } from "./shell/back.js";
import { BrowserButton, BrowserPanel } from "./browser/browser-panel.js";
import { browserAvailable, setBrowserOpen, toggleBrowser } from "./browser/browser.js";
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
import { startEdgeBack, startSwipes, useDragToClose } from "./shell/gestures.js";
import { Splash } from "./bots/home.js";
import { LookButton, LookPanel } from "./appearance/look-panel.js";
import { registerWorker, updateBadge } from "./triggers/notify.js";
import {
    PEEK_WIDE,
    PeekHost,
    PeeksButton,
    PeekStrip,
    peekTiles,
    peeksWanted,
    togglePeeks,
} from "./shell/peeks.js";
import { mainBot, toMainBot } from "./extensions/nadi.js";
import { ProfileDraft } from "./sessions/composer/profile-draft.js";
import { isSessionTarget, pageTarget, routeTarget } from "./sessions/target.js";
import { ChatTabs, MobileTopbarCarousel, useMobileCarousel } from "./sessions/tabs/tabs.js";
import {
    canOpenBeside,
    openBeside,
    openPanesLauncher,
    Panes,
    switchActivePaneTab,
    usePaneLayout,
} from "./sessions/panes/panes.js";
import { displayBotOf, profileAnchorOf } from "./sessions/list/session-kind.js";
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
    dismissUpdate,
    filesShown,
    holdNotice,
    isCurrentWebBuild,
    navigate,
    notify,
    openSettings,
    openSheet,
    panelsBeside,
    peopleDocked,
    scoped,
    start,
    store,
    storedJSON,
    storeJSON,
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

function topbarIdentity(session, sessions) {
    const botSession = profileAnchorOf(session, sessions);
    const worker = session?.workerBot && displayBotOf(session, sessions).bot;

    return { botSession, worker, botName: (worker ?? botSession?.bot)?.name?.trim() };
}

function Topbar() {
    const carousel = useMobileCarousel();
    const { view, server, conversationId, sessions, missing } = store.state;
    const openSession = sessions.find((session) => session.id === conversationId);
    const conversation = view.conversation;
    const artifacts = view.artifacts?.length ?? 0;
    const cwd = view.agent?.cwd ?? conversation?.cwd;
    const folder = String(cwd ?? "")
        .replace(/\/+$/, "")
        .split("/")
        .pop();
    const branch = headLabel(view.branch) || conversation?.worktree?.branch;
    const rawTitle = conversation?.title ?? openSession?.title;
    const fallbackTitle = missing ? "Not found" : "Loading…";
    const busySubagents = (view.subagents ?? []).filter((agent) => agent.busy).length;
    // Other sessions waiting for an approval, counted on the way back to them.
    const waiting = store.state.sessions.filter(
        (session) =>
            session.waiting && !session.archived && session.id !== store.state.conversationId,
    ).length;
    const { botSession, worker, botName } = topbarIdentity(openSession, sessions);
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
        <button
            class=${`icon-button badge-host ${artifacts > 0 ? "quiet-phone" : "quiet"}`}
            aria-label="Artifacts"
            title="Artifacts"
            onClick=${() => openSheet({ type: "artifacts" })}
        >
            <${Icon} name="artifact" />
            ${artifacts > 0 && html`<span class="badge">${artifacts}</span>`}
        </button>
        <${PeopleButton} />
        <button
            class="icon-button"
            aria-label="Menu"
            title="Menu"
            aria-haspopup="dialog"
            aria-expanded=${store.state.sheet?.type === "menu"}
            onClick=${() => openSheet({ type: "menu" })}
        >
            <${Icon} name="more" />
        </button>
    </header>`;
}

/**
 * A notice, as a small tile: a state square in its level's color, the message, and a countdown line until it goes. A
 * tap dismisses it, or does what it offers (a chevron says so); on a phone, a swipe up puts it away.
 */
function Notice({ notice, leaving }) {
    const ref = useRef(null);
    const [pointed, setPointed] = useState(false);
    const [focused, setFocused] = useState(false);
    const held = (pointed || focused) && !leaving;

    // Its countdown, and the line that shows it, wait while it is being read or reached for.
    useEffect(() => holdNotice(notice.id, held), [held]);

    useDragToClose(ref, {
        dir: "up",
        onClose: () => dismiss(notice.id),
        enabled: BOTTOM_SHEETS.matches,
        // It fades as it goes, not the stack behind it.
        scrim: ref,
    });

    return html`<button
        ref=${ref}
        class=${`notice ${notice.level} ${notice.action ? "acts" : ""} ${held ? "held" : ""} ${leaving ? "leaving" : ""}`}
        data-part="notice"
        style=${`--life:${notice.life ?? 4500}ms`}
        onPointerEnter=${() => setPointed(true)}
        onPointerLeave=${() => setPointed(false)}
        onFocus=${() => setFocused(true)}
        onBlur=${() => setFocused(false)}
        onClick=${() => {
            dismiss(notice.id);
            notice.action?.();
        }}
    >
        <span class="notice-mark" aria-hidden="true"></span>
        <span class="notice-text">${notice.message}</span>
        <${Icon} name=${notice.action ? "chevron" : "close"} size=${14} />
    </button>`;
}

/** Persistent non-blocking toast shown when a server restart brings a new `webBuild`. */
function UpdateToast() {
    return html`<div class="notice update-toast" data-part="update-toast">
        <span class="notice-mark" aria-hidden="true"></span>
        <button
            type="button"
            class="update-toast-action"
            aria-label="Nadi updated — Refresh"
            onClick=${() => location.reload()}
        >
            <span class="notice-text">Nadi updated</span>
            <span class="update-toast-sep" aria-hidden="true">—</span>
            <span class="update-toast-refresh">Refresh</span>
        </button>
        <button
            type="button"
            class="icon-button update-toast-dismiss"
            aria-label="Dismiss update notice"
            title="Dismiss"
            onClick=${dismissUpdate}
        >
            <${Icon} name="close" size=${14} />
        </button>
    </div>`;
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

/** Notices: each slides in, counts down, and slides out when it goes. */
function Notices() {
    const { notices, updateAvailable } = store.state;
    const [gone, setGone] = useState([]);
    const before = useRef(notices);

    useEffect(() => {
        const removed = before.current.filter(
            (notice) => !notices.some((each) => each.id === notice.id),
        );

        before.current = notices;

        if (removed.length === 0) {
            return;
        }

        setGone((list) => [...list, ...removed]);
        setTimeout(
            () => setGone((list) => list.filter((notice) => !removed.includes(notice))),
            160,
        );
    }, [notices]);
    const all = [
        ...notices,
        ...gone.filter((notice) => !notices.some((each) => each.id === notice.id)),
    ].sort((a, b) => a.id - b.id);

    if (all.length === 0 && !updateAvailable) {
        return null;
    }

    return html`<div class="notices" data-part="notices" role="status" aria-live="polite">
        ${updateAvailable && html`<${UpdateToast} />`}
        ${all.map(
            (notice) =>
                html`<${Notice}
                    key=${notice.id}
                    notice=${notice}
                    leaving=${!notices.includes(notice)}
                />`,
        )}
    </div>`;
}

/** The launcher, kept on screen a moment after it closes so it can fade out. */
function LauncherHost() {
    const [opening, setOpening] = useState({ n: 0, returnTo: document.activeElement });
    const wasOpen = useRef(store.state.launcher);

    // Observe logical openings before batched renders: even a close/reopen in one task gets a fresh launcher.
    // Issue #62, reported by @arunsathiya: a retained, inert launcher must not reopen without its input focused.
    useLayoutEffect(
        () =>
            store.subscribe((state) => {
                const next = state.launcher;

                if (next && next !== wasOpen.current) {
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

                wasOpen.current = next;
            }),
        [],
    );

    const [open, leaving] = usePresence(store.state.launcher ? opening : null, 150);

    useBack(Boolean(store.state.launcher), () => store.set({ launcher: false }));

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
    const [kept, leaving] = usePresence(shown || null, 180);

    if (kept === null || (leaving && replaced)) {
        return null;
    }

    return html`<${PeoplePanel} leaving=${leaving} />`;
}

/**
 * The Browser panel or the Files tile. Where it covers the conversation it is a screen pushed over it, kept a moment
 * after it closes so it can slide away; beside the conversation it goes at once.
 */
function PanelHost({ shown, panel }) {
    const [kept, leaving] = usePresence(shown || null, 240);
    const covering = shown && !panelsBeside();

    // Over the conversation, keys go to the panel (a dialog then, with Tab kept in it), unless something in it already
    // took them; when it goes, they go back to what had them before, unless something else took them meanwhile.
    useLayoutEffect(() => {
        if (!covering) {
            return undefined;
        }

        const opener = document.activeElement;
        const box = document.querySelector(
            ".layout > :is(.files-tile, .browser, .look-panel):not(.leaving)",
        );

        if (box && !box.contains(opener)) {
            box.focus({ preventScroll: true });
        }

        return () => {
            const active = document.activeElement;

            // Not into a text field on touch screens, where its keyboard would pop up.
            if (
                (active === null || active === document.body || box?.contains(active)) &&
                opener?.isConnected &&
                !box?.contains(opener) &&
                !(
                    matchMedia("(pointer: coarse)").matches &&
                    opener.matches("input, textarea, [contenteditable]")
                )
            ) {
                opener.focus({ preventScroll: true });
            }
        };
    }, [covering]);

    if (kept === null || (leaving && panelsBeside())) {
        return null;
    }

    return html`<${panel} leaving=${leaving} />`;
}

function SessionComposer({ state, scratch }) {
    if (!state.view.conversation || state.missing) {
        return null;
    }

    return html`${scratch}<${Composer} />`;
}

function SessionBody({ state, panes }) {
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

function SessionShell({ state, panes, peeking, tiles, peekColumn }) {
    const singleChat = !panes.rootNode && isSessionTarget(panes.active);

    return html`${singleChat && html`<${Topbar} /><${ChatTabs} />`}
        ${
            peeking &&
            tiles.length > 0 &&
            !peekColumn &&
            html`<${PeekStrip} tiles=${tiles} agentTile=${AgentTile} />`
        }
        <${GroupRoomStrip} />
        ${singleChat && html`<${LinkedSessions} />`}
        <${SessionBody} state=${state} panes=${panes} />`;
}

function App() {
    const state = store.state;
    const placed = state.me ? replacementPane(state) : null;
    const panes = usePaneLayout(state);

    useEffect(() => {
        document.title = state.view.conversation?.title
            ? `${state.view.conversation.title} · Nadi`
            : "Nadi";
    }, [state.view.conversation?.title]);

    if (state.me === undefined) {
        return html`
            <${Boot} caption=${bootCaption(state)} /><${Notices} />
        `;
    }

    if (state.me === null) {
        return html`<${SignIn} /><${Notices} />`;
    }

    const { conversationId, profileDraft } = state;
    const inConversation = conversationId !== null;
    const rail = prefs().sidebar === "rail";
    // A draft takes the same pane, but mounts neither the transcript nor the session composer.
    const draft = !placed && profileDraft;
    const session = !placed && routeTarget(state) !== null;
    const multiPane = session && panes.rootNode;
    const home = !placed && !session && !draft;
    const browsing =
        inConversation && !placed && state.browserOpen && browserAvailable() && !state.missing;
    const filing = !placed && filesShown(state);
    const looking = !placed && state.lookPanel !== null && !browsing && !filing;
    const people = !placed && !browsing && !filing && !looking && peopleDocked(state);
    const peeking = !placed && peeksWanted(state);
    const tiles = peeking ? peekTiles(state) : [];
    // The column takes the place beside the conversation when Browser, Files, Look and People leave it free; otherwise a strip,
    // which only shows when there are tiles.
    const peekColumn = peeking && PEEK_WIDE.matches && !browsing && !filing && !looking && !people;

    return html`<div
        class=${`layout ${home ? "home" : ""} ${multiPane ? "multi-pane" : ""} ${browsing ? "browsing" : ""} ${browsing && state.browserPage ? "browser-page" : ""} ${filing ? "filing" : ""} ${looking ? "looking" : ""}`}
        data-part="app"
    >
        <aside class="sidebar window" data-part="sidebar">
            <div class="sidebar-clip">
                <${RailNav} foldable=${true} folded=${rail} />
                ${!rail && html`<${SessionList} />`}
            </div>
            ${!rail && html`<${ResizeHandle} />`}
        </aside>
        <div class=${`pane window ${placed ? "boarded" : ""}`} data-part="pane">
            ${placed}
            ${draft && html`<${ProfileDraft} key=${draft.anchor} view=${draft} />`}
            ${
                session &&
                html`<${SessionShell}
                    state=${state}
                    panes=${panes}
                    peeking=${peeking}
                    tiles=${tiles}
                    peekColumn=${peekColumn}
                />`
            }
            ${
                home &&
                html`<div class="home-list" data-part="home-list">
                    <${RailNav} />
                    <${SessionList} />
                </div>
                <${Splash} />`
            }
        </div>
        ${
            inConversation &&
            html`<${PeekHost}
                shown=${peekColumn}
                tiles=${tiles}
                replaced=${browsing || filing || looking || people}
                agentTile=${AgentTile}
            />`
        }
        <${PanelHost}
            key=${`browser:${state.conversationId}`}
            shown=${browsing}
            panel=${BrowserPanel}
        />
        <${PanelHost} key=${`files:${state.conversationId}`} shown=${filing} panel=${FilesPanel} />
        <${PanelHost}
            key=${`look:${state.lookPanel?.kind ?? ""}:${state.lookPanel?.id ?? ""}`}
            shown=${looking}
            panel=${LookPanel}
        />
        ${inConversation && html`<${PeopleHost} shown=${people} replaced=${browsing || filing || looking} />`}
        <${Drawer} />
        ${state.settings && html`<${Settings} />`}
        <${Sheets} />
        ${isUnrestrictedOwner(state.me) && state.onboarding?.open && html`<${OnboardingHost} />`}
        <${LauncherHost} />
        <${Notices} />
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

    // By the window's part name, as themes know it: `sidebar`, `peeks`, `people-panel`, `browser-panel`, `files-panel`, `look-panel`.
    const name =
        ["sidebar", "peeks", "people-panel", "browser-panel", "files-panel", "look-panel"].find(
            (each) => win.matches(`[data-part~="${each}"]`),
        ) ?? "pane";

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

    // Esc closes the Files tile or the Browser panel where it covers the conversation, as back does. What is inside
    // takes it first: a file open over the tree, the page in the panel, a field.
    const cover =
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !store.state.sheet &&
        !store.state.launcher &&
        !store.state.drawer &&
        document.querySelector(
            '.layout > [aria-modal="true"]:is(.files-tile, .browser):not(.leaving)',
        );

    if (cover) {
        event.preventDefault();

        if (cover.classList.contains("files-tile")) {
            setFilesOpen(false);
        } else {
            setBrowserOpen(false);
        }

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
let escapeArmed = null;
const ESCAPE_TWICE_MS = 1500;

function clearEscape() {
    const armed = escapeArmed;

    escapeArmed = null;

    if (armed) {
        dismiss(armed.notice);
    }
}

store.subscribe(({ conversationId }) => {
    if (escapeArmed && escapeArmed.id !== conversationId) {
        clearEscape();
    }
});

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

    // The subagents board or an extension's page in the conversation's place (or the home screen's): right goes back,
    // as its × does.
    if (where === "board") {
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

    if (where === "files") {
        return { right: { path: iconPath("back"), label: "Back", run: goBack } };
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

function bootCaption({ connection, notices }) {
    return connection === "closed" || notices.some((notice) => notice.level === "error")
        ? "waiting for the server"
        : "starting";
}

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

const root = document.getElementById("app");
let queued = false;

store.subscribe(() => {
    if (queued) {
        return;
    }

    queued = true;
    queueMicrotask(() => {
        queued = false;
        render(html`<${App} />`, root);
    });
});
render(html`<${App} />`, root);

// A notification's link can ask for the chat (`/s/12?chat=1`) or a Group (`/?group=<id>`).
const startupParams = new URLSearchParams(location.search);

if (startupParams.has("chat")) {
    replaceAddress(location.pathname);
    openSheet({ type: "chat" });
}

// The worker shows notifications and receives what other apps share; it needs a secure page (https or localhost).
registerWorker();
store.subscribe(updateBadge);
initOnboarding();
store.subscribe(checkStarterUpdates);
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
