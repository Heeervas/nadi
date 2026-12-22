/**
 * Radar cards: the stored shape, the six declarative blocks' validation, and the changes the `radar_card` tool and the
 * owner's routes share. A card holds references and small live values, never a copy of a transcript or an artifact.
 */
import type { JsonObject } from "@earendil-works/pi-durable";

export const ROLES = ["inbox", "reference"] as const;
export const STATUSES = ["active", "snoozed", "dismissed", "archived"] as const;
export const CATEGORIES = [
    "decision",
    "alert",
    "dashboard",
    "status",
    "checklist",
    "info",
] as const;
export const SURFACES = ["default", "accent", "receipt"] as const;
export const CARD_ACTIONS = [
    "pin",
    "unpin",
    "dismiss",
    "restore",
    "toggle-check",
    "mute",
    "unmute",
    "custom",
    "useful",
    "not-today",
    "stop-these",
] as const;
/** The owner's word on a proactive card, as `x.nadi.pulse-log` stores it. */
export type CardFeedback = "useful" | "not_today" | "stop_these";
const TONES = ["neutral", "info", "warn", "danger", "ok"] as const;
const KPI_TONES = ["neutral", "ok", "warn", "danger"] as const;
const ACTION_KINDS = ["pin", "dismiss", "open-session", "open-artifact", "custom"] as const;
const ACTION_TONES = ["primary", "default", "danger"] as const;

/** Cards still in play (active, snoozed or pinned), closed ones kept for restore, recent call receipts, and card bounds. */
export const LIMITS = {
    live: 200,
    closed: 100,
    blocks: 12,
    calls: 200,
    dataBytes: 32_768,
} as const;

type Tone = (typeof TONES)[number];
export type RadarCardRole = (typeof ROLES)[number];
export type RadarCardStatus = (typeof STATUSES)[number];
export type RadarCardCategory = (typeof CATEGORIES)[number];
export type RadarCardSurface = (typeof SURFACES)[number];
export type CardAction = (typeof CARD_ACTIONS)[number];
export type DeclarativeBlock =
    | {
          type: "header";
          title: string;
          subtitle?: string;
          badge?: string;
          tone?: Tone;
          meta?: string;
      }
    | { type: "key-value"; rows: { label: string; value: string; mono?: boolean }[] }
    | {
          type: "kpi-row";
          items: {
              label: string;
              value: string;
              delta?: string;
              tone?: (typeof KPI_TONES)[number];
          }[];
      }
    | { type: "checklist"; items: { id: string; label: string; done: boolean }[] }
    | {
          type: "action-bar";
          actions: {
              id: string;
              label: string;
              kind: (typeof ACTION_KINDS)[number];
              tone?: (typeof ACTION_TONES)[number];
              payload?: string;
          }[];
      }
    | { type: "draft"; title: string; text: string; meta?: string; expanded?: boolean };
/** The artifact a card opens: always in the conversation that named it, never one the model nominates. */
export type ArtifactRef = { conversationId: number; artifactId: string };
/** The routine that refreshes a card, in its home conversation. */
export type RefreshRef = { home: number; scheduleId: string };
export type RadarCard = {
    id: string;
    role: RadarCardRole;
    category: RadarCardCategory;
    sourceKey?: string;
    /** What a proactive card is about, as a short slug (`topicOf`): the owner's feedback mutes or snoozes it. */
    topic?: string;
    /** The owner's last feedback on the card. */
    feedback?: CardFeedback;
    /** A snoozed card shows again from then on. */
    snoozedUntil?: number;
    botId?: string;
    bot?: string;
    sessionId?: number;
    /** Legacy: read through `resolveArtifactRef`. */
    artifactId?: string;
    /** Legacy: read through `resolveRefreshRef`. */
    refreshScheduleId?: string;
    artifactRef?: ArtifactRef;
    refreshRef?: RefreshRef;
    /** Omitted means declarative. */
    renderMode?: "declarative" | "widget";
    /** Presentation surface for declarative cards; omitted means `"default"`. */
    surface?: RadarCardSurface;
    /** A small plain JSON object for the card's renderer, at most `LIMITS.dataBytes` UTF-8 bytes. */
    data?: JsonObject;
    title: string;
    summary?: string;
    blocks: DeclarativeBlock[];
    status: RadarCardStatus;
    pinned: boolean;
    muted?: boolean;
    rev: number;
    createdAt: number;
    updatedAt: number;
    /** When the bot last changed what the card says; owner actions (pin, mute, checks) leave it. */
    contentUpdatedAt?: number;
    sourceUpdatedAt?: number;
    layout?: { col: number; row: number; w?: number; h?: number; order?: number };
};
export type CallReceipt = {
    cardId: string;
    action: "created" | "updated" | "pinned" | "dismissed";
};
export type RadarState = {
    cards: Record<string, RadarCard>;
    calls?: Record<string, CallReceipt>;
};
/** Who posts through the tool: a bot's cards belong to its stable `botId`; a plain session's belong to its `sessionId`. */
export type Emitter = { botId?: string; bot?: string; sessionId: number };
export type UpsertInput = Partial<
    Pick<
        RadarCard,
        | "role"
        | "category"
        | "sourceKey"
        | "topic"
        | "artifactId"
        | "refreshRef"
        | "title"
        | "summary"
        | "blocks"
        | "sourceUpdatedAt"
        | "renderMode"
        | "surface"
        | "data"
    >
