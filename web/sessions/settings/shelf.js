// Sessions follow the focused stream. Bot Home reuses the same ShelfPanel scoped to the bot.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
    sessionCardPresence,
    SessionCardsSlot,
    sessionCardsSpec,
} from "../../extensions/extension-ui.js";
import { isUnrestrictedOwner } from "../../onboarding/state.js";
import { useBack } from "../../shell/back.js";
import { Tabs, tabPanelId } from "../../shell/controls.js";
import { Splitter } from "../../shell/splitter.js";
import { html, Icon, Loader, Sheet, timeAgo } from "../../shell/ui.js";
import { sessionKind } from "../list/session-kind.js";
import {
    api,
    closeSheet,
    getSessionIndex,
    navigate,
    openSheet,
    openShelf,
    panelsBeside,
    setShelfOpen,
    store,
    uiOf,
} from "../stream/store.js";
import { NotesTab, PinsTab, scheduleEntryJump } from "./shelf-tabs.js";
import { ArtifactGrid } from "./viewers.js";

const tabs = [
    { id: "cards", label: "Cards" },
    { id: "artifacts", label: "Artifacts" },
    { id: "pins", label: "Pins" },
    { id: "notes", label: "Notes" },
];

const ARTIFACT_TYPES = [
    ["all", "All"],
    ["html", "HTML"],
    ["markdown", "MD"],
    ["svg", "SVG"],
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

function readBotActiveCards(botId) {
    try {
        return sessionCardsSpec()?.botActiveCount?.(botId) ?? null;
    } catch {
        return null;
    }
}

export function BotShelfButton({ anchor, bot, retired = false }) {
    const owner = isUnrestrictedOwner();
    const { extensionsRev, shelfOpen, profileDraft, conversationId } = store.state;
    const [count, setCount] = useState(() => (bot ? readBotActiveCards(bot.id) : null));

    useEffect(() => {
        if (!owner || !bot || retired) {
            return undefined;
        }

        const sync = () => setCount(readBotActiveCards(bot.id));

        sync();

        try {
            return sessionCardsSpec()?.subscribeCount?.(sync) ?? undefined;
        } catch {
            return undefined;
        }
    }, [owner, bot?.id, retired, extensionsRev]);

    if (!owner || !bot || retired) {
        return null;
    }

    const shelving = shelfOpen && conversationId === null && profileDraft?.anchor === anchor;
    const label = count !== null && count > 0 ? `Bot shelf, ${count} active cards` : "Bot shelf";

    return html`<button
        type="button"
        class=${`icon-button badge-host ${shelving ? "on" : ""}`}
        aria-label=${label}
        aria-pressed=${shelving}
        title="Bot shelf"
        onClick=${() => (shelving ? setShelfOpen(false) : openShelf({ botAnchor: anchor }))}
    >
        <${Icon} name="shelf" size=${18} />
        ${count !== null && count > 0 && html`<span class="badge">${count > 99 ? "99+" : count}</span>`}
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

function initialBotTab() {
    const { botShelfTab } = store.state;

    return tabs.some(({ id }) => id === botShelfTab) ? botShelfTab : "cards";
}

function pickBotTab(botShelfTab) {
    sessionStorage.setItem("nadi.botShelfTab", botShelfTab);
    store.set({ botShelfTab });
}

function sourceTagLabel(item, sessionIndex) {
    const live = sessionIndex.get(item.conversationId);
    const kind = live ? sessionKind(live).kind : null;

    if (kind === "infinite") {
        return "Infinite";
    }

    if (kind?.startsWith("routine-")) {
        return "Routine";
    }

    if (kind === "delegation") {
        return "Delegation";
    }

    if (item.archived) {
        return item.sessionTitle === "Pulse" ? "Pulse" : "Archived";
    }

    return null;
}

function sourceTagFor(item, sessionIndex) {
    const tag = sourceTagLabel(item, sessionIndex);

    return html`<span class="shelf-source">
        <span class="shelf-source-title">${item.sessionTitle}</span>
        ${tag && html`<span class="shelf-source-pill">${tag}</span>`}
    </span>`;
}

function ShelfSearch({ label, value, onInput }) {
    return html`<input
        type="search"
        class="bot-shelf-search"
        placeholder=${`${label}…`}
        aria-label=${label}
        value=${value}
        onInput=${(event) => onInput(event.currentTarget.value)}
    />`;
}

function useBotShelfData(anchor, needed) {
    const [state, setState] = useState({ status: "idle", data: null, error: "" });
    const [reloadTick, setReloadTick] = useState(0);
    const seqRef = useRef(0);

    useEffect(() => setState({ status: "idle", data: null, error: "" }), [anchor]);
    useEffect(() => {
        if (!needed) {
            return undefined;
        }

        const seq = ++seqRef.current;
        const controller = new AbortController();

        setState((prev) => ({
            status: prev.data ? "ready" : "loading",
            data: prev.data,
            error: "",
        }));
        api(`bot-home/${anchor}/shelf`, undefined, { signal: controller.signal }).then(
            (data) => {
                if (seqRef.current === seq && !controller.signal.aborted) {
                    setState({ status: "ready", data, error: "" });
                }
            },
            (err) => {
                if (seqRef.current === seq && !controller.signal.aborted) {
                    setState((prev) => ({
                        status: "error",
                        data: prev.data,
                        error: err?.message ?? "Could not load bot shelf.",
                    }));
                }
            },
        );

        return () => controller.abort();
    }, [anchor, needed, reloadTick]);

    return {
        ...state,
        refresh: () => setReloadTick((n) => n + 1),
        setAnchorNotes: (anchorNotes) =>
            setState((prev) =>
                prev.data ? { ...prev, data: { ...prev.data, anchorNotes } } : prev,
            ),
    };
}

function BotShelfArtifacts({ artifacts, sessionIndex }) {
    const [query, setQuery] = useState("");
    const [typeFilter, setTypeFilter] = useState("all");
    const needle = query.trim().toLowerCase();
    const shown = artifacts.filter(
        (item) =>
            (typeFilter === "all" || item.type === typeFilter) &&
            (!needle ||
                `${item.title} ${item.id} ${item.sessionTitle}`.toLowerCase().includes(needle)),
    );

    return html`<div class="bot-shelf-section">
        <div class="bot-shelf-controls">
            <${ShelfSearch} label="Filter artifacts" value=${query} onInput=${setQuery} />
            <div class="bot-shelf-chips" role="group" aria-label="Filter artifact type">
                ${ARTIFACT_TYPES.map(
                    ([id, label]) => html`<button
                        key=${id}
                        type="button"
                        class=${`chip pick ${typeFilter === id ? "on" : ""}`}
                        aria-pressed=${typeFilter === id}
                        onClick=${() => setTypeFilter(id)}
                    >${label}</button>`,
                )}
            </div>
        </div>
        <${ArtifactGrid}
            artifacts=${shown}
            latestOnly=${true}
            onOpenSession=${(cid) => navigate(cid)}
            sourceOf=${(item) => sourceTagFor(item, sessionIndex)}
            emptyText=${artifacts.length === 0 ? "No artifacts from this bot yet." : "No matching artifacts."}
        />
    </div>`;
}

function BotShelfPins({ pins, sessionIndex }) {
    const [query, setQuery] = useState("");
    const needle = query.trim().toLowerCase();
    const shown = pins.filter(
        (pin) =>
            !needle ||
            `${pin.text} ${pin.author} ${pin.sessionTitle}`.toLowerCase().includes(needle),
    );

    const onPickPin = (pin) => {
        if (pin.chatId) {
            navigate(pin.conversationId, { sheet: { type: "chat", highlight: pin.chatId } });
        } else if (pin.entryId !== undefined) {
            scheduleEntryJump(pin.conversationId, pin.entryId);
        } else {
            navigate(pin.conversationId);
        }
    };

    return html`<div class="bot-shelf-section">
        <${ShelfSearch} label="Filter pins" value=${query} onInput=${setQuery} />
        <${PinsTab}
            items=${shown}
            onPickPin=${onPickPin}
            sourceOf=${(pin) => sourceTagFor(pin, sessionIndex)}
            emptyText=${pins.length === 0 ? "No pinned messages for this bot yet." : "No matching pins."}
        />
    </div>`;
}

function OtherSessionNotes({ sessionNotes, sessionIndex }) {
    const [query, setQuery] = useState("");
    const [expanded, setExpanded] = useState(() => new Set());
    const needle = query.trim().toLowerCase();
    const shown = sessionNotes.filter(
        (item) => !needle || `${item.sessionTitle} ${item.text}`.toLowerCase().includes(needle),
    );
    const toggleExpand = (cid) =>
        setExpanded((prev) => {
            const next = new Set(prev);

            if (next.has(cid)) {
                next.delete(cid);
            } else {
                next.add(cid);
            }

            return next;
        });

    if (sessionNotes.length === 0) {
        return null;
    }

    return html`<div class="bot-shelf-other-notes">
        <span class="label">Other sessions (${sessionNotes.length})</span>
        <${ShelfSearch} label="Filter session notes" value=${query} onInput=${setQuery} />
        ${
            shown.length === 0
                ? html`<p class="muted small">No matching session notes.</p>`
                : html`<div class="pin-list">
                      ${shown.map((item) => {
                          const open = expanded.has(item.conversationId);

                          return html`<article class="pin bot-note-item" key=${item.conversationId}>
                              <div class="pin-main">
                                  <div class="pin-meta">
                                      ${sourceTagFor(item, sessionIndex)}
                                      ${item.at && html`<span class="muted">${timeAgo(item.at)}</span>`}
                                  </div>
                                  <div class=${`pin-text ${open ? "expanded" : "clamped"}`}>${item.text}</div>
                                  <div class="bot-note-actions">
                                      <button type="button" class="text-action" onClick=${() => toggleExpand(item.conversationId)}>
                                          ${open ? "Show less" : "Show more"}
                                      </button>
                                      <button type="button" class="text-action" onClick=${() => navigate(item.conversationId, { shelf: "notes" })}>
                                          Open in session
                                      </button>
                                  </div>
                              </div>
                          </article>`;
                      })}
                  </div>`
        }
    </div>`;
}

function BotShelfNotes({
    anchor,
    anchorNotes,
    sessionNotes,
    sessionIndex,
    onAnchorSaved,
    onRefresh,
}) {
    const saveAnchorNotes = async (text, rev) => {
        try {
            const saved = await api(`c/${anchor}/notes`, { text, rev });

            onAnchorSaved(saved);

            return saved;
        } catch (error) {
            if (error?.status === 409) {
                onRefresh();
            }

            throw error;
        }
    };

    return html`<div class="bot-shelf-section">
        <${NotesTab}
            key=${anchor}
            roomId=${anchor}
            notes=${anchorNotes}
            onSave=${saveAnchorNotes}
            showSend=${false}
            hint="Bot notes (stored on this bot's Infinite session). Shared across Bot Home and Infinite session."
        />
        <${OtherSessionNotes} sessionNotes=${sessionNotes} sessionIndex=${sessionIndex} />
    </div>`;
}

function ShelfFrame({ title, label, tabList, current, onPick, children }) {
    return html`<header class="panel-tabs" data-part="panel-tabs">
        <h2>${title}</h2>
        <button
            type="button"
            class="icon-button panel-close"
            aria-label="Close"
            onClick=${() => setShelfOpen(false)}
        >
            <${Icon} name="close" size=${18} />
        </button>
    </header>
    <${Tabs} label=${label} prefix="shelf" tabs=${tabList} current=${current} onPick=${onPick} />
    <div
        class="field shelf-panel"
        role="tabpanel"
        id=${tabPanelId("shelf")}
        aria-labelledby=${`shelf-tab-${current}`}
    >
        ${children}
    </div>`;
}

function BotShelf({ anchor, leaving }) {
    const anchorSession = store.state.sessions.find(({ id, bot }) => id === anchor && bot);
    const bot = anchorSession?.bot;
    const current = initialBotTab();
    const shelfData = useBotShelfData(anchor, current !== "cards");
    const { sessionsById: sessionIndex } = getSessionIndex();

    useLayoutEffect(() => {
        if (!leaving && store.state.botShelfTab !== current) {
            store.set({ botShelfTab: current });
        }
    }, [current, leaving]);

    if (!bot || anchorSession?.botRetired) {
        return null;
    }

    const errorBanner =
        shelfData.status === "error" &&
        html`<div class="error-box small" role="alert">
            <span>${shelfData.error}</span>
            <button type="button" class="link small" onClick=${shelfData.refresh}>Retry</button>
        </div>`;

    const body = () => {
        if (current === "cards") {
            return html`<${SessionCardsSlot} botId=${bot.id} fallback=${html`<p class="muted">Radar cards are unavailable.</p>`} />`;
        }

        if (!shelfData.data) {
            return errorBanner || html`<${Loader} label="Loading bot shelf" />`;
        }

        let tabView;

        if (current === "artifacts") {
            tabView = html`<${BotShelfArtifacts} artifacts=${shelfData.data.artifacts} sessionIndex=${sessionIndex} />`;
        } else if (current === "pins") {
            tabView = html`<${BotShelfPins} pins=${shelfData.data.pins} sessionIndex=${sessionIndex} />`;
        } else {
            tabView = html`<${BotShelfNotes}
                anchor=${anchor}
                anchorNotes=${shelfData.data.anchorNotes}
                sessionNotes=${shelfData.data.sessionNotes}
                sessionIndex=${sessionIndex}
                onAnchorSaved=${shelfData.setAnchorNotes}
                onRefresh=${shelfData.refresh}
            />`;
        }

        return html`${errorBanner}${tabView}`;
    };

    return html`<${ShelfFrame}
        title=${`${bot.name} shelf`}
        label="Bot shelf"
        tabList=${tabs}
        current=${current}
        onPick=${pickBotTab}
    >
        ${body()}
    <//>`;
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

    return html`<${ShelfFrame}
        title="Session shelf"
        label="Session shelf"
        tabList=${owner ? tabs : tabs.slice(1)}
        current=${current}
        onPick=${pickTab}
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
    <//>`;
}

export function ShelfPanel({ leaving = false }) {
    const roomId = store.state.conversationId;
    const draftAnchor = roomId === null ? (store.state.profileDraft?.anchor ?? null) : null;
    const isBot = roomId === null && draftAnchor !== null;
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
        aria-label=${isBot ? "Bot shelf" : "Session shelf"}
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
        ${
            isBot
                ? html`<${BotShelf} key=${`bot:${draftAnchor}`} anchor=${draftAnchor} leaving=${leaving} />`
                : html`<${SessionShelf} key=${roomId} roomId=${roomId} leaving=${leaving} />`
        }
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
