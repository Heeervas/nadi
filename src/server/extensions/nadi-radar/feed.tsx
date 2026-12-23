// Radar Home page: Feed (Inbox + Pinned with filters) and 1-by-1 stacked Triage, hydrated from one collection fetch.
import { Fragment, h, type VNode } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { Nadi } from "../../../../types/nadi.d.ts";
import { PinnedGrid } from "./grid.js";
import type { Placement, ShareableCard } from "./layout.ts";
import type { RadarCard } from "./cards.ts";
import { artifactDestination, type BarAction, RadarCardView, type WidgetSlot } from "./blocks.js";

export type FeedStatus = "loading" | "ready" | "error";
export type FeedState = { status: FeedStatus; cards: RadarCard[]; error: string };
export type FeedStore = {
    read(): FeedState;
    subscribe(hear: (state: FeedState) => void): () => void;
    apply(card: RadarCard): void;
    applyLayout(updates: Placement[]): void;
    refresh(): void;
    reload(): void;
};
type Mode = "feed" | "triage";
type Filter = "all" | "inbox" | "pinned" | "dismissed";
type Buckets = {
    inbox: RadarCard[];
    pinned: RadarCard[];
    dismissed: RadarCard[];
    counts: Record<Filter, number>;
};
type CardHandlers = ReturnType<typeof useFeedMutations>;
type FeedProps = {
    nadi: Nadi;
    store: FeedStore;
    subscribeCards: (hear: (card: RadarCard) => void) => () => void;
    /** A widget card's running frame (`widget.tsx`), drawn as its card. */
    renderWidget?: (card: RadarCard) => WidgetSlot | null;
    /** A card's refresh control (`refresh.tsx`), for a card that can refresh. */
    renderRefresh?: (card: RadarCard) => VNode | null;
};
type TriageProps = {
    queue: readonly RadarCard[];
    step: number;
    onSkip: (id: string) => void;
    onBack: () => void;
    handlers: CardHandlers;
};

const FILTERS: readonly [Filter, string][] = [
    ["all", "All"],
    ["inbox", "Inbox"],
    ["pinned", "Pinned"],
    ["dismissed", "Dismissed"],
];
const EMPTY_COPY: Record<Filter, [string, string]> = {
    all: ["Todo al día", "Active decisions, alerts, and pinned cards appear here."],
    inbox: ["Todo al día", "No pending decisions or alerts in your inbox."],
    pinned: ["No pinned cards", "Pin a dashboard or reference card to keep it on Home."],
    dismissed: ["No dismissed cards", "Dismissed cards stay here to restore."],
};

const contentTime = (card: RadarCard) => card.contentUpdatedAt ?? card.updatedAt;

export const isInboxQueueCard = (card: RadarCard) =>
    card.status === "active" &&
    card.role === "inbox" &&
    !card.pinned &&
    (card.category === "decision" || card.category === "alert");

/** A bot's proactive Inbox card takes the owner's feedback (`feedback.ts` on the server). */
export const takesFeedback = (card: RadarCard) =>
    isInboxQueueCard(card) && (card.botId !== undefined || card.topic !== undefined);

// Stroked 24 × 24 paths: thumbs up, a moon, a slashed bell.
const FEEDBACK_BUTTONS = [
    {
        action: "useful",
        stored: "useful",
        label: "Useful",
        hint: "More like this",
        path: "M7 10v11M15 5.9L14 10h5.8a2 2 0 011.9 2.6l-2.3 8a2 2 0 01-1.9 1.4H4a2 2 0 01-2-2v-8a2 2 0 012-2h2.8a2 2 0 001.8-1.1L12 2a3.1 3.1 0 013 3.9z",
    },
    {
        action: "not-today",
        stored: "not_today",
        label: "Not today",
        hint: "Hide until tomorrow",
        path: "M12 3a6 6 0 009 9 9 9 0 11-9-9z",
    },
    {
        action: "stop-these",
        stored: "stop_these",
        label: "Stop these",
        hint: "Stop cards on this topic",
        path: "M8.7 3A6 6 0 0118 8c0 2 .2 3.7.6 5M17 17H3s3-2 3-9c0-.6.1-1.2.3-1.7M10.3 21a2 2 0 003.4 0M2 2l20 20",
    },
] as const;