> & { id?: string; pin?: boolean };
export type ActionRequest = {
    action: CardAction;
    blockIndex?: number;
    itemId?: string;
    actionId?: string;
};

/** Input that does not fit: the tool reports it to the model, a route answers 400. */
export class RadarInputError extends Error {}

const bad = (message: string) => new RadarInputError(message);
const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function ensure(ok: boolean, message: string): asserts ok {
    if (!ok) {
        throw bad(message);
    }
}

type Check = (value: unknown, where: string) => unknown;

const text =
    (max: number): Check =>
    (value, where) => {
        ensure(typeof value === "string" && value.trim() !== "", `${where} must be nonempty text.`);
        ensure(value.length <= max, `${where} is longer than ${max} characters.`);

        return value;
    };

const oneOf =
    (values: readonly string[]): Check =>
    (value, where) => {
        ensure(
            typeof value === "string" && values.includes(value),
            `${where} must be one of: ${values.join(", ")}.`,
        );

        return value;
    };

const flag: Check = (value, where) => {
    ensure(typeof value === "boolean", `${where} must be true or false.`);

    return value;
};

const optional =
    (check: Check): Check =>
    (value, where) =>
        value === undefined ? undefined : check(value, where);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

const id: Check = (value, where) => {
    ensure(
        typeof value === "string" && ID.test(value),
        `${where} must be an id: letters, digits, _ . : - (up to 64).`,
    );

    return value;
};

/**
 * A topic as the pulse log keeps it and the pulse's `[TOPIC: …]` writes it: lowercase letters, digits, `_ . -`, up
 * to 60. Accents drop, anything else becomes `-`; undefined when nothing is left.
 */
export function topicOf(value: string) {
    const slug = value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, "-")
        .replace(/^[-.]+/, "")
        .slice(0, 60)
        .replace(/[-.]+$/, "");

    return slug === "" ? undefined : slug;
}

const topic: Check = (value, where) => {
    const slug = topicOf(text(60)(value, where) as string);

    ensure(slug !== undefined, `${where} needs a letter or digit.`);

    return slug;
};

const positiveInt: Check = (value, where) => {
    ensure(
        Number.isSafeInteger(value) && (value as number) > 0,
        `${where} must be a time in milliseconds.`,
    );

    return value;
};

/** A copy of `value` with only `shape`'s fields, each checked; a field it does not know is an error. */
function record(value: unknown, shape: Record<string, Check>, where: string) {
    ensure(isObject(value), `${where} must be an object.`);
    const extra = Object.keys(value).find((key) => !Object.hasOwn(shape, key));

    ensure(extra === undefined, `${where}.${extra} is not a field here.`);
    const copy: Record<string, unknown> = {};

    for (const [key, check] of Object.entries(shape)) {
        const checked = check(value[key], `${where}.${key}`);

        if (checked !== undefined) {
            copy[key] = checked;
        }
    }

    return copy;
}

const list =
    (shape: Record<string, Check>, max: number, unique?: string): Check =>
    (value, where) => {
        ensure(
            Array.isArray(value) && value.length > 0 && value.length <= max,
            `${where} must be a list of 1 to ${max}.`,
        );
        const rows = value.map((each, index) => record(each, shape, `${where}[${index}]`));

        ensure(
            unique === undefined || new Set(rows.map((row) => row[unique])).size === rows.length,
            `${where}: each ${unique} must be unique.`,
        );

        return rows;
    };

