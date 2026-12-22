// The open sheet: which component shows it. The sheets themselves load lazily on first open so boot stays light.
import { ExtensionSheet, onExtensionsGone } from "./extension-ui.js";
import { ArtifactPanel } from "../sessions/settings/viewers.js";
import { ArtifactsSheet } from "../sessions/settings/shelf.js";
import { ModelPicker } from "../models/model.js";
import { ProfileSessionsSheet } from "../sessions/settings/profile-sessions.js";
import { RenameSheet } from "../sessions/settings/rename.js";
import { addLayer, goBack, removeLayer } from "../shell/back.js";
import { lazyView } from "../shell/lazy.js";
import { actions, closeSheet, store } from "../sessions/stream/store.js";
import { Boundary, html, SheetBack, SheetInfo, usePresence } from "../shell/ui.js";

const galleryAvailable = () =>
    store.state.me?.role === "owner" &&
    store.state.server?.extensions?.includes("pocket-gallery") === true;
const piSessionsAvailable = () => store.state.me?.role === "owner";

// Literal dynamic import() specifiers let assets.ts version every lazy sheet in the import map.
const ChatSheet = lazyView(
    () => import("../sessions/transcript/chat.js"),
    (mod) => mod.ChatSheet,
);
const NotificationsSheet = lazyView(
    () => import("../triggers/notify-sheet.js"),
    (mod) => mod.NotificationsSheet,
);
const ShareSheet = lazyView(
    () => import("../triggers/share.js"),
    (mod) => mod.ShareSheet,
);
const AppearanceSheet = lazyView(
    () => import("../appearance/appearance.js"),
    (mod) => mod.AppearanceSheet,
);
const BackgroundSheet = lazyView(
    () => import("../triggers/settings/background.js"),
    (mod) => mod.BackgroundSheet,
);
const BotSheet = lazyView(
    () => import("../bots/settings/bot.js"),
    (mod) => mod.BotSheet,
);
const BranchPicker = lazyView(
    () => import("../sessions/settings/branch.js"),
    (mod) => mod.BranchPicker,
);
const ExtensionsSheet = lazyView(
    () => import("./settings/extensions.js"),
    (mod) => mod.ExtensionsSheet,
);
const FileSheet = lazyView(
    () => import("../files/actions/file.js"),
    (mod) => mod.FileSheet,
);
const FindSheet = lazyView(
    () => import("../sessions/context/find.js"),
    (mod) => mod.FindSheet,
);
const GalleryEntrySheet = lazyView(
    () => import("./settings/gallery.js"),
    (mod) => mod.GalleryEntrySheet,
);
const GalleryShareSheet = lazyView(
    () => import("./settings/gallery.js"),
    (mod) => mod.GalleryShareSheet,
);
const GallerySheet = lazyView(
    () => import("./settings/gallery.js"),
    (mod) => mod.GallerySheet,
);
const GallerySourceSheet = lazyView(
    () => import("./settings/gallery.js"),
    (mod) => mod.GallerySourceSheet,
);
const GalleryUpdateSheet = lazyView(
    () => import("./settings/gallery.js"),
    (mod) => mod.GalleryUpdateSheet,
);
const CwdSheet = lazyView(
    () => import("../files/actions/folder.js"),
    (mod) => mod.CwdSheet,
);
const MemorySheet = lazyView(
    () => import("../sessions/context/memory.js"),
    (mod) => mod.MemorySheet,
);
const MeSheet = lazyView(
    () => import("../shell/sheets/me.js"),
    (mod) => mod.MeSheet,
);
const AccountSheet = lazyView(
    () => import("../shell/sheets/menu.js"),
    (mod) => mod.AccountSheet,
);
const MenuSheet = lazyView(
    () => import("../shell/sheets/menu.js"),
    (mod) => mod.MenuSheet,
);
const PlacesSheet = lazyView(
    () => import("../shell/sheets/menu.js"),
    (mod) => mod.PlacesSheet,
);
const MessageSheet = lazyView(
    () => import("../bots/settings/message.js"),
    (mod) => mod.MessageSheet,
);
const InviteSheet = lazyView(
    () => import("../shell/sheets/people.js"),
    (mod) => mod.InviteSheet,
);
const PeopleSheet = lazyView(
    () => import("../shell/sheets/people.js"),
    (mod) => mod.PeopleSheet,
);
const AuthDialog = lazyView(
    () => import("../models/providers.js"),
    (mod) => mod.AuthDialog,
);
const ProvidersSheet = lazyView(
    () => import("../models/providers.js"),
    (mod) => mod.ProvidersSheet,
);
const HooksSheet = lazyView(
    () => import("../triggers/settings/hooks.js"),
    (mod) => mod.HooksSheet,
);
const SchedulesSheet = lazyView(
    () => import("../triggers/settings/schedules.js"),
    (mod) => mod.SchedulesSheet,
);
const SessionSheet = lazyView(
    () => import("../sessions/settings/session.js"),
    (mod) => mod.SessionSheet,
);
const ShortcutsSheet = lazyView(
    () => import("../shell/sheets/shortcuts.js"),
    (mod) => mod.ShortcutsSheet,
);
const SpendSheet = lazyView(
    () => import("../models/spend.js"),
    (mod) => mod.SpendSheet,
);
const TextSheet = lazyView(
    () => import("../shell/sheets/text.js"),
    (mod) => mod.TextSheet,
);
const ImageViewer = lazyView(
    () => import("../sessions/settings/viewers.js"),
    (mod) => mod.ImageViewer,
);
const PiSessionSheet = lazyView(
    () => import("../sessions/settings/pi-sessions.js"),
    (mod) => mod.PiSessionSheet,
);
const PiSessionsSheet = lazyView(
    () => import("../sessions/settings/pi-sessions.js"),
    (mod) => mod.PiSessionsSheet,
);
const WorktreeSheet = lazyView(
    () => import("../files/actions/worktree.js"),
    (mod) => mod.WorktreeSheet,
);
const TrustSheet = lazyView(
    () => import("../access/trust.js"),
    (mod) => mod.TrustSheet,
);