export const isPinnedCard = (card: RadarCard) =>
    card.pinned && card.status !== "dismissed" && card.status !== "archived";

export const actionBody = (card: RadarCard, action: BarAction) => {
    if (action.kind === "custom") {
        return { action: "custom", actionId: action.id };
    }

    const flip = {
        pin: card.pinned ? "unpin" : "pin",
        dismiss: card.status === "dismissed" ? "restore" : "dismiss",
    };

    return { action: flip[action.kind as "pin" | "dismiss"] };
};

/** The card's artifact, or the one its button names, in the chat that set the reference (else the card's own). */
export function openCardArtifact(nadi: Nadi, card: RadarCard, action: BarAction) {
    const ref = card.artifactRef;
    const conversationId = ref?.conversationId ?? card.sessionId;
    const id = artifactDestination(action, ref);

    return (
        conversationId !== undefined &&
        id !== undefined &&
        nadi.openArtifact({ conversationId, id })
    );
}

const byContentTime = (cards: readonly RadarCard[]) =>
    [...cards].sort((a, b) => contentTime(b) - contentTime(a));

function orderTriage(inbox: readonly RadarCard[], skipped: readonly string[]) {
    if (skipped.length === 0) {
        return inbox;
    }

    const rank = new Map(skipped.map((id, at) => [id, at]));

    return [...inbox].sort((a, b) => {
        const ra = rank.get(a.id) ?? -1;
        const rb = rank.get(b.id) ?? -1;

        return ra === rb ? contentTime(b) - contentTime(a) : ra - rb;
    });
}

function dropKey<T>(map: Record<string, T>, key: string) {
    if (!(key in map)) {
        return map;
    }

    const next = { ...map };

    delete next[key];

    return next;
}

function useFeedMutations(props: FeedProps) {
    const { nadi, store, subscribeCards } = props;
    const [busy, setBusy] = useState<Record<string, boolean>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});

    useEffect(
        () => subscribeCards((card) => setErrors((prev) => dropKey(prev, card.id))),
        [subscribeCards],
    );

    const mutate = (cardId: string, body: Record<string, unknown>, path = "action") => {
        setBusy((prev) => ({ ...prev, [cardId]: true }));
        setErrors((prev) => dropKey(prev, cardId));
        nadi.api<{ card: RadarCard }>(`cards/${encodeURIComponent(cardId)}/${path}`, body)
            .then(
                (done) => store.apply(done.card),
                (err: Error) =>
                    setErrors((prev) => ({ ...prev, [cardId]: err.message || "Action failed." })),
            )
            .finally(() => setBusy((prev) => dropKey(prev, cardId)));
    };

    const onAction = (card: RadarCard, action: BarAction) => {
        if (action.kind === "open-session") {
            return card.sessionId !== undefined && nadi.openConversation(card.sessionId);
        }

        return action.kind === "open-artifact"
            ? openCardArtifact(nadi, card, action)
            : mutate(card.id, actionBody(card, action));
    };

    const onToggleCheck = (card: RadarCard, blockIndex: number, itemId: string) =>
        mutate(card.id, { action: "toggle-check", blockIndex, itemId });

    return { ...props, busy, errors, mutate, onAction, onToggleCheck };
}

function FeedHeader(props: { mode: Mode; onMode: (m: Mode) => void; inboxCount: number }) {
    const { mode, onMode, inboxCount } = props;

    return (
        <header class="radar-feed-head" data-part="radar-feed-head">
            <div class="radar-feed-title">
                <h1>Radar</h1>
                {inboxCount > 0 && (
                    <span class="radar-count-pill" data-part="radar-inbox-count">
                        {inboxCount}
                    </span>
                )}
            </div>
            <div class="radar-mode-toggle" role="group" aria-label="Radar view mode">
                {(["feed", "triage"] as const).map((key) => (
                    <button
                        key={key}
                        type="button"
                        class={`radar-mode-btn${mode === key ? " on" : ""}`}
                        data-radar-mode={key}
                        aria-pressed={mode === key}
                        onClick={() => onMode(key)}
                    >
                        {key === "feed" ? "Feed" : "Triage"}
                        {key === "triage" && inboxCount > 0 && (
                            <span class="radar-mode-badge">{inboxCount}</span>
                        )}
                    </button>
                ))}
            </div>
        </header>
    );
}

