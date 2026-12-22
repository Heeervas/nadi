/**
 * Radar: cards bots post for the owner (decisions and alerts for the inbox, live references), kept in one owner-only
 * document. The `radar_card` tool writes them; the browser module draws a card under the call and the owner's routes
 * read and act on them.
 */
import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import {
    type ConversationWebRequest,
    type ExtensionWeb,
    type NadiHost,
    toolSection,
} from "../extension-runtime/host.ts";
import { ArtifactBodyDoc, ArtifactsDoc } from "../storage/docs.ts";
import {
    applyAction,
    briefCard,
    CATEGORIES,
    type Emitter,
    isFeedbackAction,
    listCards,
    parseAction,
    parseFilter,
    pruneClosed,
    RadarInputError,
    type RadarState,
    resolveArtifactRef,
    ROLES,
    SURFACES,
    toolChange,
    wake,
} from "./nadi-radar/cards.ts";
import { recordCardEngagement, recordFeedback } from "./nadi-radar/feedback.ts";
import { layoutRoutes, shareRoutes, type ShareableCard } from "./nadi-radar/layout.ts";
import { plain, RadarDoc, refreshRoute, type radarHost } from "./nadi-radar/refresh.ts";
import { pruneWidgetState, widgetStateRoutes } from "./nadi-radar/widget-state.ts";

export { RadarDoc };

type RadarHost = ReturnType<typeof radarHost>;

const TOOL = "radar_card";

// A dedicated group: no bot gains the tool by following another group or this module's row.
export const toolGroups = { "nadi-radar-tools": [TOOL] };
export const toolGroupExclude = [TOOL];

const PIN_GUIDE =
    "pin defaults to false on creation. Use pin:true with role:reference for Home (Pinned) when the user asks, your instructions specify it, or an active dashboard, deliverable or upcoming meeting brief needs to stay visible. pin:false never unpins.";

const SURFACE_HELP =
    "Declarative card surface: default, accent (decisions/proposals), or receipt (invoices/tickets).";

const GUIDE = `radar_card (private owner turns): call directly, never tools.radar_card inside codemode. No unpin op.
- Upsert with a stable sourceKey to update in place. List returns your active or pinned cards. Pin/dismiss by id or sourceKey; pinning does not restore a dismissed card. Use op:"dismiss" to close and unpin temporary cards after the meeting or task.
- ${PIN_GUIDE}
- Unpinned active cards: role:"reference" stays in chat and Session Shelf only. role:"inbox" goes to Inbox and Triage; explicitly set category:"decision" or "alert", never "status" or "info".
- Blocks: header {title, subtitle?, badge?, tone?, meta?}; key-value {rows: [{label, value, mono?}]}; kpi-row {items: [{label, value, delta?, tone?}]}; checklist {items: [{id, label, done}]}; action-bar {actions: [{id, label, kind: custom|open-artifact, tone?, payload?}]}; draft {title, text, meta?, expanded?} (plain text the owner can copy). Surface (declarative): default, accent (decisions/proposals) or receipt (invoices/tickets).
- Don't duplicate Nadi's pin, dismiss, open-artifact or open-session icons. Use action-bar for custom (acknowledgment only) or open-artifact. To link another artifact in this chat, set payload to its nonempty ID; omitting payload uses the card's artifactId.
- HTML widgets (renderMode:"widget"): compact offline mini-cards (~220-420px, 1 column; tabs/filters/folds with 3-5 items, full docs in linked artifact; never min-height:100vh or height:100% on html/body). Load skill radar-design for templates; style with --nadi-bg, --nadi-panel, --nadi-fg, --nadi-muted, --nadi-accent, --nadi-hair, --nadi-ok, --nadi-warn, --nadi-err (with fallbacks) unless card/bot/owner branding overrides.
- Proactive or unsolicited cards (including pulses): use role:"inbox", pin:false and a dotted topic slug such as billing.check. Useful / Not today / Stop these act on that topic.
- Cards hold short live values and references, never private text copied from another chat.`;

export default function createNadiRadar(host: NadiHost, web: ExtensionWeb) {
    web.client("nadi-radar");
    const schedules: NadiHost["schedules"] & { radar?: RadarHost } = host.schedules;

    refreshRoute(web, schedules.radar);
    cardRoutes(web, schedules.radar);
    layoutRoutes(web);
    shareRoutes(web);
    widgetStateRoutes(web);
    web.conversationRoute("GET", "cards/:id/widget/:source", (request) => widgetOf(web, request), {
        conversation: "source",
    });

    return defineExtension({
        name: "noid-radar",
        tools: [radarTool(host, web, schedules.radar)],
        sections: [toolSection("radar", TOOL, () => GUIDE)],
    });
}

