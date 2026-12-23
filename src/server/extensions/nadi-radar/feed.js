// Generated from src/server/extensions/nadi-radar/feed.tsx by scripts/build-tsx.mjs — do not edit directly.
// Radar Home page: Feed (Inbox + Pinned with filters) and 1-by-1 stacked Triage, hydrated from one collection fetch.
import { Fragment, h } from "preact";
import { useEffect, useState } from "preact/hooks";
import { PinnedGrid } from "./grid.js";
import { artifactDestination, RadarCardView } from "./blocks.js";
const FILTERS = [
    ["all", "All"],
    ["inbox", "Inbox"],
    ["pinned", "Pinned"],
    ["dismissed", "Dismissed"],
];
const EMPTY_COPY = {
    all: ["Todo al día", "Active decisions, alerts, and pinned cards appear here."],
    inbox: ["Todo al día", "No pending decisions or alerts in your inbox."],
    pinned: ["No pinned cards", "Pin a dashboard or reference card to keep it on Home."],
    dismissed: ["No dismissed cards", "Dismissed cards stay here to restore."],
};
const contentTime = (card) => card.contentUpdatedAt ?? card.updatedAt;

export const isInboxQueueCard = (card) =>
    card.status === "active" &&
    card.role === "inbox" &&
    !card.pinned &&
    (card.category === "decision" || card.category === "alert");
/** A bot's proactive Inbox card takes the owner's feedback (`feedback.ts` on the server). */
export const takesFeedback = (card) =>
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
];

export const isPinnedCard = (card) =>
    card.pinned && card.status !== "dismissed" && card.status !== "archived";

export const actionBody = (card, action) => {
    if (action.kind === "custom") {
        return { action: "custom", actionId: action.id };
    }

    const flip = {
        pin: card.pinned ? "unpin" : "pin",
        dismiss: card.status === "dismissed" ? "restore" : "dismiss",
    };

    return { action: flip[action.kind] };
};

/** The card's artifact, or the one its button names, in the chat that set the reference (else the card's own). */
export function openCardArtifact(nadi, card, action) {
    const ref = card.artifactRef;
    const conversationId = ref?.conversationId ?? card.sessionId;
    const id = artifactDestination(action, ref);

    return (
        conversationId !== undefined &&
        id !== undefined &&
        nadi.openArtifact({ conversationId, id })
    );
}

const byContentTime = (cards) => [...cards].sort((a, b) => contentTime(b) - contentTime(a));