function FilterBar(props: {
    filter: Filter;
    onFilter: (f: Filter) => void;
    counts: Record<Filter, number>;
}) {
    const { filter, onFilter, counts } = props;

    return (
        <div class="radar-filters" role="group" aria-label="Filter Radar cards">
            {FILTERS.map(([key, label]) => (
                <button
                    key={key}
                    type="button"
                    class={`radar-filter-pill${filter === key ? " on" : ""}`}
                    data-radar-filter={key}
                    aria-pressed={filter === key}
                    onClick={() => onFilter(key)}
                >
                    <span>{label}</span>
                    {key !== "all" && counts[key] > 0 && (
                        <span class="radar-filter-count">{counts[key]}</span>
                    )}
                </button>
            ))}
        </div>
    );
}

function FeedbackRow({ card, handlers }: { card: RadarCard; handlers: CardHandlers }) {
    const { nadi, busy, mutate } = handlers;

    return (
        <div class="radar-feedback" role="group" aria-label="Feedback" data-part="radar-feedback">
            {FEEDBACK_BUTTONS.map(({ action, stored, label, hint, path }) => (
                <button
                    key={action}
                    type="button"
                    class="radar-feedback-btn"
                    data-feedback={action}
                    title={hint}
                    aria-pressed={card.feedback === stored}
                    disabled={busy[card.id]}
                    onClick={() => mutate(card.id, { action })}
                >
                    <nadi.Icon path={path} size={15} />
                    <span>{label}</span>
                </button>
            ))}
        </div>
    );
}

/** Cards, each live with its controls; Open chat unless they are in that chat. */
function CardList({
    cards,
    handlers,
    currentConversationId,
    pinned = false,
    feedback = false,
}: {
    cards: readonly RadarCard[];
    handlers: CardHandlers;
    currentConversationId?: number;
    pinned?: boolean;
    /** The Inbox: bots' proactive cards take Useful, Not today and Stop these. */
    feedback?: boolean;
}) {
    const { nadi, store, busy } = handlers;

    const share = ({ id, sessionId: roomId, roomShare, rev }: ShareableCard) => {
        const shared = !!roomShare;

        return (
            <button
                type="button"
                class="icon-button radar-icon-btn"
                title={shared ? "Stop sharing in People" : "Share in People"}
                aria-label={shared ? "Shared" : "Share in People"}
                aria-pressed={shared}
                disabled={busy[id]}
                onClick={() => handlers.mutate(id, { roomId, shared: !shared, rev }, "share")}
            >
                <nadi.Icon name="users" size={16} />
            </button>
        );
    };

    const draw = (card: RadarCard, controls?: VNode[]) => (
        <RadarCardView
            key={card.id}
            card={card}
            currentConversationId={currentConversationId}
            busy={Boolean(busy[card.id])}
            note={handlers.errors[card.id]}
            onAction={(action) => handlers.onAction(card, action)}
            onToggleCheck={(bi, itemId) => handlers.onToggleCheck(card, bi, itemId)}
            widgetSlot={handlers.renderWidget?.(card)}
            headerExtra={
                <Fragment>
                    {controls}
                    {handlers.renderRefresh?.(card)}
                </Fragment>
            }
            toolsExtra={card.sessionId !== undefined ? share(card) : null}
            footer={
                feedback && takesFeedback(card) ? (
                    <FeedbackRow card={card} handlers={handlers} />
                ) : null
            }
        />
    );

    return pinned ? (
        <PinnedGrid cards={cards} nadi={nadi} apply={store.applyLayout} draw={draw} />
    ) : (
        <div class="radar-list">{cards.map((card) => draw(card))}</div>
    );
}

function FeedSection(props: {
    id: string;
    title: string;
    cards: readonly RadarCard[];
    handlers: CardHandlers;
}) {
    const { id, title, cards, handlers } = props;

    if (cards.length === 0) {
        return null;
    }

    return (
        <section class="radar-section" data-radar-section={id}>
            <div class="radar-section-head">
                <h2>{title}</h2>
                <span class="radar-section-count">{cards.length}</span>
            </div>
            <CardList
                cards={cards}
                handlers={handlers}
                pinned={id === "pinned"}
                feedback={id === "inbox"}
            />
        </section>
    );
}