const BLOCKS: Readonly<Record<DeclarativeBlock["type"], Record<string, Check>>> = {
    header: {
        title: text(120),
        subtitle: optional(text(200)),
        badge: optional(text(40)),
        tone: optional(oneOf(TONES)),
        meta: optional(text(120)),
    },
    "key-value": {
        rows: list({ label: text(80), value: text(300), mono: optional(flag) }, 20),
    },
    "kpi-row": {
        items: list(
            {
                label: text(60),
                value: text(40),
                delta: optional(text(40)),
                tone: optional(oneOf(KPI_TONES)),
            },
            4,
        ),
    },
    checklist: { items: list({ id, label: text(200), done: flag }, 30, "id") },
    "action-bar": {
        actions: list(
            {
                id,
                label: text(40),
                kind: oneOf(ACTION_KINDS),
                tone: optional(oneOf(ACTION_TONES)),
                payload: optional(text(500)),
            },
            4,
            "id",
        ),
    },
    draft: {
        title: text(120),
        text: text(8000),
        meta: optional(text(120)),
        expanded: optional(flag),
    },
};

/** A plain JSON object, copied, within `LIMITS.dataBytes` UTF-8 bytes. */
const jsonData: Check = (value, where) => {
    ensure(isObject(value), `${where} must be a JSON object.`);
    const json = JSON.stringify(value);

    ensure(
        Buffer.byteLength(json, "utf8") <= LIMITS.dataBytes,
        `${where} is larger than ${LIMITS.dataBytes} bytes.`,
    );

    return JSON.parse(json) as unknown;
};

/** The blocks, each rebuilt from its own type's fields: what the model sent is never stored as it is. */
export function parseBlocks(value: unknown): DeclarativeBlock[] {
    ensure(
        Array.isArray(value) && value.length <= LIMITS.blocks,
        `blocks must be a list of at most ${LIMITS.blocks}.`,
    );

    return value.map((block, index) => {
        const where = `blocks[${index}]`;
        const type = oneOf(Object.keys(BLOCKS))(
            isObject(block) ? block.type : undefined,
            `${where}.type`,
        ) as DeclarativeBlock["type"];

        return record(block, { type: () => type, ...BLOCKS[type] }, where) as DeclarativeBlock;
    });
}

/** The tool's upsert fields, checked before anything is written. */
export function parseUpsert(args: Record<string, unknown>, refreshHome?: number): UpsertInput {
    const { refreshScheduleId, ...checked } = record(
        args,
        {
            op: () => undefined,
            id: optional(id),
            sourceKey: optional(text(200)),
            topic: optional(topic),
            role: optional(oneOf(ROLES)),
            category: optional(oneOf(CATEGORIES)),
            title: optional(text(120)),
            summary: optional(text(500)),
            blocks: optional(parseBlocks),
            artifactId: optional(text(120)),
            refreshScheduleId: optional(text(120)),
            sourceUpdatedAt: optional(positiveInt),
            renderMode: optional(oneOf(["declarative", "widget"])),
            surface: optional(oneOf(SURFACES)),
            data: optional(jsonData),
            pin: optional(flag),
        },
        "radar_card",
    ) as UpsertInput & { refreshScheduleId?: string };

    if (refreshScheduleId !== undefined) {
        ensure(
            refreshHome !== undefined,
            "refreshScheduleId must identify an available program routine you can use.",
        );
        checked.refreshRef = { home: refreshHome, scheduleId: refreshScheduleId };
    }

    checkRole(checked.role, checked.category);

    return checked;
}

const inboxCategory = (category: RadarCardCategory) =>
    category === "decision" || category === "alert";
const checkRole = (role: RadarCardRole | undefined, category: RadarCardCategory | undefined) =>
    ensure(
        role !== "inbox" || category === undefined || inboxCategory(category),
        "Inbox cards are decisions or alerts: use role reference for anything else.",
    );
const live = (card: RadarCard) =>
    card.status === "active" || card.status === "snoozed" || card.pinned;

/** The card's artifact: its stored reference, else a legacy `artifactId` in the chat that made the card. */
export function resolveArtifactRef(card: RadarCard): ArtifactRef | undefined {
    return (
        card.artifactRef ??
        (card.artifactId !== undefined && card.sessionId !== undefined
            ? { conversationId: card.sessionId, artifactId: card.artifactId }
            : undefined)
    );
}

