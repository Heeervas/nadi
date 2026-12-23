// Generated from src/server/extensions/nadi-radar/index.tsx by scripts/build-tsx.mjs — do not edit directly.
// Radar's browser module: a `radar_card` call shows its card under the call, live from the owner's routes.
import { h } from "preact";
import { useEffect, useState } from "preact/hooks";
import { RadarCardView } from "./blocks.js";
import { actionBody, isInboxQueueCard, openCardArtifact, RadarFeed, SessionCards } from "./feed.js";
import { RefreshControl } from "./refresh.js";
import { RadarWidgetSlot } from "./widget.js";
export const nadiApi = 1;
const RADAR_ICON = "M19.07 4.93a10 10 0 100 14.14M15.54 8.46a5 5 0 100 7.07M12 12l6-6M12 12h.01";
const NOTES = {
    loading: undefined,
    ready: undefined,
    gone: "This card is no longer on the Radar.",
    failed: "Live state is unavailable; this is the card as it was made.",
};
/** Each card drawn now, by id: an event from the server updates them all. */
const shown = new Map();
/** Listeners for every card the server sends, made or changed. */
const everyCard = new Set();

/** Hear each card the server sends (a list such as the Radar's feed); returns how to stop. */
export function subscribeCards(hear) {
    everyCard.add(hear);

    return () => {
        everyCard.delete(hear);
    };
}

function onCardEvent(data, store) {
    const card = data?.card;

    if (card === undefined) {
        return;
    }

    store.apply(card);

    for (const hear of [...(shown.get(card.id) ?? []), ...everyCard]) {
        hear(card);
    }
}

function publishInboxCount(count) {
    if (count === null) {
        delete document.documentElement.dataset.radarInbox;
    } else {
        document.documentElement.dataset.radarInbox = String(count);
    }

    dispatchEvent(new CustomEvent("nadi:radar-inbox", { detail: { count: count ?? 0 } }));
}

function mergeCards(byId, incoming, keep) {
    const ids = new Set(incoming.map((card) => card.id));

    for (const id of [...byId.keys()]) {
        if (!ids.has(id) && !keep.has(id)) {
            byId.delete(id);
        }
    }

    for (const card of incoming) {
        if (isNewer(card, byId.get(card.id), keep.has(card.id))) {
            byId.set(card.id, card);
        }
    }
}

const VISIBLE_COALESCE_MS = 150;
const HELLO_COALESCE_MS = 250;