// ─── Back ─────────────────────────────────────────────────────────────────────────

/** What tells sheets apart: the same one changing (its query, say) stays one step back. */
const sheetKey = (sheet) =>
    JSON.stringify([sheet.type, sheet.roomId ?? sheet.sourceSessionId, sheet.entryId ?? sheet.id]);

/**
 * The sheets opened one from another, oldest first (the menu, then the model picker it opened): each is a step back,
 * so back from one shows the sheet before it. `{ key, sheet, layer }`.
 */
const trail = [];
/** The conversation the trail's sheets were opened in: another one (a notice's link, with its sheet) starts afresh. */
let trailIn = store.state.conversationId;

store.subscribe(({ sheet, conversationId }) => {
    const previous = trail.at(-1)?.sheet;
    const replacesViewer = sheet?.type === "chat" && trail.some((step) => step.sheet.shelfReturn);

    if (
        !sheet ||
        conversationId !== trailIn ||
        replacesViewer ||
        (sheet.shelfReturn && previous !== sheet)
    ) {
        trailIn = conversationId;

        for (const step of trail.splice(0)) {
            removeLayer(step.layer);
        }
    }

    if (!sheet) {
        return;
    }

    const key = sheetKey(sheet);
    const at = trail.findIndex((step) => step.key === key);

    // The same sheet, or one opened before it, shown again: the steps after it are gone.
    if (at !== -1) {
        for (const step of trail.splice(at + 1)) {
            removeLayer(step.layer);
        }

        trail[at].sheet = sheet;

        return;
    }

    const step = { key, sheet, layer: null };

    step.layer = addLayer(() => {
        const index = trail.indexOf(step);

        if (index !== -1) {
            trail.splice(index);
        }

        store.set({ sheet: trail.at(-1)?.sheet ?? null });
    });
    trail.push(step);
});

// A module turned off: its sheets under the one open come out of the trail, with their steps back, so back never shows
// one of a module that is gone. Its sheet that is open closes (`extension-ui.js`), and the whole trail with it.
onExtensionsGone((gone) => {
    const went = trail.filter((each) => each.sheet.type === "ext" && gone(each.sheet.module));

    for (const step of went) {
        trail.splice(trail.indexOf(step), 1);
        removeLayer(step.layer);
    }
});

// ─── Focus ────────────────────────────────────────────────────────────────────────

/** What had focus when a sheet opened over the app: it has it again when the last sheet closes. */
let opener = null;
/** What last had focus outside the sheets and the launcher: a sheet the launcher opens goes back there. */
let lastFocus = null;

addEventListener("focusin", (event) => {
    if (!event.target.closest?.(".sheet-host, .launcher-overlay")) {
        lastFocus = event.target;
    }
});

