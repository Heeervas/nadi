import { createHash, randomUUID } from "node:crypto";
import { defineDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { ExtensionWeb, WebRequest } from "../../extension-runtime/host.ts";
import { ownerOf } from "../../nadi/bots/owner.ts";
import { HttpError } from "../../runtime/errors.ts";
import { rebased, ScheduleDoc, type Schedule } from "../../storage/docs.ts";
import { validateProgramChat } from "../../triggers/program-access.ts";
import {
    parseUpsert,
    resolveArtifactRef,
    resolveRefreshRef,
    type CardAction,
    type Emitter,
    type RadarCard,
    type RadarState,
    wake,
} from "./cards.ts";

export const RadarDoc = defineDoc<RadarState>({
    kind: "x.nadi-radar.state",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ cards: {}, calls: {} }),
});

/** A copy for the browser, with legacy references resolved and an ended snooze woken: the client never works them out. */
export const plain = (card: RadarCard): RadarCard => {
    const copy = wake(JSON.parse(JSON.stringify(card)) as RadarCard, Date.now());
    const artifactRef = resolveArtifactRef(copy);
    const refreshRef = resolveRefreshRef(copy);

    return {
        ...copy,
        ...(artifactRef ? { artifactRef } : {}),
        ...(refreshRef ? { refreshRef } : {}),
    };
};

export type RefreshContent = Partial<Pick<RadarCard, "title" | "summary" | "blocks" | "data">>;

export function refreshContent(raw: Record<string, unknown>): RefreshContent {
    const keys = Object.keys(raw);

    if (!keys.length || keys.some((key) => !["title", "summary", "blocks", "data"].includes(key))) {
        throw new Error("Expected only Radar card content");
    }

    return parseUpsert(raw);
}

// The schedule's own occurrence survives recovery. Manual/tool runs have distinct namespaces.
export const refreshTarget = (requestId: string) =>
    /-program-radar:(.+):[a-f0-9]{64}$/.exec(requestId)?.[1];

// An item can follow a move only if its id is unambiguous in both versions.
function uniqueTicks(blocks: RadarCard["blocks"]) {
    const unique = new Map<string, boolean | undefined>();

    for (const block of blocks) {
        if (block.type === "checklist") {
            for (const { id, done } of block.items) {
                unique.set(id, unique.has(id) ? undefined : done);
            }
        }
    }

    return unique;
}

function refreshedBlocks(card: RadarCard, blocks: RadarCard["blocks"]) {
    const checks = card.blocks.filter((b) => b.type === "checklist");
    const before = uniqueTicks(checks);
    const after = uniqueTicks(blocks);
    let ordinal = 0;

    return blocks.map((block) => {
        if (block.type !== "checklist") {
            return block;
        }

        const local = checks[ordinal++];

        return {
            ...block,
            items: block.items.map((item) => {
                const prior = local?.items.find(({ id }) => id === item.id);
                const moved = after.get(item.id) !== undefined ? before.get(item.id) : undefined;

                return { ...item, done: prior?.done ?? moved ?? item.done };
            }),
        };
    });
}

async function refreshBot(app: NadiApp, tx: Tx, home: ConversationId, item: Schedule) {
    const spec = item.program;

    if (!spec || spec.trigger || !(await validateProgramChat(app, tx, spec, home))) {
        return undefined;
    }

    return app.sessionMeta(spec.anchor as ConversationId)?.bot?.id;
}

// A schedule id is local to its chat. Prefer the caller, then dedicated homes, never run chats.
function* candidateHomes(app: NadiApp, caller: number, scheduleId: string) {
    yield caller as ConversationId;

    for (const [id, meta] of Object.entries(app.sessionCatalogue())) {
        if (meta.routine === scheduleId && !meta.routineRun && Number(id) !== caller) {
            yield Number(id) as ConversationId;
        }
    }
}

function ownerCard(app: NadiApp, card: RadarCard, home: ConversationId) {
    if (card.sessionId === Number(home)) {
        return true;
    }

    const owner = ownerOf(app);
    const chat = card.sessionId as ConversationId;

    return (
        !!owner &&
        !!card.refreshRef &&
        card.sessionId !== undefined &&
        !app.bots.of(chat) &&
        app.isOwnerPrivateSession(owner, chat)
    );
}