/** The card's refreshing routine: its stored reference, else a legacy `refreshScheduleId` in the chat that made it. */
export function resolveRefreshRef(card: RadarCard): RefreshRef | undefined {
    return (
        card.refreshRef ??
        (card.refreshScheduleId !== undefined && card.sessionId !== undefined
            ? { home: card.sessionId, scheduleId: card.refreshScheduleId }
            : undefined)
    );
}

/**
 * The stored fields an upsert writes: only artifacts are bound to the calling chat, and every upsert is new content.
 * `pin` is not stored as it is: the caller applies it.
 */
function contentFields(input: UpsertInput, by: Emitter, now: number) {
    const { id: _id, pin: _pin, artifactId, ...fields } = input;

    return {
        ...fields,
        ...(artifactId !== undefined
            ? { artifactRef: { conversationId: by.sessionId, artifactId } }
            : {}),
        contentUpdatedAt: now,
    };
}

export const owns = (card: RadarCard, by: Emitter) =>
    by.botId !== undefined
        ? card.botId === by.botId
        : card.botId === undefined && card.sessionId === by.sessionId;

function ensureLiveCapacity(state: RadarState) {
    ensure(
        Object.values(state.cards).filter(live).length < LIMITS.live,
        `The Radar holds ${LIMITS.live} open cards: dismiss some first.`,
    );
}

/** One of the emitter's cards, by id or by source key; none when neither is given or matches. */
export function emitterCard(
    state: RadarState,
    by: Emitter,
    find: { id?: string; sourceKey?: string },
) {
    if (find.id !== undefined) {
        const card = Object.hasOwn(state.cards, find.id) ? state.cards[find.id] : undefined;

        ensure(
            card !== undefined && owns(card, by),
            `There is no card ${find.id} of yours: omit id to make one.`,
        );

        return card;
    }

    return find.sourceKey === undefined
        ? undefined
        : Object.values(state.cards).find(
              (card) => card.sourceKey === find.sourceKey && owns(card, by),
          );
}

/**
 * Create a card, or update the emitter's card with the same id or source key in place: its id, pin, layout, status
 * and creation stay. `newId` comes from the call, so a replayed call without a receipt still finds its card.
 */
export function upsertCard(
    state: RadarState,
    input: UpsertInput,
    by: Emitter,
    newId: string,
    now: number,
) {
    const found =
        emitterCard(state, by, input) ??
        (Object.hasOwn(state.cards, newId) ? state.cards[newId] : undefined);

    if (found === undefined) {
        return { card: createCard(state, input, by, newId, now), action: "created" } as const;
    }

    checkUpdate(state, found, input, by);
    Object.assign(found, contentFields(input, by, now), {
        ...(by.bot !== undefined ? { bot: by.bot } : {}),
        ...(input.pin === true ? { pinned: true } : {}),
        rev: (found.rev ?? 0) + 1,
        updatedAt: now,
    });

    return { card: found, action: found.id === newId ? "created" : "updated" } as const;
}

/** An update must keep source keys unique, roles consistent, and room for a closed card it pins. */
function checkUpdate(state: RadarState, found: RadarCard, input: UpsertInput, by: Emitter) {
    if (input.sourceKey !== undefined && input.sourceKey !== found.sourceKey) {
        const clash = Object.values(state.cards).find(
            (card) => card.id !== found.id && card.sourceKey === input.sourceKey && owns(card, by),
        );

        ensure(
            clash === undefined,
            `sourceKey ${input.sourceKey} already belongs to card ${clash?.id}.`,
        );
    }

    checkRole(input.role ?? found.role, input.category ?? found.category);

    if (input.pin === true && !live(found)) {
        ensureLiveCapacity(state);
    }
}

function createCard(state: RadarState, input: UpsertInput, by: Emitter, id: string, now: number) {
    ensure(input.title !== undefined, "A new card needs a title.");
    ensureLiveCapacity(state);
    const category = input.category ?? (input.role === "inbox" ? "decision" : "info");
    const role = input.role ?? (inboxCategory(category) ? "inbox" : "reference");

    checkRole(role, category);
    const card: RadarCard = {
        ...contentFields(input, by, now),
        id,
        title: input.title,
        role,
        category,
        ...by,
        blocks: input.blocks ?? [],
        status: "active",
        pinned: input.pin ?? false,
        rev: 1,
        createdAt: now,
        updatedAt: now,
    };

    state.cards[id] = card;

    return card;
}