/** The owner's routes: list and read cards, and act on one. */
function cardRoutes(web: ExtensionWeb, radar?: RadarHost) {
    const input = async <T>(run: () => Promise<T>) => {
        try {
            return await run();
        } catch (error) {
            throw error instanceof RadarInputError ? web.error(400, error.message) : error;
        }
    };

    const missing = () => web.error(404, "There is no such card.");

    web.route("GET", "cards", ({ query, snapshot, context }) =>
        input(async () => ({
            cards: listCards(await snapshot(RadarDoc, context), parseFilter(query)).map(plain),
        })),
    );
    web.route("GET", "cards/:id", async ({ params, snapshot, context }) => {
        const card = cardIn(await snapshot(RadarDoc, context), params.id!);

        if (card === undefined) {
            throw missing();
        }

        return { card: plain(card) };
    });
    web.route("POST", "cards/:id/action", ({ params, body, commit }) =>
        input(async () => {
            const request = parseAction(body);
            const now = Date.now();
            const done = await commit(async (tx) => {
                const doc = await tx.doc(RadarDoc);
                const before = Object.keys(doc.cards);
                const card = cardIn(doc, params.id!);
                const feedback = card && wake(card, now).feedback;

                if (card) {
                    await radar?.mark(tx, card, request.action);
                }

                const ack = card && applyAction(doc, card, request, now);

                // Same commit: the card and its bot's pulse log change together or not at all.
                if (card && isFeedbackAction(request.action)) {
                    await recordFeedback(tx, card, request.action, feedback, now);
                }

                if (card) {
                    await recordCardEngagement(tx, card, request.action);
                }

                pruneClosed(doc);
                await pruneWidgetState(tx, doc, before);

                return card && { ack, card: plain(card) };
            });

            if (done === undefined) {
                throw missing();
            }

            web.send("card", { card: done.card });

            return {
                ok: true,
                cardId: done.card.id,
                action: request.action,
                ...done.ack,
                card: done.card,
            };
        }),
    );
}

const cardIn = (state: RadarState | undefined, id: string) =>
    state !== undefined && Object.hasOwn(state.cards, id) ? state.cards[id] : undefined;

/**
 * A widget card's HTML: the latest version of the card's own artifact, checked to be HTML on every read. The address
 * names the artifact's chat only so the app checks the owner may still see it: it must be the card's.
 */
async function widgetOf(
    web: ExtensionWeb,
    { params, snapshot, context, conversation }: ConversationWebRequest,
) {
    const card = cardIn(await snapshot(RadarDoc, context), params.id!);
    const ref = card && resolveArtifactRef(card);

    if (
        card?.renderMode !== "widget" ||
        ref === undefined ||
        ref.conversationId !== Number(conversation.id)
    ) {
        throw web.error(404, "There is no such card.");
    }

    const items = (await snapshot(ArtifactsDoc, conversation.id, context))?.items ?? {};
    const meta = Object.hasOwn(items, ref.artifactId) ? items[ref.artifactId] : undefined;
    const latest = meta?.versions.at(-1);

    if (latest === undefined) {
        throw web.error(404, "missing");
    }

    if (meta!.type !== "html") {
        throw web.error(409, "not-html");
    }

    const key = `${ref.artifactId}@${latest.version}`;
    const body = await snapshot(ArtifactBodyDoc, conversation.id, key, context);

    if (body === undefined) {
        throw web.error(404, "unavailable");
    }

    return {
        artifactId: ref.artifactId,
        version: latest.version,
        html: body.content,
        updatedAt: latest.createdAt,
        data: card.data ?? null,
        // The chat a widget's proposed message goes to: its own, named as the owner sees it.
        chat: conversation.title,
    };
}

function emitterFor(host: NadiHost, chat: ConversationId): Emitter {
    const profile = host.botOf(chat);

    return {
        sessionId: Number(chat),
        ...(profile ? { botId: profile.id, bot: profile.name } : {}),
    };
}