/** Resolve against the live document both at admission and settlement; a changed link is not authority. */
export async function refreshCards(
    tx: Tx,
    app: NadiApp,
    home: ConversationId,
    item: Schedule,
    target?: string,
) {
    const bot = await refreshBot(app, tx, home, item);

    if (!bot) {
        return [];
    }

    const { cards } = await tx.doc(RadarDoc);

    return Object.values(cards).filter((card) => {
        const ref = resolveRefreshRef(card);

        return (
            (!target || card.id === target) &&
            ref?.home === Number(home) &&
            ref.scheduleId === item.id &&
            (card.botId ? card.botId === bot : ownerCard(app, card, home))
        );
    });
}

export function updateCards(cards: RadarCard[], content: RefreshContent, now: number) {
    for (const card of cards) {
        const blocks = content.blocks && refreshedBlocks(card, content.blocks);

        Object.assign(card, content, {
            ...(blocks ? { blocks } : {}),
            rev: card.rev + 1,
            updatedAt: now,
            contentUpdatedAt: now,
            sourceUpdatedAt: now,
        });
    }

    return cards.map(plain);
}

const unavailable = { status: "unavailable", label: "no disponible" };

/** Private built-in capability on the schedule owner, not a general run-now API for extensions. */
export function radarHost(app: NadiApp) {
    let send: ExtensionWeb["send"] | undefined;

    return {
        connect(web: ExtensionWeb) {
            send = web.send;
            web.onDispose(() => {
                if (send === web.send) {
                    send = undefined;
                }
            });
        },
        publish(requestId: string, cards?: RadarCard[]) {
            const id = refreshTarget(requestId);

            if (id && !cards?.length) {
                send?.("refresh-error", { id });
            }

            for (const card of cards ?? []) {
                send?.("card", { card });
            }
        },
        async resolveHome(tx: Tx, by: Emitter, scheduleId: string) {
            for (const home of candidateHomes(app, by.sessionId, scheduleId)) {
                const { items } = await tx.doc(ScheduleDoc, home);
                const item = Object.hasOwn(items, scheduleId) && items[scheduleId];

                if (!item || item.ended || item.finished) {
                    continue;
                }

                const bot = await refreshBot(app, tx, home, item);

                if (bot && (by.botId === undefined || by.botId === bot)) {
                    return Number(home);
                }
            }

            return undefined;
        },
        /**
         * Only the card's own Mute, Unmute and Dismiss reach its routine's Attention source (three dismissals mute it).
         * Feedback taps never do: Not today is a snooze and Stop these mutes one bot topic in the pulse log
         * (`feedback.ts`), never the whole bot or routine.
         */
        async mark(tx: Tx, card: RadarCard, action: CardAction) {
            if (action !== "mute" && action !== "unmute" && action !== "dismiss") {
                return;
            }

            const ref = resolveRefreshRef(card);
            const source = ref
                ? `${ref.home}:${ref.scheduleId}`
                : app.attention.routineSource(card.sessionId);

            if (!source || (action === "dismiss" && card.status === "dismissed")) {
                return;
            }

            await app.attention.mark(
                ownerOf(app)!,
                source,
                action,
                `radar:${card.id}:${card.rev}`,
                tx,
            );
        },
        async refresh(card: RadarCard, key: string, user: string) {
            const ref = resolveRefreshRef(card);
            const owner = ownerOf(app);

            if (!ref || owner?.id !== user) {
                return unavailable;
            }

            const home = ref.home as ConversationId;

            app.requireSee(owner, home);
            await app.requireDriver(home, owner);
            const attempt = `radar:${card.id}:${createHash("sha256").update(key).digest("hex")}`;
            const result = await app.schedules.runNow(home, ref.scheduleId, {
                owner: true,
                attempt,
                radar: card.id,
            });
            const status = result?.refreshStatus;

            if (!status || status === "failed") {
                return unavailable;
            }

            return { status, label: status === "paused" ? "pausada" : "actualizando…" };
        },
    };
}

export function refreshRoute(web: ExtensionWeb, host?: ReturnType<typeof radarHost>) {
    host?.connect(web);
    web.route("POST", "cards/:id/refresh", async (request: WebRequest) => {
        const { params, snapshot, context, body, user } = request;
        const key = body.idempotencyKey ?? randomUUID();

        if (
            Object.keys(body).some((k) => k !== "idempotencyKey") ||
            typeof key !== "string" ||
            !/^[\w-]{1,128}$/.test(key)
        ) {
            throw web.error(400, "Expected only an idempotency key.");
        }

        const cards = (await snapshot(RadarDoc, context))?.cards;

        if (!cards || !Object.hasOwn(cards, params.id!)) {
            throw web.error(404, "There is no such card.");
        }

        try {
            return host ? await host.refresh(cards[params.id!]!, key, user.id) : unavailable;
        } catch (error) {
            if (error instanceof HttpError) {
                return unavailable;
            }

            throw error;
        }
    });
}