function rememberCall(state: RadarState, callKey: string, receipt: CallReceipt) {
    const calls = (state.calls ??= {});

    calls[callKey] = receipt;
    const keys = Object.keys(calls);

    for (const stale of keys.slice(0, Math.max(0, keys.length - LIMITS.calls))) {
        delete calls[stale];
    }
}

/**
 * A tool call's change, in its transaction: an upsert, or a pin or dismiss of one of the emitter's cards.
 * Replaying the same `callKey` returns its committed receipt without reapplying the mutation.
 */
export function toolChange(
    state: RadarState,
    args: { op: "upsert" | "pin" | "dismiss"; id?: string; sourceKey?: string },
    { refreshHome, ...by }: Emitter & { refreshHome?: number },
    callKey: string,
    newId: string,
    now: number,
) {
    const previous =
        state.calls !== undefined && Object.hasOwn(state.calls, callKey)
            ? state.calls[callKey]
            : undefined;

    if (previous !== undefined) {
        const existing = Object.hasOwn(state.cards, previous.cardId)
            ? state.cards[previous.cardId]
            : undefined;

        return {
            card: existing,
            cardId: previous.cardId,
            action: previous.action,
            replayed: true,
        } as const;
    }

    if (args.op === "upsert") {
        const done = upsertCard(state, parseUpsert(args, refreshHome), by, newId, now);

        rememberCall(state, callKey, { cardId: done.card.id, action: done.action });

        return { card: done.card, cardId: done.card.id, action: done.action, replayed: false };
    }

    const card = emitterCard(state, by, args);

    ensure(card !== undefined, "Give the id or sourceKey of one of your cards.");
    applyAction(state, card, { action: args.op }, now);
    pruneClosed(state);
    const action = args.op === "pin" ? ("pinned" as const) : ("dismissed" as const);

    rememberCall(state, callKey, { cardId: card.id, action });

    return { card, cardId: card.id, action, replayed: false };
}

/** A card in the list the tool gives back: enough to address it, without its blocks. */
export const briefCard = ({ id, title, category, role, status, pinned, sourceKey }: RadarCard) => ({
    id,
    title,
    category,
    role,
    status,
    pinned,
    sourceKey,
});

/** The action a route was sent, checked: unknown actions and missing fields are errors. */
export function parseAction(body: Readonly<Record<string, unknown>>): ActionRequest {
    const action = oneOf(CARD_ACTIONS)(body.action, "action") as CardAction;

    if (action === "toggle-check") {
        ensure(
            Number.isSafeInteger(body.blockIndex) && (body.blockIndex as number) >= 0,
            "blockIndex must be a block's index.",
        );

        return {
            action,
            blockIndex: body.blockIndex as number,
            itemId: id(body.itemId, "itemId") as string,
        };
    }

    return action === "custom"
        ? { action, actionId: id(body.actionId, "actionId") as string }
        : { action };
}

function toggle(card: RadarCard, blockIndex: number, itemId: string) {
    const block = card.blocks[blockIndex];
    const item =
        block?.type === "checklist" ? block.items.find((each) => each.id === itemId) : undefined;

    ensure(item !== undefined, `Block ${blockIndex} has no checklist item ${itemId}.`);
    item.done = !item.done;
}

function ackCustom(card: RadarCard, actionId: string) {
    const known = card.blocks.some(
        (block) =>
            block.type === "action-bar" &&
            block.actions.some((each) => each.id === actionId && each.kind === "custom"),
    );

    ensure(known, `This card has no custom action ${actionId}.`);

    return { acknowledged: actionId };
}

/** What each feedback action stores. */
export const FEEDBACK = {
    useful: "useful",
    "not-today": "not_today",
    "stop-these": "stop_these",
} as const satisfies Partial<Record<CardAction, CardFeedback>>;
export type FeedbackAction = keyof typeof FEEDBACK;

export const isFeedbackAction = (action: CardAction): action is FeedbackAction =>
    Object.hasOwn(FEEDBACK, action);

/** The next local midnight on this server: "not today" ends there. */
export function nextLocalMidnight(now: number) {
    const at = new Date(now);

    at.setHours(24, 0, 0, 0);

    return at.getTime();
}

const due = (card: RadarCard, now: number) =>
    card.status === "snoozed" && card.snoozedUntil !== undefined && card.snoozedUntil <= now;