function orderTriage(inbox, skipped) {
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

function dropKey(map, key) {
    if (!(key in map)) {
        return map;
    }

    const next = { ...map };

    delete next[key];

    return next;
}

function useFeedMutations(props) {
    const { nadi, store, subscribeCards } = props;
    const [busy, setBusy] = useState({});
    const [errors, setErrors] = useState({});

    useEffect(
        () => subscribeCards((card) => setErrors((prev) => dropKey(prev, card.id))),
        [subscribeCards],
    );

    const mutate = (cardId, body, path = "action") => {
        setBusy((prev) => ({ ...prev, [cardId]: true }));
        setErrors((prev) => dropKey(prev, cardId));
        nadi.api(`cards/${encodeURIComponent(cardId)}/${path}`, body)
            .then(
                (done) => store.apply(done.card),
                (err) =>
                    setErrors((prev) => ({ ...prev, [cardId]: err.message || "Action failed." })),
            )
            .finally(() => setBusy((prev) => dropKey(prev, cardId)));
    };

    const onAction = (card, action) => {
        if (action.kind === "open-session") {
            return card.sessionId !== undefined && nadi.openConversation(card.sessionId);
        }

        return action.kind === "open-artifact"
            ? openCardArtifact(nadi, card, action)
            : mutate(card.id, actionBody(card, action));
    };

    const onToggleCheck = (card, blockIndex, itemId) =>
        mutate(card.id, { action: "toggle-check", blockIndex, itemId });

    return { ...props, busy, errors, mutate, onAction, onToggleCheck };
}

function FeedHeader(props) {
    const { mode, onMode, inboxCount } = props;

    return h(
        "header",
        { class: "radar-feed-head", "data-part": "radar-feed-head" },
        h(
            "div",
            { class: "radar-feed-title" },
            h("h1", null, "Radar"),
            inboxCount > 0 &&
                h(
                    "span",
                    { class: "radar-count-pill", "data-part": "radar-inbox-count" },
                    inboxCount,
                ),
        ),
        h(
            "div",
            { class: "radar-mode-toggle", role: "group", "aria-label": "Radar view mode" },
            ["feed", "triage"].map((key) =>
                h(
                    "button",
                    {
                        key: key,
                        type: "button",
                        class: `radar-mode-btn${mode === key ? " on" : ""}`,
                        "data-radar-mode": key,
                        "aria-pressed": mode === key,
                        onClick: () => onMode(key),
                    },
                    key === "feed" ? "Feed" : "Triage",
                    key === "triage" &&
                        inboxCount > 0 &&
                        h("span", { class: "radar-mode-badge" }, inboxCount),
                ),
            ),
        ),
    );
}

function FilterBar(props) {
    const { filter, onFilter, counts } = props;

    return h(
        "div",
        { class: "radar-filters", role: "group", "aria-label": "Filter Radar cards" },
        FILTERS.map(([key, label]) =>
            h(
                "button",
                {
                    key: key,
                    type: "button",
                    class: `radar-filter-pill${filter === key ? " on" : ""}`,
                    "data-radar-filter": key,
                    "aria-pressed": filter === key,
                    onClick: () => onFilter(key),
                },
                h("span", null, label),
                key !== "all" &&
                    counts[key] > 0 &&
                    h("span", { class: "radar-filter-count" }, counts[key]),
            ),
        ),
    );
}

function FeedbackRow({ card, handlers }) {
    const { nadi, busy, mutate } = handlers;

    return h(
        "div",
        {
            class: "radar-feedback",
            role: "group",
            "aria-label": "Feedback",
            "data-part": "radar-feedback",
        },
        FEEDBACK_BUTTONS.map(({ action, stored, label, hint, path }) =>
            h(
                "button",
                {
                    key: action,
                    type: "button",
                    class: "radar-feedback-btn",
                    "data-feedback": action,
                    title: hint,
                    "aria-pressed": card.feedback === stored,
                    disabled: busy[card.id],
                    onClick: () => mutate(card.id, { action }),
                },
                h(nadi.Icon, { path: path, size: 15 }),
                h("span", null, label),
            ),
        ),
    );
}

/** Cards, each live with its controls; Open chat unless they are in that chat. */
function CardList({ cards, handlers, currentConversationId, pinned = false, feedback = false }) {
    const { nadi, store, busy } = handlers;

    const share = ({ id, sessionId: roomId, roomShare, rev }) => {
        const shared = !!roomShare;

        return h(
            "button",
            {
                type: "button",
                class: "icon-button radar-icon-btn",
                title: shared ? "Stop sharing in People" : "Share in People",
                "aria-label": shared ? "Shared" : "Share in People",
                "aria-pressed": shared,
                disabled: busy[id],
                onClick: () => handlers.mutate(id, { roomId, shared: !shared, rev }, "share"),
            },
            h(nadi.Icon, { name: "users", size: 16 }),
        );
    };

    const draw = (card, controls) =>
        h(RadarCardView, {
            key: card.id,
            card: card,
            currentConversationId: currentConversationId,
            busy: Boolean(busy[card.id]),
            note: handlers.errors[card.id],
            onAction: (action) => handlers.onAction(card, action),
            onToggleCheck: (bi, itemId) => handlers.onToggleCheck(card, bi, itemId),
            widgetSlot: handlers.renderWidget?.(card),
            headerExtra: h(Fragment, null, controls, handlers.renderRefresh?.(card)),
            toolsExtra: card.sessionId !== undefined ? share(card) : null,
            footer:
                feedback && takesFeedback(card)
                    ? h(FeedbackRow, { card: card, handlers: handlers })
                    : null,
        });

    return pinned
        ? h(PinnedGrid, { cards: cards, nadi: nadi, apply: store.applyLayout, draw: draw })
        : h(
              "div",
              { class: "radar-list" },
              cards.map((card) => draw(card)),
          );
}

function FeedSection(props) {
    const { id, title, cards, handlers } = props;

    if (cards.length === 0) {
        return null;
    }

    return h(
        "section",
        { class: "radar-section", "data-radar-section": id },
        h(
            "div",
            { class: "radar-section-head" },
            h("h2", null, title),
            h("span", { class: "radar-section-count" }, cards.length),
        ),
        h(CardList, {
            cards: cards,
            handlers: handlers,
            pinned: id === "pinned",
            feedback: id === "inbox",
        }),
    );
}

function StateBox({ state, title, detail, nadi, action }) {
    const role = state === "error" ? "alert" : state === "loading" ? "status" : undefined;

    return h(
        "div",
        {
            class: `radar-state${state === "error" ? " radar-state-error" : ""}`,
            "data-state": state,
            role: role,
        },
        state === "loading" && nadi && h(nadi.Spinner, null),
        state === "loading"
            ? h("span", null, title)
            : h("strong", { class: "radar-state-title" }, title),
        detail && h("p", { class: "muted small" }, detail),
        action &&
            h(
                "button",
                {
                    type: "button",
                    class: "button small",
                    "data-radar-retry": action.retry ? "" : undefined,
                    onClick: action.run,
                },
                action.label,
            ),
    );
}

function FeedBody(props) {
    const { filter, buckets, handlers } = props;
    const [emptyTitle, emptyDetail] = EMPTY_COPY[filter];

    if (filter !== "all") {
        const list = buckets[filter];
        const heading = FILTERS.find(([key]) => key === filter)?.[1] ?? filter;

        return list.length > 0
            ? h(FeedSection, { id: filter, title: heading, cards: list, handlers: handlers })
            : h(StateBox, { state: "empty", title: emptyTitle, detail: emptyDetail });
    }

    if (buckets.inbox.length === 0 && buckets.pinned.length === 0) {
        return h(StateBox, { state: "empty", title: emptyTitle, detail: emptyDetail });
    }

    return h(
        "div",
        { class: "radar-sections" },
        h(FeedSection, { id: "inbox", title: "Inbox", cards: buckets.inbox, handlers: handlers }),
        h(FeedSection, {
            id: "pinned",
            title: "Pinned",
            cards: buckets.pinned,
            handlers: handlers,
        }),
    );
}

function TriageDock(props) {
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
    ];

    return h(
        "div",
        { class: "radar-triage-actions", "data-part": "radar-triage-actions" },
        items.map(([id, label, primary, off, run]) =>
            h(
                "button",
                {
                    key: id,
                    type: "button",
                    class: `button${primary ? " primary" : ""}`,
                    "data-triage-action": id,
                    disabled: off,
                    onClick: run,
                },
                label,
            ),
        ),
    );
}