store.subscribe(({ sheet, launcher }) => {
    if (sheet && !opener) {
        const active = document.activeElement;

        opener = active?.closest(".launcher-overlay") ? lastFocus : active;
    } else if (!sheet && opener) {
        const back = opener;
        const active = document.activeElement;

        opener = null;

        // Unless something else took focus meanwhile (a session the sheet opened), or a phone's keyboard would pop up.
        if (
            (active === null || active === document.body || active.closest(".sheet-host")) &&
            !launcher &&
            back.isConnected &&
            !back.closest(".sheet-host") &&
            !(
                matchMedia("(pointer: coarse)").matches &&
                back.matches("input, textarea, [contenteditable]")
            )
        ) {
            back.focus({ preventScroll: true });
        }
    }
});

/**
 * The open sheet, if any. A sheet that closes stays a moment longer, marked as leaving, so it can animate out; one sheet
 * replacing another swaps at once.
 */
export function Sheets() {
    const [sheet, leaving] = usePresence(store.state.sheet, 200);
    // Providers and first-run setup show a sign-in in place: one over them would cover it.
    const inPlace =
        sheet?.type === "providers" ||
        store.state.settings?.page === "providers" ||
        store.state.onboarding?.open === true;
    const auth = store.state.auth && !inPlace ? html`<${AuthDialog} />` : null;

    if (!sheet || (leaving && sheet.shelfReturn)) {
        return auth;
    }

    const key = sheetKey(sheet);
    const step = trail.at(-1);

    const guardBack = (canClose) => {
        if (step?.key === sheetKey(sheet)) {
            step.layer.canClose = canClose;
        }
    };

    return html`<div class=${`sheet-host ${leaving ? "leaving" : ""}`} inert=${leaving}>
        <${SheetBack.Provider} value=${trail.length > 1 ? goBack : null}>
            <${SheetInfo.Provider} value=${{ type: sheet.type, closing: Boolean(leaving), guardBack }}>
                <${Boundary} key=${key} reset=${sheet}>${sheetBody(sheet)}<//>
            <//>
        <//>
    </div>
    ${auth}`;
}

// Both bot sheets only need the descriptor supplied by the roster or settings.
const noSheet = () => null;
const botSheets = new Map([
    ["bot", (sheet) => html`<${BotSheet} id=${sheet.id} initialTab=${sheet.tab} />`],
    [
        "profile-sessions",
        (sheet) => html`<${ProfileSessionsSheet} profileId=${sheet.id} name=${sheet.name} />`,
    ],
]);

