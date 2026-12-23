// Radar's browser module: a `radar_card` call shows its card under the call, live from the owner's routes.
import { h, type VNode } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { Nadi } from "../../../../types/nadi.d.ts";
import type { RadarCard } from "./cards.ts";
import { type BarAction, RadarCardView } from "./blocks.js";
import {
    actionBody,
    type FeedState,
    type FeedStore,
    isInboxQueueCard,
    openCardArtifact,
    RadarFeed,
    SessionCards,
} from "./feed.js";
import type { Placement } from "./layout.ts";
import { RefreshControl } from "./refresh.js";
import { RadarWidgetSlot, type WidgetSurface } from "./widget.js";

// NodeNext resolves ./refresh.js to the server's refresh.ts before the browser's refresh.tsx.
declare module "./refresh.js" {
    const RefreshControl: typeof import("./refresh.tsx").RefreshControl;
}

export const nadiApi = 1;
const RADAR_ICON = "M19.07 4.93a10 10 0 100 14.14M15.54 8.46a5 5 0 100 7.07M12 12l6-6M12 12h.01";

type Details = {
    action?: string;
    cardId?: string;
    sessionId?: number;
    title?: string;
    card?: RadarCard;
};
type Live = "loading" | "ready" | "gone" | "failed";

const NOTES: Record<Live, string | undefined> = {
    loading: undefined,
    ready: undefined,
    gone: "This card is no longer on the Radar.",
    failed: "Live state is unavailable; this is the card as it was made.",
};
/** Each card drawn now, by id: an event from the server updates them all. */
const shown = new Map<string, Set<(card: RadarCard) => void>>();
/** Listeners for every card the server sends, made or changed. */
const everyCard = new Set<(card: RadarCard) => void>();

/** Hear each card the server sends (a list such as the Radar's feed); returns how to stop. */
export function subscribeCards(hear: (card: RadarCard) => void) {
    everyCard.add(hear);

    return () => {
        everyCard.delete(hear);
    };
}

function onCardEvent(data: unknown, store: FeedStore) {
    const card = (data as { card?: RadarCard } | undefined)?.card;

    if (card === undefined) {
        return;
    }

    store.apply(card);

    for (const hear of [...(shown.get(card.id) ?? []), ...everyCard]) {
        hear(card);
    }
}

function publishInboxCount(count: number | null) {
    if (count === null) {
        delete document.documentElement.dataset.radarInbox;
    } else {
        document.documentElement.dataset.radarInbox = String(count);
    }

    dispatchEvent(new CustomEvent("nadi:radar-inbox", { detail: { count: count ?? 0 } }));
}