/** A snoozed card whose time has come is active again, its Not today spent. */
export function wake(card: RadarCard, now: number) {
    if (due(card, now)) {
        card.status = "active";
        delete card.snoozedUntil;

        if (card.feedback === "not_today") {
            delete card.feedback;
        }
    }

    return card;
}

/** The card as a read sees it: a woken copy when its snooze has ended, else the card itself. */
const awake = (card: RadarCard, now: number) => (due(card, now) ? wake({ ...card }, now) : card);

/** Useful keeps the card in view; Not today snoozes it to midnight; Stop these closes it. */
function giveFeedback(card: RadarCard, action: FeedbackAction, now: number) {
    card.feedback = FEEDBACK[action];
    delete card.snoozedUntil;

    if (action === "not-today") {
        Object.assign(card, { status: "snoozed", snoozedUntil: nextLocalMidnight(now) });
    } else if (action === "stop-these") {
        Object.assign(card, { status: "dismissed", pinned: false });
    } else if (card.status === "snoozed") {
        card.status = "active";
    }
}

/** Apply an action to a card in a transaction; `custom` only acknowledges one of the card's own custom actions. */
export function applyAction(
    state: RadarState,
    card: RadarCard,
    request: ActionRequest,
    now: number,
) {
    if (request.action === "custom") {
        return ackCustom(card, request.actionId!);
    }

    if ((request.action === "pin" || request.action === "restore") && !live(card)) {
        ensureLiveCapacity(state);
    }

    if (isFeedbackAction(request.action)) {
        giveFeedback(card, request.action, now);
    }

    switch (request.action) {
        case "toggle-check":
            toggle(card, request.blockIndex!, request.itemId!);
            break;
        case "pin":
        case "unpin":
            card.pinned = request.action === "pin";
            break;
        case "dismiss":
            Object.assign(card, { status: "dismissed", pinned: false });
            break;
        case "restore":
            card.status = "active";
            delete card.snoozedUntil;
            break;
        case "mute":
            card.muted = true;
            break;
        case "unmute":
            delete card.muted;
    }

    card.rev = (card.rev ?? 0) + 1;
    card.updatedAt = now;

    return {};
}

/** Drop the oldest closed cards past the bound: the document stays small however long it runs. */
export function pruneClosed(state: RadarState) {
    const closed = Object.values(state.cards)
        .filter((card) => !live(card))
        .sort((a, b) => b.updatedAt - a.updatedAt);

    for (const card of closed.slice(LIMITS.closed)) {
        delete state.cards[card.id];
    }
}

export type CardFilter = {
    status?: RadarCardStatus;
    role?: RadarCardRole;
    sessionId?: number;
    pinned?: boolean;
};

/** When a card's content last changed: owner actions never move it in a list. */
const contentTime = (card: RadarCard) => card.contentUpdatedAt ?? card.updatedAt;

/** Cards matching every given filter, the newest content first. */
export function listCards(
    state: RadarState | undefined,
    filter: CardFilter & { by?: Emitter },
    now = Date.now(),
) {
    return Object.values(state?.cards ?? {})
        .map((card) => awake(card, now))
        .filter(
            (card) =>
                (filter.by === undefined || owns(card, filter.by)) &&
                (filter.status === undefined || card.status === filter.status) &&
                (filter.role === undefined || card.role === filter.role) &&
                (filter.sessionId === undefined || card.sessionId === filter.sessionId) &&
                (filter.pinned === undefined || card.pinned === filter.pinned),
        )
        .sort((a, b) => contentTime(b) - contentTime(a));
}

/** The route's query filters, checked. */
export function parseFilter(query: URLSearchParams): CardFilter {
    const filter: CardFilter = {};

    const pick = <K extends keyof CardFilter>(key: K, parse: (raw: string) => CardFilter[K]) => {
        const raw = query.get(key);

        if (raw !== null) {
            filter[key] = parse(raw);
        }
    };

    pick("status", (v) => oneOf(STATUSES)(v, "status") as RadarCardStatus);
    pick("role", (v) => oneOf(ROLES)(v, "role") as RadarCardRole);
    pick("sessionId", (v) => {
        ensure(/^[1-9]\d{0,15}$/.test(v), "sessionId must be a session's number.");

        return Number(v);
    });
    pick("pinned", (v) => oneOf(["true", "false"])(v, "pinned") === "true");

    return filter;
}