export function sheetBody(sheet) {
    const { view, me } = store.state;
    let body = (botSheets.get(sheet.type) ?? noSheet)(sheet);

    switch (sheet.type) {
        case "appearance":
            body = html`<${AppearanceSheet} />`;
            break;
        case "shortcuts":
            body = html`<${ShortcutsSheet} />`;
            break;
        case "model":
            body = html`<${ModelPicker} forDefault=${sheet.forDefault === true} />`;
            break;
        case "branch":
            body = view.conversation ? html`<${BranchPicker} />` : null;
            break;
        case "cwd":
            body = html`<${CwdSheet} mode=${sheet.mode} />`;
            break;
        case "artifacts":
            body = html`<${ArtifactsSheet} artifacts=${sheet.artifacts} title=${sheet.title} />`;
            break;
        case "viewer":
            body = sheet.target ? html`<${ArtifactPanel} sheet=${sheet} />` : null;
            break;
        case "providers":
            body = html`<${ProvidersSheet} />`;
            break;
        case "extensions":
            body = html`<${ExtensionsSheet} />`;
            break;
        case "gallery":
            body = galleryAvailable() ? html`<${GallerySheet} />` : null;
            break;
        case "gallery-entry":
            body = galleryAvailable()
                ? html`<${GalleryEntrySheet} key=${sheet.id} name=${sheet.id} />`
                : null;
            break;
        case "gallery-source":
            body = galleryAvailable()
                ? html`<${GallerySourceSheet} key=${sheet.id} name=${sheet.id} />`
                : null;
            break;
        case "gallery-update":
            body = galleryAvailable()
                ? html`<${GalleryUpdateSheet} key=${sheet.id} name=${sheet.id} />`
                : null;
            break;
        case "gallery-share":
            body = galleryAvailable()
                ? html`<${GalleryShareSheet}
                      key=${sheet.id}
                      file=${sheet.id}
                      theme=${sheet.theme === true}
                  />`
                : null;
            break;
        // A sheet an extension's browser module added (`extension-ui.js`).
        case "ext":
            body = html`<${ExtensionSheet} sheet=${sheet} />`;
            break;
        case "image":
            body = html`<${ImageViewer} src=${sheet.src} alt=${sheet.alt} />`;
            break;
        case "invite":
            body = html`<${InviteSheet} session=${sheet.session ?? null} />`;
            break;
        case "people":
            body = html`<${PeopleSheet} />`;
            break;
        case "notifications":
            body = html`<${NotificationsSheet} />`;
            break;
        case "menu":
            body = html`<${MenuSheet} />`;
            break;
        case "account":
            body = html`<${AccountSheet} />`;
            break;
        case "session":
            body = store.state.sessions.some((each) => each.id === sheet.id)
                ? html`<${SessionSheet} id=${sheet.id} />`
                : null;
            break;
        case "places":
            body = view.conversation ? html`<${PlacesSheet} />` : null;
            break;
        case "chat":
            body = view.conversation ? html`<${ChatSheet} />` : null;
            break;

        case "rename": {
            const targetId = sheet.id ?? view.conversation?.id;
            const target =
                store.state.sessions.find((each) => each.id === targetId) ??
                (view.conversation?.id === targetId ? view.conversation : null);

            body =
                targetId !== undefined
                    ? html`<${RenameSheet} targetId=${targetId} session=${target} />`
                    : null;
            break;
        }

        case "worktree":
            body = html`<${WorktreeSheet} />`;
            break;
        case "trust":
            body = view.conversation ? html`<${TrustSheet} />` : null;
            break;
        case "pi-sessions":
            body = piSessionsAvailable() ? html`<${PiSessionsSheet} />` : null;
            break;
        case "pi-session":
            body = piSessionsAvailable()
                ? html`<${PiSessionSheet} key=${sheet.id} path=${sheet.id} />`
                : null;
            break;
        case "file":
            body =
                sheet.sourceSessionId !== undefined || view.conversation
                    ? html`<${FileSheet}
                      sourceSessionId=${sheet.sourceSessionId}
                      path=${sheet.id}
                      line=${sheet.line}
                      refresh=${sheet.n}
                  />`
                    : null;
            break;
        case "find":
            body = view.conversation
                ? html`<${FindSheet} key=${view.conversation.id} initial=${sheet.query ?? ""} />`
                : null;
            break;
        case "spend":
            body = html`<${SpendSheet} />`;
            break;
        case "schedules":
            body = view.conversation ? html`<${SchedulesSheet} />` : null;
            break;
        case "background":
            body = view.conversation
                ? html`<${BackgroundSheet}
                      key=${`${view.conversation.id}:${sheet.task ?? ""}`}
                      task=${sheet.task}
                  />`
                : null;
            break;
        case "hooks":
            body = html`<${HooksSheet} />`;
            break;
        case "memory":
            body = html`<${MemorySheet}
                draft=${sheet.draft ?? ""}
                conversationId=${sheet.conversationId}
                pendingOnly=${sheet.pendingOnly === true}
            />`;
            break;
        case "share":
            body = html`<${ShareSheet} share=${sheet.share} />`;
            break;
        case "message":
            body = view.conversation
                ? html`<${MessageSheet} key=${sheet.entryId} entryId=${sheet.entryId} />`
                : null;
            break;
        case "reset":
            body = html`<${TextSheet}
                title="New context"
                hint="Pi starts fresh: it no longer sees the messages so far, though everyone here still does."
                label="Handoff note (optional)"
                placeholder="e.g. We fixed the login bug; next is the signup form."
                multiline=${true}
                button="Start a new context"
                submit=${(value) => actions.reset(value)}
            />`;
            break;
        case "instructions":
            body = html`<${TextSheet}
                title="Instructions for Pi"
                hint="Pi gets these with every message in this session, after its own instructions. Everyone here can see them. Leave empty for none."
                label="Instructions"
                initial=${view.agent?.instructions ?? ""}
                placeholder="e.g. Use pnpm, not npm. Ask before adding dependencies."
                multiline=${true}
                submit=${(value) => actions.setInstructions(value)}
            />`;
            break;
        case "compact":
            body = html`<${TextSheet}
                title="Compact context"
                label="What should the summary keep? (optional)"
                placeholder="e.g. the failing test names"
                multiline=${true}
                button="Compact"
                submit=${(value) => actions.compact(value)}
            />`;
            break;
        case "name":
            body = html`<${MeSheet} />`;
            break;
    }

    return body;
}