function mergeCards(
    byId: Map<string, RadarCard>,
    incoming: readonly RadarCard[],
    keep: ReadonlySet<string>,
) {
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

class CardCollectionStore implements FeedStore {
    #nadi: Nadi;
    #byId = new Map<string, RadarCard>();
    #listeners = new Set<(state: FeedState) => void>();
    #arrived = new Set<string>();
    #status: FeedState["status"] = "loading";
    #error = "";
    #inFlight = false;
    #pendingRefresh = false;
    #seq = 0;
    #dead = false;
    #snapshot: FeedState = { status: "loading", cards: [], error: "" };

    constructor(nadi: Nadi) {
        this.#nadi = nadi;
    }

    get = (id: string) => this.#byId.get(id);
    read = () => this.#snapshot;
    subscribe = (hear: (state: FeedState) => void) => {
        this.#listeners.add(hear);

        return () => this.#listeners.delete(hear);
    };

    apply = (card: RadarCard) => {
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

    applyLayout = (updates: Placement[]) => {
        for (const { id, ...fields } of updates) {
            const card = this.#byId.get(id);

            if (card) {
                if (this.#inFlight) {
                    this.#arrived.add(id);
                }

                this.#byId.set(id, { ...card, layout: { ...card.layout, ...fields } } as RadarCard);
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
            .api<{ cards: RadarCard[] }>("cards")
            .then(
                (found) => {
                    if (!this.#dead && this.#seq === token) {
                        mergeCards(this.#byId, found.cards, this.#arrived);
                        this.#status = "ready";
                        this.#error = "";
                    }
                },
                (failure: Error) => {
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
const isNewer = (next: RadarCard, prev: RadarCard | undefined, strict = false) =>
    prev === undefined ||
    (next.rev ?? 0) > (prev.rev ?? 0) ||
    ((next.rev ?? 0) === (prev.rev ?? 0) &&
        (next.updatedAt > prev.updatedAt || (!strict && next.updatedAt === prev.updatedAt)));

function PendingCard({
    cardId,
    title,
    live,
    onRetry,
}: {
    cardId: string;
    title?: string;
    live: Live;
    onRetry: () => void;
}) {
    return (
        <article class="radar-card" data-part="radar-card" data-card-id={cardId} data-state={live}>
            {title && <strong class="radar-title">{title}</strong>}
            <div class="muted small" role="status">
                {live === "loading" ? "Loading Radar card…" : NOTES[live]}{" "}
                {live === "failed" && (
                    <button type="button" class="text-action" onClick={onRetry}>
                        Retry
                    </button>
                )}
            </div>
        </article>
    );
}

/** A widget card's frame, in the chat or on the Radar (Home and its page, Feed and Triage, the Session Shelf). */
const widgetIn = (nadi: Nadi, card: RadarCard, surface: WidgetSurface = "chat") =>
    card.renderMode === "widget" && card.artifactRef
        ? (strip: VNode) => (
              <RadarWidgetSlot card={card} nadi={nadi} surface={surface} strip={strip} />
          )
        : null;

/** A card's refresh control, for a card that can refresh. */
const refreshIn = (nadi: Nadi, card: RadarCard) =>
    card.refreshRef || card.refreshScheduleId ? <RefreshControl card={card} nadi={nadi} /> : null;

type LiveCardProps = {
    conversationId: number;
    nadi: Nadi;
    cardStore: CardCollectionStore;
    cardId: string;
    made?: RadarCard;
    title?: string;
};

function useLiveCard(nadi: Nadi, cardStore: CardCollectionStore, cardId: string, made?: RadarCard) {
    const initial = cardStore.get(cardId);
    const [card, setCard] = useState<RadarCard | undefined>(() =>
        initial && isNewer(initial, made) ? initial : (made ?? initial),
    );
    const [live, setLive] = useState<Live>(() => (initial ? "ready" : "loading"));
    const [attempt, setAttempt] = useState(0);
    const apply = (next: RadarCard) => setCard((prev) => (isNewer(next, prev) ? next : prev));
    const retry = () => setAttempt((at) => at + 1);

    useEffect(() => {
        let on = true;
        let fetched = false;
        const hear = (next: RadarCard) => on && apply(next);
        const all = shown.get(cardId) ?? new Set();

        shown.set(cardId, all.add(hear));

        const fetchOne = () => {
            if (fetched) {
                return;
            }

            fetched = true;
            nadi.api<{ card: RadarCard }>(`cards/${encodeURIComponent(cardId)}`).then(
                (found) => on && (cardStore.apply(found.card), apply(found.card), setLive("ready")),
                (failure: { status?: number }) =>
                    on && setLive(failure.status === 404 ? "gone" : "failed"),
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

function LiveCard({ nadi, cardStore, conversationId, cardId, made, title }: LiveCardProps) {
    const { card, live, apply, retry } = useLiveCard(nadi, cardStore, cardId, made);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    if (card === undefined) {
        return <PendingCard cardId={cardId} title={title} live={live} onRetry={retry} />;
    }

    const send = (body: Record<string, unknown>) => {
        setBusy(true);
        setError("");
        nadi.api<{ card: RadarCard }>(`cards/${encodeURIComponent(card.id)}/action`, body)
            .then(
                (done) => (cardStore.apply(done.card), apply(done.card)),
                (failure: Error) => setError(failure.message),
            )
            .finally(() => setBusy(false));
    };

    const onAction = (action: BarAction) => {
        if (action.kind === "open-session") {
            return card.sessionId && nadi.openConversation(card.sessionId);
        }

        return action.kind === "open-artifact"
            ? openCardArtifact(nadi, card, action)
            : send(actionBody(card, action));
    };

    // Wait for initial hydration before enabling mutations so clicks never race a stale or gone card.
    const usable = live === "ready";

    return (
        <RadarCardView
            currentConversationId={conversationId}
            card={card}
            busy={busy}
            headerExtra={usable ? refreshIn(nadi, card) : null}
            note={error || NOTES[live]}
            onRetry={live === "failed" ? retry : undefined}
            widgetSlot={widgetIn(nadi, card)}
            onAction={usable ? onAction : undefined}
            onToggleCheck={
                usable
                    ? (blockIndex, itemId) => send({ action: "toggle-check", blockIndex, itemId })
                    : undefined
            }
        />
    );
}

function watchCollection(nadi: Nadi, cardStore: CardCollectionStore) {
    let visibleTimer: ReturnType<typeof setTimeout> | null = null;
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

function buildShelfSpec(cardStore: CardCollectionStore) {
    return {
        id: "radar",
        label: "Cards",
        presence(conversationId: number) {
            const { status, cards } = cardStore.read();

            if (status !== "ready") {
                return status;
            }

            return cards.some((card) => card.sessionId === conversationId) ? "present" : "empty";
        },
        botActiveCount(botId: string) {
            const { status, cards } = cardStore.read();

            if (status !== "ready") {
                return null;
            }

            return cards.filter((card) => card.botId === botId && card.status === "active").length;
        },
        subscribeCount(hear: () => void) {
            return cardStore.subscribe(() => hear());
        },
        component: ({
            nadi: shelfNadi,
            conversationId,
            botId,
        }: {
            nadi: Nadi;
            conversationId: number | null;
            botId?: string;
        }) => (
            <SessionCards
                nadi={shelfNadi}
                store={cardStore}
                subscribeCards={subscribeCards}
                conversationId={conversationId}
                botId={botId}
                renderWidget={(card) => widgetIn(shelfNadi, card, "radar")}
                renderRefresh={(card) => refreshIn(shelfNadi, card)}
            />
        ),
    };
}

export default function registerNadiRadar(nadi: Nadi) {
    const cardStore = new CardCollectionStore(nadi);

    nadi.style("style.css");
    nadi.style("feed.css");
    nadi.style("widget.css");
    nadi.style("grid.css");
    nadi.on("layout", (data) => cardStore.applyLayout((data as { updates: Placement[] }).updates));
    nadi.on("card", (data) => onCardEvent(data, cardStore));
    watchCollection(nadi, cardStore);
    nadi.page({
        id: "radar",
        title: "Radar",
        component: ({ nadi: pageNadi }) => (
            <RadarFeed
                nadi={pageNadi}
                store={cardStore}
                subscribeCards={subscribeCards}
                renderWidget={(card) => widgetIn(pageNadi, card, "radar")}
                renderRefresh={(card) => refreshIn(pageNadi, card)}
            />
        ),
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
            const details = (result.details ?? {}) as Details;
            const cardId = details.cardId ?? details.card?.id;
            const origin = details.sessionId ?? details.card?.sessionId;
            const fresh =
                details.action === "created" ||
                (details.action === "updated" && origin !== conversationId);

            return cardId && fresh ? (
                <LiveCard
                    key={cardId}
                    nadi={nadi}
                    cardStore={cardStore}
                    cardId={cardId}
                    conversationId={conversationId}
                    made={details.card}
                    title={details.title ?? details.card?.title}
                />
            ) : null;
        },
    });
}
