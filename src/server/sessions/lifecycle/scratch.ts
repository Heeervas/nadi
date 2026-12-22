import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    type ConversationId,
    type Cursor,
    type EntryId,
    type Storage,
    type Tx,
    InboxDoc,
    LiveDoc,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { isUnscopedOwnerUser } from "../../runtime/access-uploads.ts";
import type { User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { type SessionMeta, SessionsDoc, SubagentsDoc } from "../../storage/docs.ts";

// A generation can finish while its turn still has tools to run. Use the settled input's answer instead.
async function settledAnswer(storage: Storage, id: ConversationId, through?: EntryId) {
    let cursor: Cursor | undefined;

    do {
        const page = await storage.scanSubmissions(
            { conversationId: id, order: "descending", status: "done" },
            32,
            cursor,
            context,
        );

        for (const record of page.items) {
            if (
                record.status === "done" &&
                record.type === "input" &&
                (through === undefined || record.answer <= through)
            ) {
                return record.answer;
            }
        }

        cursor = page.next;
    } while (cursor !== undefined);

    return undefined;
}

// Tool-terminated answers also need their results, or the fork inherits unfinished calls.
async function closeAnswer(
    storage: Storage,
    id: ConversationId,
    answer: EntryId,
    through?: EntryId,
) {
    const message = (await storage.entry(id, answer, context))?.entry.model?.[0];

    if (message?.role !== "assistant") {
        return undefined;
    }

    const pending = new Set(
        message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : [])),
    );

    if (pending.size === 0) {
        return answer;
    }

    let cursor: Cursor | undefined;

    do {
        const page = await storage.scanEntries(
            { conversationId: id, minEntryId: answer, maxEntryId: through, order: "ascending" },
            32,
            cursor,
            context,
        );

        for (const next of page.items) {
            const result = next.model?.[0];

            if (
                result?.role === "toolResult" &&
                pending.delete(result.toolCallId) &&
                pending.size === 0
            ) {
                return next.id;
            }
        }

        cursor = page.next;
    } while (cursor !== undefined);

    return undefined;
}

async function boundary(storage: Storage, id: ConversationId) {
    let through: EntryId | undefined;
    let source = id;

    for (;;) {
        const answer = await settledAnswer(storage, source, through);

        if (answer !== undefined) {
            return closeAnswer(storage, source, answer, through);
        }

        const parent = (await storage.conversation(source, context))?.parent;

        if (parent === undefined) {
            return undefined;
        }

        source = parent.conversationId;
        through = through !== undefined && through < parent.at ? through : parent.at;
    }
}

const HELPERS_BUSY = "Wait for Scratch helpers and their reports.";

/** Read durable work and delivery state in the same commit that ends Scratch. */
export async function requireSettledScratchHelpers(tx: Tx, id: ConversationId): Promise<void> {
    const { agents, reporters, outbox, sending } = await tx.doc(SubagentsDoc, id);

    if (outbox?.length || (sending !== undefined && !sending.discarded)) {
        throw new HttpError(409, HELPERS_BUSY);
    }

    // A reporter can be dispatching a helper or collecting its answer, even with no live run.
    for (const reporter of Object.values(reporters)) {
        const task = await tx.task(reporter);

        if (task !== undefined && task.state.status !== "terminal") {
            throw new HttpError(409, HELPERS_BUSY);
        }
    }

    for (const { conversationId } of Object.values(agents)) {
        if (
            (await tx.doc(LiveDoc, conversationId)).run ||
            (await tx.doc(InboxDoc, conversationId)).items.length !== 0
        ) {
            throw new HttpError(409, HELPERS_BUSY);
        }

        await requireSettledScratchHelpers(tx, conversationId);
    }
}

async function requireDiscardable(tx: Tx, id: ConversationId) {
    const scratch = (await tx.doc(SessionsDoc)).items[String(id)]?.scratch;

    if (scratch === undefined || scratch.ended !== undefined) {
        throw new HttpError(404, "No open Scratch here.");
    }

    await requireSettledScratchHelpers(tx, id);

    if (scratch.effects) {
        throw new HttpError(409, "Scratch used a tool that can make changes. Use Return instead.");
    }

    return scratch;
}

export class Scratch {
    readonly #app: NadiApp;
    readonly #storage: Storage;

    constructor(app: NadiApp, storage: Storage) {
        this.#app = app;
        this.#storage = storage;
    }

    contains(id: ConversationId): boolean {
        return this.#app.sessionMeta(this.#app.rootOf(id))?.scratch !== undefined;
    }