function TriageView({ queue, step, onSkip, onBack, handlers }) {
    const current = queue[0];

    if (current === undefined) {
        return h(
            "div",
            { class: "radar-triage-empty", "data-radar-triage-empty": "" },
            h(StateBox, {
                state: "empty",
                title: "Todo al d\u00EDa",
                detail: "Every pending decision and alert has been triaged.",
                action: { label: "Back to Feed", run: onBack },
            }),
        );
    }

    const isBusy = Boolean(handlers.busy[current.id]);
    const depth = Math.min(queue.length, 3);

    return h(
        "div",
        { class: "radar-triage", "data-part": "radar-triage" },
        h(
            "div",
            { class: "radar-triage-meta" },
            h(
                "span",
                { class: "radar-triage-counter", "data-radar-triage-counter": "" },
                (step % queue.length) + 1,
                " / ",
                queue.length,
            ),
            h("span", { class: "muted small" }, "Inbox triage"),
        ),
        h(
            "div",
            { class: "radar-triage-stack", "data-depth": depth },
            depth > 2 && h("div", { class: "radar-triage-under layer-2", "aria-hidden": "true" }),
            depth > 1 && h("div", { class: "radar-triage-under layer-1", "aria-hidden": "true" }),
            h(
                "div",
                { class: "radar-triage-top" },
                h(RadarCardView, {
                    key: current.id,
                    card: current,
                    busy: isBusy,
                    note: handlers.errors[current.id],
                    onAction: (action) => handlers.onAction(current, action),
                    onToggleCheck: (bi, itemId) => handlers.onToggleCheck(current, bi, itemId),
                    widgetSlot: handlers.renderWidget?.(current),
                    headerExtra: handlers.renderRefresh?.(current),
                }),
            ),
        ),
        h(TriageDock, {
            card: current,
            busy: isBusy,
            canSkip: queue.length > 1,
            onSkip: () => onSkip(current.id),
            mutate: handlers.mutate,
            nadi: handlers.nadi,
        }),
    );
}