function StateBox({
    state,
    title,
    detail,
    nadi,
    action,
}: {
    state: "loading" | "error" | "empty";
    title: string;
    detail?: string;
    nadi?: Nadi;
    action?: { label: string; run: () => void; retry?: boolean };
}) {
    const role = state === "error" ? "alert" : state === "loading" ? "status" : undefined;

    return (
        <div
            class={`radar-state${state === "error" ? " radar-state-error" : ""}`}
            data-state={state}
            role={role}
        >
            {state === "loading" && nadi && <nadi.Spinner />}
            {state === "loading" ? (
                <span>{title}</span>
            ) : (
                <strong class="radar-state-title">{title}</strong>
            )}
            {detail && <p class="muted small">{detail}</p>}
            {action && (
                <button
                    type="button"
                    class="button small"
                    data-radar-retry={action.retry ? "" : undefined}
                    onClick={action.run}
                >
                    {action.label}
                </button>
            )}
        </div>
    );
}

function FeedBody(props: { filter: Filter; buckets: Buckets; handlers: CardHandlers }) {
    const { filter, buckets, handlers } = props;
    const [emptyTitle, emptyDetail] = EMPTY_COPY[filter];

    if (filter !== "all") {
        const list = buckets[filter];
        const heading = FILTERS.find(([key]) => key === filter)?.[1] ?? filter;

        return list.length > 0 ? (
            <FeedSection id={filter} title={heading} cards={list} handlers={handlers} />
        ) : (
            <StateBox state="empty" title={emptyTitle} detail={emptyDetail} />
        );
    }

    if (buckets.inbox.length === 0 && buckets.pinned.length === 0) {
        return <StateBox state="empty" title={emptyTitle} detail={emptyDetail} />;
    }

    return (
        <div class="radar-sections">
            <FeedSection id="inbox" title="Inbox" cards={buckets.inbox} handlers={handlers} />
            <FeedSection id="pinned" title="Pinned" cards={buckets.pinned} handlers={handlers} />
        </div>
    );
}

function TriageDock(props: {
    card: RadarCard;
    busy: boolean;
    canSkip: boolean;
    onSkip: () => void;
    mutate: (id: string, body: Record<string, unknown>) => void;
    nadi: Nadi;
}) {
    const { card, busy, canSkip, onSkip, mutate, nadi } = props;
    const items = [
        ["dismiss", "Dismiss", false, busy, () => mutate(card.id, { action: "dismiss" })],
        ["pin", "Pin", true, busy, () => mutate(card.id, { action: "pin" })],
        [
            "open-chat",
            "Open chat",
            false,
            busy || card.sessionId === undefined,
            () => card.sessionId !== undefined && nadi.openConversation(card.sessionId),
        ],
        ["skip", "Next", false, busy || !canSkip, onSkip],
    ] as const;

    return (
        <div class="radar-triage-actions" data-part="radar-triage-actions">
            {items.map(([id, label, primary, off, run]) => (
                <button
                    key={id}
                    type="button"
                    class={`button${primary ? " primary" : ""}`}
                    data-triage-action={id}
                    disabled={off}
                    onClick={run}
                >
                    {label}
                </button>
            ))}
        </div>
    );
}