    /** Live Scratches by the chat they started from, as of the catalogue it was worked out from. */
    #index:
        { of: Readonly<Record<string, SessionMeta>>; byOrigin: Map<number, number[]> } | undefined;

    #byOrigin(): Map<number, number[]> {
        const catalogue = this.#app.sessionCatalogue();

        if (this.#index?.of !== catalogue) {
            const byOrigin = new Map<number, number[]>();

            for (const [key, meta] of Object.entries(catalogue)) {
                if (meta.scratch !== undefined && meta.scratch.ended === undefined) {
                    byOrigin.set(meta.scratch.of, [
                        ...(byOrigin.get(meta.scratch.of) ?? []),
                        Number(key),
                    ]);
                }
            }

            this.#index = { of: catalogue, byOrigin };
        }

        return this.#index.byOrigin;
    }

    /** The chats with a live Scratch: their view says how each is doing. */
    origins(): ConversationId[] {
        return [...this.#byOrigin().keys()].map((id) => id as unknown as ConversationId);
    }

    /**
     * What a main chat's view says of its Scratches, for its unscoped owner only: whether one may open from it, and the
     * ones parked, with how each is doing, for its button (`scratch.js`). Null for anyone else, or for a chat with
     * neither.
     */
    listed(id: ConversationId, user: User) {
        const app = this.#app;
        const owner = app.config.userById(user.id);

        if (owner === undefined || !isUnscopedOwnerUser(user) || !isUnscopedOwnerUser(owner)) {
            return null;
        }

        const allowed = this.#canOpenFrom(id, owner);
        const parked = (this.#byOrigin().get(Number(id)) ?? []).flatMap((each) => {
            const scratch = each as unknown as ConversationId;
            const meta = app.sessionMeta(scratch);
            const endedAt = app.endedAt(scratch);

            return meta === undefined || app.isDeleted(scratch)
                ? []
                : [
                      {
                          id: each,
                          title: meta.title ?? "",
                          createdAt: meta.createdAt,
                          busy: app.isBusy(scratch),
                          ...(endedAt === undefined ? {} : { endedAt }),
                      },
                  ];
        });

        return allowed || parked.length > 0 ? { allowed, parked } : null;
    }

    #requireOwner(id: ConversationId, user: User) {
        const owner = this.#app.config.userById(user.id);

        if (owner === undefined || !isUnscopedOwnerUser(user) || !isUnscopedOwnerUser(owner)) {
            throw new HttpError(403, "Only the owner can use Scratch.");
        }

        this.#app.requireSee(owner, id);

        return owner;
    }

    #canOpenFrom(id: ConversationId, owner: User) {
        const app = this.#app;
        const meta = app.sessionMeta(id);

        return (
            meta !== undefined && meta.scratch === undefined && app.isOwnerPrivateSession(owner, id)
        );
    }

    async status(id: ConversationId, user: User) {
        const owner = this.#requireOwner(id, user);
        const app = this.#app;
        const scratch = app.sessionMeta(id)?.scratch;

        if (scratch !== undefined) {
            return { at: scratch.at, effects: scratch.effects === true };
        }

        const allowed = this.#canOpenFrom(id, owner);
        const ready = allowed && (await boundary(this.#storage, id)) !== undefined;
        const parked = Object.entries(app.sessionCatalogue()).flatMap(([key, meta]) => {
            if (
                meta.scratch?.of !== Number(id) ||
                meta.scratch.ended !== undefined ||
                app.isDeleted(Number(key) as ConversationId)
            ) {
                return [];
            }

            return [{ id: Number(key) }];
        });

        return { allowed, ready, parked };
    }

    async open(id: ConversationId, user: User) {
        const owner = this.#requireOwner(id, user);

        if (!this.#canOpenFrom(id, owner)) {
            throw new HttpError(409, "Scratch requires a private main chat.");
        }

        const at = await boundary(this.#storage, id);

        if (at === undefined) {
            throw new HttpError(409, "Wait for the first finished reply before opening Scratch.");
        }

        this.#requireOwner(id, user);

        return this.#app.commands.openScratch(id, owner, at);
    }

    async discard(id: ConversationId, user: User) {
        this.#requireOwner(id, user);
        const app = this.#app;

        await app.harness.commit(async (tx) => {
            await requireDiscardable(tx, id);
        }, context);
        await (await app.conversation(id)).abort(context, { background: true });
        await app.harness.commit(async (tx) => {
            this.#requireOwner(id, user);
            const scratch = await requireDiscardable(tx, id);

            if ((await tx.doc(LiveDoc, id)).run !== undefined) {
                throw new HttpError(409, "Scratch started another turn. Try Discard again.");
            }

            scratch.ended = "discarded";
        }, context);
    }
}