class CardCollectionStore {
    #nadi;
    #byId = new Map();
    #listeners = new Set();
    #arrived = new Set();
    #status = "loading";
    #error = "";
    #inFlight = false;
    #pendingRefresh = false;
    #seq = 0;
    #dead = false;
    #snapshot = { status: "loading", cards: [], error: "" };
    constructor(nadi) {
        this.#nadi = nadi;
    }
    get = (id) => this.#byId.get(id);
    read = () => this.#snapshot;
    subscribe = (hear) => {
        this.#listeners.add(hear);

        return () => this.#listeners.delete(hear);
    };
    apply = (card) => {
        if (this.#dead) {
            return;
        }

        if (this.#inFlight) {
            this.#arrived.add(card.id);
        }

        if (isNewer(card, this.#byId.get(card.id))) {
            this.#byId.set(card.id, card);
            this.#emit();
        }
    };
    applyLayout = (updates) => {
        for (const { id, ...fields } of updates) {
            const card = this.#byId.get(id);

            if (card) {
                if (this.#inFlight) {
                    this.#arrived.add(id);
                }

                this.#byId.set(id, { ...card, layout: { ...card.layout, ...fields } });
            }
        }

        this.#emit();
    };
    ensureLoaded = () => {
        if (this.#status !== "ready" && !this.#inFlight) {
            this.#fetchAll();
        }
    };
    refresh = () => {
        if (this.#status !== "ready") {
            this.ensureLoaded();
        } else if (this.#inFlight) {
            this.#pendingRefresh = true;
        } else {
            this.#fetchAll();
        }
    };
    reload = () => {
        this.#status = "loading";
        this.#error = "";
        this.#emit();
        this.#fetchAll();
    };
    dispose = () => {
        this.#dead = true;
        this.#inFlight = false;
        this.#seq++;
        this.#listeners.clear();
        publishInboxCount(null);
    };
    #emit() {
        if (this.#dead) {
            return;
        }

        const cards = [...this.#byId.values()];

        this.#snapshot = { status: this.#status, cards, error: this.#error };
        publishInboxCount(cards.filter(isInboxQueueCard).length);
        [...this.#listeners].forEach((hear) => hear(this.#snapshot));
    }
    #fetchAll() {
        if (this.#dead) {
            return;
        }

        const token = ++this.#seq;

        this.#inFlight = true;
        this.#arrived.clear();
        this.#nadi
            .api("cards")
            .then(
                (found) => {
                    if (!this.#dead && this.#seq === token) {
                        mergeCards(this.#byId, found.cards, this.#arrived);
                        this.#status = "ready";
                        this.#error = "";
                    }
                },
                (failure) => {
                    if (!this.#dead && this.#seq === token && this.#status !== "ready") {
                        this.#status = "error";
                        this.#error = failure.message || "Could not load Radar cards.";
                    }
                },
            )
            .finally(() => {
                if (this.#seq === token) {
                    this.#inFlight = false;
                    this.#arrived.clear();
                    this.#emit();

                    if (this.#pendingRefresh) {
                        this.#pendingRefresh = false;
                        this.refresh();
                    }
                }
            });
    }
}
// Layout writes do not bump rev or updatedAt. Only accept ties from a snapshot with no intervening edits.
const isNewer = (next, prev, strict = false) =>
    prev === undefined ||
    (next.rev ?? 0) > (prev.rev ?? 0) ||
    ((next.rev ?? 0) === (prev.rev ?? 0) &&
        (next.updatedAt > prev.updatedAt || (!strict && next.updatedAt === prev.updatedAt)));

function PendingCard({ cardId, title, live, onRetry }) {
    return h(
        "article",
        {
            class: "radar-card",
            "data-part": "radar-card",
            "data-card-id": cardId,
            "data-state": live,
        },
        title && h("strong", { class: "radar-title" }, title),
        h(
            "div",
            { class: "muted small", role: "status" },
            live === "loading" ? "Loading Radar card…" : NOTES[live],
            " ",
            live === "failed" &&
                h("button", { type: "button", class: "text-action", onClick: onRetry }, "Retry"),
        ),
    );
}

/** A widget card's frame, in the chat or on the Radar (Home and its page, Feed and Triage, the Session Shelf). */
const widgetIn = (nadi, card, surface = "chat") =>
    card.renderMode === "widget" && card.artifactRef
        ? (strip) => h(RadarWidgetSlot, { card: card, nadi: nadi, surface: surface, strip: strip })
        : null;
/** A card's refresh control, for a card that can refresh. */
const refreshIn = (nadi, card) =>
    card.refreshRef || card.refreshScheduleId
        ? h(RefreshControl, { card: card, nadi: nadi })
        : null;

function useLiveCard(nadi, cardStore, cardId, made) {
    const initial = cardStore.get(cardId);
    const [card, setCard] = useState(() =>
        initial && isNewer(initial, made) ? initial : (made ?? initial),
    );
    const [live, setLive] = useState(() => (initial ? "ready" : "loading"));
    const [attempt, setAttempt] = useState(0);
    const apply = (next) => setCard((prev) => (isNewer(next, prev) ? next : prev));
    const retry = () => setAttempt((at) => at + 1);

    useEffect(() => {
        let on = true;
        let fetched = false;
        const hear = (next) => on && apply(next);
        const all = shown.get(cardId) ?? new Set();

        shown.set(cardId, all.add(hear));

        const fetchOne = () => {
            if (fetched) {
                return;
            }

            fetched = true;
            nadi.api(`cards/${encodeURIComponent(cardId)}`).then(
                (found) => on && (cardStore.apply(found.card), apply(found.card), setLive("ready")),
                (failure) => on && setLive(failure.status === 404 ? "gone" : "failed"),
            );
        };

        const fromStore = () => {
            const stored = cardStore.get(cardId);

            return stored ? (apply(stored), setLive("ready"), true) : false;
        };

        const unsub = cardStore.subscribe(
            (state) => on && !fromStore() && state.status !== "loading" && fetchOne(),
        );

        if (attempt > 0 || (!fromStore() && cardStore.read().status !== "loading")) {
            fetchOne();
        }

        return () => {
            on = false;
            unsub();
            all.delete(hear);

            if (all.size === 0) {
                shown.delete(cardId);
            }
        };
    }, [cardId, attempt]);

    return { card, live, apply, retry };
}

function LiveCard({ nadi, cardStore, conversationId, cardId, made, title }) {
    const { card, live, apply, retry } = useLiveCard(nadi, cardStore, cardId, made);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    if (card === undefined) {
        return h(PendingCard, { cardId: cardId, title: title, live: live, onRetry: retry });
    }

    const send = (body) => {
        setBusy(true);
        setError("");
        nadi.api(`cards/${encodeURIComponent(card.id)}/action`, body)
            .then(
                (done) => (cardStore.apply(done.card), apply(done.card)),
                (failure) => setError(failure.message),
            )
            .finally(() => setBusy(false));
    };

    const onAction = (action) => {
        if (action.kind === "open-session") {
            return card.sessionId && nadi.openConversation(card.sessionId);
        }

        return action.kind === "open-artifact"
            ? openCardArtifact(nadi, card, action)
            : send(actionBody(card, action));
    };

    // Wait for initial hydration before enabling mutations so clicks never race a stale or gone card.
    const usable = live === "ready";

    return h(RadarCardView, {
        currentConversationId: conversationId,
        card: card,
        busy: busy,
        headerExtra: usable ? refreshIn(nadi, card) : null,
        note: error || NOTES[live],
        onRetry: live === "failed" ? retry : undefined,
        widgetSlot: widgetIn(nadi, card),
        onAction: usable ? onAction : undefined,
        onToggleCheck: usable
            ? (blockIndex, itemId) => send({ action: "toggle-check", blockIndex, itemId })
            : undefined,
    });
}

function watchCollection(nadi, cardStore) {
    let visibleTimer = null;
    let lastHelloAt = 0;

    const clearVisible = () => {
        if (visibleTimer !== null) {
            clearTimeout(visibleTimer);
            visibleTimer = null;
        }
    };

    const onHello = () => {
        clearVisible();
        lastHelloAt = Date.now();
        cardStore.refresh();
    };

    const onVisible = () => {
        if (
            document.visibilityState !== "visible" ||
            visibleTimer !== null ||
            Date.now() - lastHelloAt < HELLO_COALESCE_MS
        ) {
            return;
        }

        visibleTimer = setTimeout(() => {
            visibleTimer = null;
            cardStore.refresh();
        }, VISIBLE_COALESCE_MS);
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("nadi:stream-hello", onHello);
    nadi.onDispose(() => {
        clearVisible();
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("nadi:stream-hello", onHello);
        cardStore.dispose();
    });
    cardStore.ensureLoaded();
}

function buildShelfSpec(cardStore) {
    return {
        id: "radar",
        label: "Cards",
        presence(conversationId) {
            const { status, cards } = cardStore.read();

            if (status !== "ready") {
                return status;
            }

            return cards.some((card) => card.sessionId === conversationId) ? "present" : "empty";
        },
        botActiveCount(botId) {
            const { status, cards } = cardStore.read();

            if (status !== "ready") {
                return null;
            }

            return cards.filter((card) => card.botId === botId && card.status === "active").length;
        },
        subscribeCount(hear) {
            return cardStore.subscribe(() => hear());
        },
        component: ({ nadi: shelfNadi, conversationId, botId }) =>
            h(SessionCards, {
                nadi: shelfNadi,
                store: cardStore,
                subscribeCards: subscribeCards,
                conversationId: conversationId,
                botId: botId,
                renderWidget: (card) => widgetIn(shelfNadi, card, "radar"),
                renderRefresh: (card) => refreshIn(shelfNadi, card),
            }),
    };
}

export default function registerNadiRadar(nadi) {
    const cardStore = new CardCollectionStore(nadi);

    nadi.style("style.css");
    nadi.style("feed.css");
    nadi.style("widget.css");
    nadi.style("grid.css");
    nadi.on("layout", (data) => cardStore.applyLayout(data.updates));
    nadi.on("card", (data) => onCardEvent(data, cardStore));
    watchCollection(nadi, cardStore);
    nadi.page({
        id: "radar",
        title: "Radar",
        component: ({ nadi: pageNadi }) =>
            h(RadarFeed, {
                nadi: pageNadi,
                store: cardStore,
                subscribeCards: subscribeCards,
                renderWidget: (card) => widgetIn(pageNadi, card, "radar"),
                renderRefresh: (card) => refreshIn(pageNadi, card),
            }),
    });
    // The same live cards, one chat's or one bot's, in the Shelf.
    nadi.sessionCards(buildShelfSpec(cardStore));
    nadi.toolCall({
        tool: "radar_card",
        iconPath: RADAR_ICON,
        label: (args) => `${String(args.op ?? "upsert")} radar card`,
        subject: (args) => String(args.title ?? args.sourceKey ?? args.id ?? ""),
    });
    // A card shows where it was made; a later update stays a one-line call there and shows the card in another chat.
    nadi.toolCard({
        tool: "radar_card",
        render: ({ result, conversationId }) => {
            const details = result.details ?? {};
            const cardId = details.cardId ?? details.card?.id;
            const origin = details.sessionId ?? details.card?.sessionId;
            const fresh =
                details.action === "created" ||
                (details.action === "updated" && origin !== conversationId);

            return cardId && fresh
                ? h(LiveCard, {
                      key: cardId,
                      nadi: nadi,
                      cardStore: cardStore,
                      cardId: cardId,
                      conversationId: conversationId,
                      made: details.card,
                      title: details.title ?? details.card?.title,
                  })
                : null;
        },
    });
}