function TriageView({ queue, step, onSkip, onBack, handlers }: TriageProps) {
    const current = queue[0];

    if (current === undefined) {
        return (
            <div class="radar-triage-empty" data-radar-triage-empty="">
                <StateBox
                    state="empty"
                    title="Todo al día"
                    detail="Every pending decision and alert has been triaged."
                    action={{ label: "Back to Feed", run: onBack }}
                />
            </div>
        );
    }

    const isBusy = Boolean(handlers.busy[current.id]);
    const depth = Math.min(queue.length, 3);

    return (
        <div class="radar-triage" data-part="radar-triage">
            <div class="radar-triage-meta">
                <span class="radar-triage-counter" data-radar-triage-counter="">
                    {(step % queue.length) + 1} / {queue.length}
                </span>
                <span class="muted small">Inbox triage</span>
            </div>
            <div class="radar-triage-stack" data-depth={depth}>
                {depth > 2 && <div class="radar-triage-under layer-2" aria-hidden="true" />}
                {depth > 1 && <div class="radar-triage-under layer-1" aria-hidden="true" />}
                <div class="radar-triage-top">
                    <RadarCardView
                        key={current.id}
                        card={current}
                        busy={isBusy}
                        note={handlers.errors[current.id]}
                        onAction={(action) => handlers.onAction(current, action)}
                        onToggleCheck={(bi, itemId) => handlers.onToggleCheck(current, bi, itemId)}
                        widgetSlot={handlers.renderWidget?.(current)}
                        headerExtra={handlers.renderRefresh?.(current)}
                    />
                </div>
            </div>
            <TriageDock
                card={current}
                busy={isBusy}
                canSkip={queue.length > 1}
                onSkip={() => onSkip(current.id)}
                mutate={handlers.mutate}
                nadi={handlers.nadi}
            />
        </div>
    );
}

function buildBuckets(cards: readonly RadarCard[]): Buckets {
    const sorted = byContentTime(cards);
    const inbox = sorted.filter(isInboxQueueCard);
    const pinned = sorted.filter(isPinnedCard);
    const dismissed = sorted.filter((card) => card.status === "dismissed");

    return {
        inbox,
        pinned,
        dismissed,
        counts: {
            all: inbox.length + pinned.length,
            inbox: inbox.length,
            pinned: pinned.length,
            dismissed: dismissed.length,
        },
    };
}

/** The collection's state, live, loading it the first time it is shown. */
function useFeedState(store: FeedStore) {
    const [state, setState] = useState<FeedState>(() => store.read());

    useEffect(() => {
        const stop = store.subscribe(setState);

        setState(store.read());
        store.refresh();

        return stop;
    }, [store]);

    return state;
}

type BotCardFilter = "all" | "active" | "pinned" | "dismissed";

const BOT_CARD_FILTERS: readonly [BotCardFilter, string][] = [
    ["all", "All"],
    ["active", "Active"],
    ["pinned", "Pinned"],
    ["dismissed", "Dismissed"],
];

function matchesBotCardFilter(card: RadarCard, filter: BotCardFilter) {
    if (filter === "active") {
        return card.status === "active";
    }

    if (filter === "pinned") {
        return isPinnedCard(card);
    }

    if (filter === "dismissed") {
        return card.status === "dismissed";
    }

    return true;
}

function matchesBotCardQuery(card: RadarCard, needle: string) {
    if (!needle) {
        return true;
    }

    const haystack = [card.title, card.summary, card.topic, card.sourceKey, card.category]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

    return haystack.includes(needle);
}

function BotShelfCards({
    botId,
    cards,
    handlers,
}: {
    botId: string;
    cards: readonly RadarCard[];
    handlers: CardHandlers;
}) {
    const [filter, setFilter] = useState<BotCardFilter>("all");
    const [query, setQuery] = useState("");
    const needle = query.trim().toLowerCase();
    const counts: Record<BotCardFilter, number> = {
        all: cards.length,
        active: cards.filter((card) => card.status === "active").length,
        pinned: cards.filter(isPinnedCard).length,
        dismissed: cards.filter((card) => card.status === "dismissed").length,
    };
    const shown = cards.filter(
        (card) => matchesBotCardFilter(card, filter) && matchesBotCardQuery(card, needle),
    );

    return (
        <div
            class="radar-session-cards radar-bot-cards"
            data-part="radar-session-cards"
            data-bot-id={botId}
        >
            <div class="radar-bot-controls">
                <input
                    type="search"
                    class="radar-bot-search"
                    placeholder="Filter cards…"
                    aria-label="Filter cards"
                    value={query}
                    onInput={(event) => setQuery((event.currentTarget as HTMLInputElement).value)}
                />
                <div class="radar-filters" role="group" aria-label="Filter bot Radar cards">
                    {BOT_CARD_FILTERS.map(([key, label]) => (
                        <button
                            key={key}
                            type="button"
                            class={`radar-filter-pill${filter === key ? " on" : ""}`}
                            data-radar-bot-filter={key}
                            aria-pressed={filter === key}
                            onClick={() => setFilter(key)}
                        >
                            <span>{label}</span>
                            {counts[key] > 0 && (
                                <span class="radar-filter-count">{counts[key]}</span>
                            )}
                        </button>
                    ))}
                </div>
            </div>
            {shown.length === 0 ? (
                <StateBox state="empty" title="No matching cards." />
            ) : (
                <CardList cards={shown} handlers={handlers} currentConversationId={undefined} />
            )}
        </div>
    );
}

