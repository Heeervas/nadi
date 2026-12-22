import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExtensionWeb, WebRequest } from "../../extension-runtime/host.ts";
import type { ApiRequest } from "../../http/io.ts";
import { HttpError } from "../../runtime/errors.ts";
import { LIMITS, parseBlocks, type RadarCard, type RadarState } from "./cards.ts";
import { plain, RadarDoc } from "./refresh.ts";

const bounds = { col: [0, 2], row: [0, 99], w: [1, 3], order: [0, 999] } as const;

export type Placement = { id: string } & Partial<Record<keyof typeof bounds, number>>;

function validField([key, value]: [string, unknown]) {
    if (!Object.hasOwn(bounds, key) || typeof value !== "number") {
        return false;
    }

    const [min, max] = bounds[key as keyof typeof bounds];

    return Number.isInteger(value) && value >= min && value <= max;
}

function delta(input: unknown): Placement {
    if (!input || typeof input !== "object" || !("id" in input) || typeof input.id !== "string") {
        throw new HttpError(400, "Expected a card id.");
    }

    const { id, ...fields } = input;
    const changes = Object.entries(fields);

    if (!changes.length || !changes.every(validField)) {
        throw new HttpError(400, "Invalid card position.");
    }

    return { id, ...fields };
}

function existing(doc: RadarState, id: string): ShareableCard {
    if (!Object.hasOwn(doc.cards, id)) {
        throw new HttpError(404, "There is no such card.");
    }

    return doc.cards[id]!;
}

export function layoutRoutes(web: ExtensionWeb) {
    web.route("POST", "cards/layout", async ({ body, commit }) => {
        const { updates } = body;

        if (!Array.isArray(updates) || !updates.length || updates.length > LIMITS.live) {
            throw web.error(400, "Expected a list of card positions.");
        }

        const changes = updates.map(delta);

        await commit(async (tx) => {
            const doc = await tx.doc(RadarDoc);

            for (const { id, ...fields } of changes) {
                const card = existing(doc, id);

                // Phone reorders are independent, even for an old overhanging desktop card.
                if (fields.col !== undefined || fields.w !== undefined) {
                    const nextCol = fields.col ?? card.layout?.col ?? 0;
                    const nextW = fields.w ?? card.layout?.w ?? 1;

                    if (nextCol + nextW > 3) {
                        throw new HttpError(400, "Invalid card position.");
                    }
                }

                Object.assign(card, { layout: { ...card.layout, ...fields } });
            }
        });
        web.send("layout", { updates: changes });

        return { ok: true };
    });
}

// Freeze only the approved content. A later refresh, even from another chat of the same bot,
// never publishes new material. Action payloads and the entire widget stay private.
function snapshot(card: RadarCard, sharedBy: string) {
    const { id, title, summary, category, blocks, contentUpdatedAt, updatedAt } = card;

    return {
        id,
        title,
        ...(summary ? { summary } : {}),
        category,
        blocks: parseBlocks(blocks.filter((b) => b.type !== "action-bar")),
        contentUpdatedAt: contentUpdatedAt ?? updatedAt,
        sharedBy,
    };
}

export type ShareableCard = RadarCard & {
    roomShare?: { roomId: number; snapshot: ReturnType<typeof snapshot> };
};

type OwnerRequest = WebRequest & { canOpen?: (id: ConversationId) => boolean };

export function shareRoutes(web: ExtensionWeb) {
    web.route("POST", "cards/:id/share", async (request: OwnerRequest) => {
        const { roomId, shared, rev } = request.body;

        if (
            typeof roomId !== "number" ||
            !Number.isSafeInteger(roomId) ||
            typeof shared !== "boolean"
        ) {
            throw web.error(400, "Expected a room number and sharing choice.");
        }

        const card = await request.commit(async (tx) => {
            const current = existing(await tx.doc(RadarDoc), request.params.id!);

            if (current.sessionId !== roomId || !request.canOpen?.(roomId as ConversationId)) {
                throw web.error(404, "No such card in this room.");
            }

            if (shared === !!current.roomShare) {
                return plain(current);
            }

            if (!shared) {
                delete current.roomShare;
            } else {
                if (rev !== undefined && current.rev !== rev) {
                    throw web.error(409, "Card changed. Review it before sharing.");
                }

                current.roomShare = { roomId, snapshot: snapshot(current, request.user.id) };
            }

            current.rev++;

            return plain(current);
        });

        web.send("card", { card });

        return { card };
    });
}

/** /api/c/:id already checked visibility. Check the current principal again after the read. */
export async function sharedCards({ app, user }: ApiRequest, id: ConversationId) {
    if (!app.loader.enabled("nadi-radar.ts")) {
        return { cards: [] };
    }

    const doc = await app.harness.snapshot(RadarDoc, BACKGROUND_CONTEXT);
    const current = app.config.userById(user.id);

    if (!current || !app.canOpen(current, id)) {
        throw new HttpError(403, "Room unavailable.");
    }

    const cards = Object.values(doc?.cards ?? {}).flatMap(({ roomShare }: ShareableCard) =>
        roomShare?.roomId === Number(id) ? [roomShare.snapshot] : [],
    );

    return { cards };
}