function radarTool(host: NadiHost, web: ExtensionWeb, radar?: RadarHost) {
    return defineTool({
        name: TOOL,
        description: `Direct call only. Upsert, list, pin or dismiss your cards on the owner's Radar. Cards appear in this chat. For proactive cards use role:"inbox", pin:false and a dotted topic. Every inbox card needs category:"decision" or "alert".`,
        parameters: obj(
            {
                op: StringEnum(["upsert", "list", "pin", "dismiss"] as const),
                id: opt(str({ description: "One of your cards, to update, pin or dismiss." })),
                sourceKey: opt(
                    str({
                        description: "Stable key of what the card watches, e.g. plane:PROJ-42.",
                    }),
                ),
                topic: opt(
                    str({
                        description:
                            "A proactive card's topic, a short dotted slug (billing.check): the owner's feedback acts on it.",
                    }),
                ),
                role: opt(StringEnum(ROLES)),
                category: opt(StringEnum(CATEGORIES)),
                title: opt(str({ description: "Needed for a new card." })),
                summary: opt(str()),
                blocks: opt(arr(obj({ type: str() }, { open: true }))),
                artifactId: opt(
                    str({ description: "An artifact of this chat the card refers to." }),
                ),
                refreshScheduleId: opt(str({ description: "The routine that refreshes it." })),
                sourceUpdatedAt: opt(int({ description: "When its source changed (ms)." })),
                pin: opt(bool({ description: PIN_GUIDE })),
                renderMode: opt(StringEnum(["declarative", "widget"] as const)),
                surface: opt(StringEnum(SURFACES, { description: SURFACE_HELP })),
                data: opt(
                    obj({}, { open: true, description: "Small JSON for the card (32 KiB)." }),
                ),
            },
            { open: true },
        ),
        // Only direct calls: Codemode keeps no details, and the card shows from them.
        callers: ["model"],
        // A new card's id comes from the call, and every change is the same again: a rerun repeats it harmlessly.
        replay: "safe",
        execute: async (args, api, context) => {
            if (!(await host.isPrivateOwnerAutomationTurn(api.conversationId, api.taskId))) {
                throw new Error("radar_card is only available in private owner turns.");
            }

            const by = emitterFor(host, api.conversationId);

            if (args.op === "list") {
                const mine = listCards(await api.snapshot(RadarDoc, context), { by });
                const cards = mine.filter((card) => card.status === "active" || card.pinned);

                return receipt({ ok: true, action: "list", cards: cards.map(briefCard) });
            }

            const op = args.op;
            const callKey = `${api.taskId}:${api.callId}`;
            const newId = `rc-${createHash("sha256").update(callKey).digest("hex").slice(0, 16)}`;
            const done = await api.commit(async (tx) => {
                const refreshHome =
                    op === "upsert" && args.refreshScheduleId !== undefined
                        ? await radar?.resolveHome(tx, by, args.refreshScheduleId)
                        : undefined;
                const doc = await tx.doc(RadarDoc);
                const before = Object.keys(doc.cards);
                const { action, card, cardId, replayed } = toolChange(
                    doc,
                    { ...args, op },
                    { ...by, refreshHome },
                    callKey,
                    newId,
                    Date.now(),
                );

                await pruneWidgetState(tx, doc, before);

                return { action, cardId, replayed, card: card && plain(card) };
            }, context);

            if (!done.replayed && done.card !== undefined) {
                web.send("card", { card: done.card });
            }

            return receipt({ ok: true, cardId: done.cardId, action: done.action, card: done.card });
        },
    });
}

const INLINE_CARD_LIMIT = 3500;

/**
 * The model reads the short receipt; the browser draws the card from `details`.
 * `projection.ts` drops non-special details >= 4,000 chars, so large cards ship only their tiny header and hydrate
 * live via `GET cards/:id`.
 */
function receipt(details: {
    ok: true;
    action: string;
    cardId?: string;
    card?: ShareableCard;
    cards?: unknown[];
}) {
    const { card, ...rest } = details;
    const short = card === undefined ? rest : { ...rest, status: card.status, pinned: card.pinned };
    const compact =
        card === undefined
            ? rest
            : {
                  ...rest,
                  rev: card.rev,
                  updatedAt: card.updatedAt,
                  sessionId: card.sessionId,
                  title: card.title,
              };
    // Private data and room snapshots stay out of transcripts, including updates from another chat.
    const { data: _data, roomShare: _snapshot, ...inline } = card ?? {};
    const withCard = card === undefined ? compact : { ...compact, card: inline };
    const stored = JSON.stringify(withCard).length < INLINE_CARD_LIMIT ? withCard : compact;

    return {
        output: [{ type: "text" as const, text: JSON.stringify(short) }],
        details: stored as unknown as JsonValue,
    };
}