function buildBuckets(cards) {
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
function useFeedState(store) {
    const [state, setState] = useState(() => store.read());

    useEffect(() => {
        const stop = store.subscribe(setState);

        setState(store.read());
        store.refresh();

        return stop;
    }, [store]);

    return state;
}

const BOT_CARD_FILTERS = [
    ["all", "All"],
    ["active", "Active"],
    ["pinned", "Pinned"],
    ["dismissed", "Dismissed"],
];

function matchesBotCardFilter(card, filter) {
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

function matchesBotCardQuery(card, needle) {
    if (!needle) {
        return true;
    }

    const haystack = [card.title, card.summary, card.topic, card.sourceKey, card.category]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

    return haystack.includes(needle);
}

function BotShelfCards({ botId, cards, handlers }) {
    const [filter, setFilter] = useState("all");
    const [query, setQuery] = useState("");
    const needle = query.trim().toLowerCase();
    const counts = {
        all: cards.length,
        active: cards.filter((card) => card.status === "active").length,
        pinned: cards.filter(isPinnedCard).length,
        dismissed: cards.filter((card) => card.status === "dismissed").length,
    };
    const shown = cards.filter(
        (card) => matchesBotCardFilter(card, filter) && matchesBotCardQuery(card, needle),
    );

    return h(
        "div",
        {
            class: "radar-session-cards radar-bot-cards",
            "data-part": "radar-session-cards",
            "data-bot-id": botId,
        },
        h(
            "div",
            { class: "radar-bot-controls" },
            h("input", {
                type: "search",
                class: "radar-bot-search",
                placeholder: "Filter cards\u2026",
                "aria-label": "Filter cards",
                value: query,
                onInput: (event) => setQuery(event.currentTarget.value),
            }),
            h(
                "div",
                { class: "radar-filters", role: "group", "aria-label": "Filter bot Radar cards" },
                BOT_CARD_FILTERS.map(([key, label]) =>
                    h(
                        "button",
                        {
                            key: key,
                            type: "button",
                            class: `radar-filter-pill${filter === key ? " on" : ""}`,
                            "data-radar-bot-filter": key,
                            "aria-pressed": filter === key,
                            onClick: () => setFilter(key),
                        },
                        h("span", null, label),
                        counts[key] > 0 && h("span", { class: "radar-filter-count" }, counts[key]),
                    ),
                ),
            ),
        ),
        shown.length === 0
            ? h(StateBox, { state: "empty", title: "No matching cards." })
            : h(CardList, { cards: shown, handlers: handlers, currentConversationId: undefined }),
    );
}

/**
 * One chat's or one bot's cards, for the Shelf: the same live cards as the Radar's, from the same collection (so they
 * show at once), newest first.
 */
export function SessionCards({ conversationId, botId, ...props }) {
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

        return h(StateBox, {
            state: "error",
            title: "Radar cards are unavailable.",
            detail: state.error,
            action: retry,
        });
    }

    if (cards.length === 0) {
        return state.status === "loading"
            ? h(StateBox, { state: "loading", title: "Loading cards\u2026", nadi: nadi })
            : h(StateBox, {
                  state: "empty",
                  title: isBot ? "No cards for this bot yet." : "No cards in this session yet.",
              });
    }

    if (isBot) {
        return h(BotShelfCards, { key: botId, botId: botId, cards: cards, handlers: handlers });
    }

    return h(
        "div",
        { class: "radar-session-cards", "data-part": "radar-session-cards" },
        h(CardList, {
            cards: cards,
            handlers: handlers,
            currentConversationId: conversationId ?? undefined,
        }),
    );
}

/** Radar's Home & Page component: Feed + 1-by-1 stacked Triage, hydrated from one collection fetch. */
export function RadarFeed(props) {
    const { nadi, store } = props;
    const state = useFeedState(store);
    const [mode, setMode] = useState("feed");
    const [picked, setPicked] = useState(null);
    const [skipped, setSkipped] = useState([]);
    const [step, setStep] = useState(0);
    const handlers = useFeedMutations(props);
    const buckets = buildBuckets(state.cards);
    const filter =
        picked ?? (buckets.pinned.length === 0 && buckets.inbox.length > 0 ? "inbox" : "pinned");
    const inboxIds = new Set(buckets.inbox.map((card) => card.id));
    const cleanSkipped = skipped.filter((id) => inboxIds.has(id));

    const onMode = (next) => {
        if (next === "triage" && next !== mode) {
            store.refresh();
        }

        setMode(next);
    };

    const onSkip = (cardId) => {
        setSkipped([...cleanSkipped.filter((id) => id !== cardId), cardId]);
        setStep((at) => at + 1);
    };

    return h(
        "div",
        {
            class: "radar-feed",
            "data-part": "radar-feed",
            "data-mode": mode,
            "data-state": state.status,
        },
        h(FeedHeader, { mode: mode, onMode: onMode, inboxCount: buckets.inbox.length }),
        state.status === "loading" &&
            h(StateBox, { state: "loading", title: "Loading Radar\u2026", nadi: nadi }),
        state.status === "error" &&
            h(StateBox, {
                state: "error",
                title: "Could not load Radar",
                detail: state.error,
                action: { label: "Retry", run: store.reload, retry: true },
            }),
        state.status === "ready" &&
            mode === "feed" &&
            h(
                "div",
                { class: "radar-feed-content" },
                h(FilterBar, { filter: filter, onFilter: setPicked, counts: buckets.counts }),
                h(FeedBody, { filter: filter, buckets: buckets, handlers: handlers }),
            ),
        state.status === "ready" &&
            mode === "triage" &&
            h(TriageView, {
                queue: orderTriage(buckets.inbox, cleanSkipped),
                step: step,
                onSkip: onSkip,
                onBack: () => setMode("feed"),
                handlers: handlers,
            }),
    );
}