/**
 * One chat's or one bot's cards, for the Shelf: the same live cards as the Radar's, from the same collection (so they
 * show at once), newest first.
 */
export function SessionCards({
    conversationId,
    botId,
    ...props
}: FeedProps & { conversationId: number | null; botId?: string }) {
    const { nadi, store } = props;
    const state = useFeedState(store);
    const handlers = useFeedMutations(props);
    const isBot = conversationId === null && typeof botId === "string";
    const cards = byContentTime(
        state.cards.filter((card) =>
            isBot ? card.botId === botId : card.sessionId === conversationId,
        ),
    );

    if (state.status === "error") {
        const retry = { label: "Retry", run: store.reload, retry: true };

        return (
            <StateBox
                state="error"
                title="Radar cards are unavailable."
                detail={state.error}
                action={retry}
            />
        );
    }

    if (cards.length === 0) {
        return state.status === "loading" ? (
            <StateBox state="loading" title="Loading cards…" nadi={nadi} />
        ) : (
            <StateBox
                state="empty"
                title={isBot ? "No cards for this bot yet." : "No cards in this session yet."}
            />
        );
    }

    if (isBot) {
        return <BotShelfCards key={botId} botId={botId} cards={cards} handlers={handlers} />;
    }

    return (
        <div class="radar-session-cards" data-part="radar-session-cards">
            <CardList
                cards={cards}
                handlers={handlers}
                currentConversationId={conversationId ?? undefined}
            />
        </div>
    );
}

/** Radar's Home & Page component: Feed + 1-by-1 stacked Triage, hydrated from one collection fetch. */
export function RadarFeed(props: FeedProps) {
    const { nadi, store } = props;
    const state = useFeedState(store);
    const [mode, setMode] = useState<Mode>("feed");
    const [picked, setPicked] = useState<Filter | null>(null);
    const [skipped, setSkipped] = useState<string[]>([]);
    const [step, setStep] = useState(0);
    const handlers = useFeedMutations(props);
    const buckets = buildBuckets(state.cards);
    const filter =
        picked ?? (buckets.pinned.length === 0 && buckets.inbox.length > 0 ? "inbox" : "pinned");
    const inboxIds = new Set(buckets.inbox.map((card) => card.id));
    const cleanSkipped = skipped.filter((id) => inboxIds.has(id));

    const onMode = (next: Mode) => {
        if (next === "triage" && next !== mode) {
            store.refresh();
        }

        setMode(next);
    };

    const onSkip = (cardId: string) => {
        setSkipped([...cleanSkipped.filter((id) => id !== cardId), cardId]);
        setStep((at) => at + 1);
    };

    return (
        <div class="radar-feed" data-part="radar-feed" data-mode={mode} data-state={state.status}>
            <FeedHeader mode={mode} onMode={onMode} inboxCount={buckets.inbox.length} />
            {state.status === "loading" && (
                <StateBox state="loading" title="Loading Radar…" nadi={nadi} />
            )}
            {state.status === "error" && (
                <StateBox
                    state="error"
                    title="Could not load Radar"
                    detail={state.error}
                    action={{ label: "Retry", run: store.reload, retry: true }}
                />
            )}
            {state.status === "ready" && mode === "feed" && (
                <div class="radar-feed-content">
                    <FilterBar filter={filter} onFilter={setPicked} counts={buckets.counts} />
                    <FeedBody filter={filter} buckets={buckets} handlers={handlers} />
                </div>
            )}
            {state.status === "ready" && mode === "triage" && (
                <TriageView
                    queue={orderTriage(buckets.inbox, cleanSkipped)}
                    step={step}
                    onSkip={onSkip}
                    onBack={() => setMode("feed")}
                    handlers={handlers}
                />
            )}
        </div>
    );
}
