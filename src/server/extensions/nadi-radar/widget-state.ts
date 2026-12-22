/**
 * What a widget card's page saved (`window.nadiWidget.saveState`): one JSON value per card, in its own document, never
 * on the card. Card lists, tool receipts and card events never carry it; only the owner's two routes here read and
 * replace it, and an event says only that it changed.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { ExtensionWeb } from "../../extension-runtime/host.ts";
import { ArtifactsDoc, rebased } from "../../storage/docs.ts";
import { type RadarState, resolveArtifactRef } from "./cards.ts";
import { RadarDoc } from "./refresh.ts";

export type WidgetStateEntry = {
    rev: number;
    /** The chat, artifact and version the page that saved it ran: another artifact or version may not read it. */
    conversationId?: number;
    artifactId?: string;
    artifactVersion: number;
    value: JsonValue;
    updatedAt: number;
};

export const WidgetStateDoc = defineDoc<{ states: Record<string, WidgetStateEntry> }>({
    kind: "x.nadi-radar.widget-state",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ states: {} }),
});

export const WIDGET_STATE_BYTES = 16_384;

const count = (raw: unknown, min: number) =>
    Number.isSafeInteger(raw) && (raw as number) >= min ? (raw as number) : undefined;

const widgetRef = (state: RadarState | undefined, id: string) => {
    const card =
        state !== undefined && Object.hasOwn(state.cards, id) ? state.cards[id] : undefined;

    return card?.renderMode === "widget" ? resolveArtifactRef(card) : undefined;
};

const latestHtmlVersion = (
    items: Record<string, { type: string; versions: { version: number }[] }> | undefined,
    artifactId: string,
) => {
    const meta =
        items !== undefined && Object.hasOwn(items, artifactId) ? items[artifactId] : undefined;

    return meta?.type === "html" ? meta.versions.at(-1)?.version : undefined;
};

const parsePut = (web: ExtensionWeb, body: Record<string, unknown>) => {
    const conversationId = count(body.conversationId, 1);
    const artifactId =
        typeof body.artifactId === "string" && body.artifactId !== "" ? body.artifactId : undefined;
    const artifactVersion = count(body.artifactVersion, 1);
    const expectedRev = body.expectedRev === undefined ? 0 : count(body.expectedRev, 0);
    const json = Object.hasOwn(body, "value") ? JSON.stringify(body.value) : undefined;

    if (
        json === undefined ||
        conversationId === undefined ||
        artifactId === undefined ||
        artifactVersion === undefined ||
        expectedRev === undefined
    ) {
        throw web.error(
            400,
            "Give the widget's value, conversationId, artifactId, artifactVersion and expectedRev.",
        );
    }

    if (Buffer.byteLength(json, "utf8") > WIDGET_STATE_BYTES) {
        throw web.error(413, `A widget's saved value is at most ${WIDGET_STATE_BYTES} bytes.`);
    }

    return { conversationId, artifactId, artifactVersion, expectedRev, json };
};

/** The owner's routes: read a widget card's saved value, and replace it against the revision the page last saw. */
export function widgetStateRoutes(web: ExtensionWeb) {
    const missing = () => web.error(404, "There is no such card.");

    web.route("GET", "cards/:id/widget-state", async ({ params, snapshot, context }) => {
        const ref = widgetRef(await snapshot(RadarDoc, context), params.id!);

        if (ref === undefined) {
            throw missing();
        }

        const states = (await snapshot(WidgetStateDoc, context))?.states ?? {};
        const entry = Object.hasOwn(states, params.id!) ? states[params.id!] : undefined;

        if (entry === undefined) {
            return { state: null };
        }

        const artifacts = await snapshot(
            ArtifactsDoc,
            ref.conversationId as ConversationId,
            context,
        );
        const latest = latestHtmlVersion(artifacts?.items, ref.artifactId);
        const fits =
            entry.conversationId === ref.conversationId &&
            entry.artifactId === ref.artifactId &&
            entry.artifactVersion === latest;

        // Saved state for another chat, artifact or version is never handed over, while keeping its revision fence.
        return fits ? { state: entry } : { state: null, rev: entry.rev, reset: true };
    });

    web.route("PUT", "cards/:id/widget-state", async ({ params, body, commit }) => {
        const { conversationId, artifactId, artifactVersion, expectedRev, json } = parsePut(
            web,
            body,
        );
        const id = params.id!;
        const saved = await commit(async (tx) => {
            const ref = widgetRef(await tx.doc(RadarDoc), id);

            if (ref === undefined) {
                throw missing();
            }

            const latest = latestHtmlVersion(
                (await tx.doc(ArtifactsDoc, ref.conversationId as ConversationId)).items,
                ref.artifactId,
            );

            // A superseded document (card moved to another chat/artifact, or newer artifact version) cannot overwrite.
            if (
                ref.conversationId !== conversationId ||
                ref.artifactId !== artifactId ||
                latest !== artifactVersion
            ) {
                throw web.error(409, "stale");
            }

            const { states } = await tx.doc(WidgetStateDoc);
            const rev = Object.hasOwn(states, id) ? states[id]!.rev : 0;

            // Saved meanwhile from elsewhere (another device): never overwritten by a page that has not seen it.
            if (rev !== expectedRev) {
                throw web.error(409, "stale");
            }

            const now = Date.now();

            states[id] = {
                rev: rev + 1,
                conversationId,
                artifactId,
                artifactVersion,
                value: JSON.parse(json),
                updatedAt: now,
            };

            return { rev: rev + 1, updatedAt: now };
        });

        web.send("widget-state", { cardId: id, rev: saved.rev, artifactVersion });

        return { rev: saved.rev, artifactVersion, updatedAt: saved.updatedAt };
    });
}

/** Drop what cards gone from the Radar (`pruneClosed`) saved: call in the same change, with the ids there before. */
export async function pruneWidgetState(tx: Tx, radar: RadarState, before: string[]) {
    const gone = before.filter((id) => !Object.hasOwn(radar.cards, id));

    if (gone.length > 0) {
        const { states } = await tx.doc(WidgetStateDoc);

        for (const id of gone) {
            delete states[id];
        }
    }
}
