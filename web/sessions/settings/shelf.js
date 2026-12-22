// Sessions follow the focused stream. Only Group postings have their own artifact sheet.
import { useLayoutEffect } from "preact/hooks";
import { sessionCardPresence, SessionCardsSlot } from "../../extensions/extension-ui.js";
import { isUnrestrictedOwner } from "../../onboarding/state.js";
import { useBack } from "../../shell/back.js";
import { Tabs, tabPanelId } from "../../shell/controls.js";
import { Splitter } from "../../shell/splitter.js";
import { html, Icon, Sheet } from "../../shell/ui.js";
import {
    closeSheet,
    openSheet,
    openShelf,
    panelsBeside,
    setShelfOpen,
    store,
    uiOf,
} from "../stream/store.js";
import { NotesTab, PinsTab } from "../transcript/chat.js";
import { ArtifactGrid } from "./viewers.js";

const tabs = [
    { id: "cards", label: "Cards" },
    { id: "artifacts", label: "Artifacts" },
    { id: "pins", label: "Pins" },
    { id: "notes", label: "Notes" },
];

export function ShelfButton({ roomId }) {
    const { view } = uiOf(roomId);
    const count = (view.artifacts?.length ?? 0) + (view.pins?.length ?? 0);
    const shelving = store.state.shelfOpen && roomId === store.state.conversationId;

    return html`<button
        type="button"
        class=${`icon-button badge-host ${shelving ? "on" : ""}`}
        aria-label="Artifacts"
        aria-pressed=${shelving}
        title="Session shelf"
        onClick=${() => (shelving ? setShelfOpen(false) : openShelf({ roomId }))}
    >
        <${Icon} name="shelf" size=${18} />
        ${count > 0 && html`<span class="badge">${count}</span>`}
    </button>`;
}

function initialTab(roomId, owner, artifacts) {
    const { shelfTab } = store.state;

    if (tabs.some(({ id }) => id === shelfTab)) {
        return !owner && shelfTab === "cards" ? "artifacts" : shelfTab;
    }

    if (!owner) {
        return "artifacts";
    }

    return !artifacts.length || sessionCardPresence(roomId) === "present" ? "cards" : "artifacts";
}

function pickTab(shelfTab) {
    sessionStorage.setItem("nadi.shelfTab", shelfTab);
    store.set({ shelfTab });
}

function SessionShelf({ roomId, leaving }) {
    const { artifacts, conversation } = uiOf(roomId).view;
    const owner = isUnrestrictedOwner();
    const current = initialTab(roomId, owner, artifacts);

    // Keep an automatic choice stable through live updates, without saving it as a preference.
    useLayoutEffect(() => {
        if (!leaving && conversation && store.state.shelfTab !== current) {
            store.set({ shelfTab: current });
        }
    }, [current, conversation, leaving]);

    return html`<header class="panel-tabs" data-part="panel-tabs">
        <h2>Session shelf</h2>
        <button
            type="button"
            class="icon-button panel-close"
            aria-label="Close"
            onClick=${() => setShelfOpen(false)}
        >
            <${Icon} name="close" size=${18} />
        </button>
    </header>
    <${Tabs}
        label="Session shelf"
        prefix="shelf"
        tabs=${owner ? tabs : tabs.slice(1)}
        current=${current}
        onPick=${pickTab}
    />
    <div
        class="field shelf-panel"
        role="tabpanel"
        id=${tabPanelId("shelf")}
        aria-labelledby=${`shelf-tab-${current}`}
    >
        ${
            current === "cards" &&
            html`<${SessionCardsSlot}
                roomId=${roomId}
                fallback=${html`<p class="muted">Radar cards are unavailable.</p>`}
            />`
        }
        ${current === "artifacts" && html`<${ArtifactGrid} artifacts=${artifacts} roomId=${roomId} />`}
        ${
            current === "pins" &&
            html`<${PinsTab}
                roomId=${roomId}
                onShowChat=${(highlight) => openSheet({ type: "chat", highlight })}
            />`
        }
        ${current === "notes" && html`<${NotesTab} roomId=${roomId} />`}
    </div>`;
}

export function ShelfPanel({ leaving = false }) {
    const roomId = store.state.conversationId;
    const beside = panelsBeside();

    useBack(!beside && !leaving, () => setShelfOpen(false));
    useLayoutEffect(() => {
        const root = document.documentElement;
        const width = Number(sessionStorage.getItem("nadi.shelfWidth"));

        if (width >= 320) {
            root.style.setProperty("--shelf-w", `${width}px`);
        }

        return () => {
            if (root.dataset.focus === "shelf-panel") {
                root.dataset.focus = "pane";
            }
        };
    }, [leaving]);

    return html`<section
        class=${`shelf-tile window ${leaving ? "leaving" : ""}`}
        data-part="shelf-panel"
        data-state=${leaving ? "closing" : undefined}
        role=${beside ? undefined : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label="Session shelf"
        tabindex="-1"
        inert=${leaving}
    >
        ${
            beside &&
            html`<${Splitter}
            edge="left"
            label="Resize the shelf"
            variable="--shelf-w"
            min=${320}
            max=${() => innerWidth - 420}
            commit=${(width) => sessionStorage.setItem("nadi.shelfWidth", String(width))}
            reset=${() => {
                sessionStorage.removeItem("nadi.shelfWidth");
                document.documentElement.style.removeProperty("--shelf-w");
            }}
        />`
        }
        <${SessionShelf} key=${roomId} roomId=${roomId} leaving=${leaving} />
    </section>`;
}

export function ArtifactsSheet({ artifacts, title }) {
    if (!Array.isArray(artifacts)) {
        return null;
    }

    return html`<${Sheet} title=${title} onClose=${closeSheet} wide=${true}>
        <${ArtifactGrid} artifacts=${artifacts} />
    <//>`;
}
