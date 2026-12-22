/**
 * Who Pi works for. Each message to Pi carries its person in its request id (`requests.ts`); as messages enter, this
 * notes who wrote each one, or whose work it is, in the conversation's authors document, and who queued each
 * submission. Pi works for whoever wrote the newest message. At startup it is read back, and what a crash kept out of
 * the authors documents is recovered from Pi Durable's records.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    ConversationId,
    Cursor,
    EntryId,
    Storage,
    SubmissionId,
    SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { AuthorsDoc } from "../../storage/docs.ts";
import { describe } from "../../runtime/errors.ts";
import { DELEGATION_REQUEST, requestPerson, sendingTask } from "./requests.ts";
import type { Room } from "../room.ts";

const context = BACKGROUND_CONTEXT;

/** A message whose person its conversation's authors document misses. */
export type Missing = { entry: EntryId; userId: string; wrote: boolean };

/** Note in an authors document who wrote an entry, or (`wrote` false) whose work it is; a note stays once made. */
function noteAuthor(
    doc: { entries: Record<string, string>; requesters?: Record<string, string> },
    entry: EntryId,
    userId: string,
    wrote: boolean,
): void {
    // A draft copies what is assigned to it: the map is read back from the draft before it changes.
    if (!wrote) {
        doc.requesters ??= {};
    }

    (wrote ? doc.entries : doc.requesters!)[String(entry)] ??= userId;
}

export class Attribution {
    readonly #app: NadiApp;
    /** The messages (`conversation:entry`) whose person is noted already: each is noted once. */
    readonly #authored = new Set<string>();
    /** Who wrote to Pi last in each conversation: whoever asked for what Pi is doing there now. */
    readonly #lastAuthor = new Map<ConversationId, string>();
    /**
     * The entry `#lastAuthor` comes from. Pi works for whoever wrote the newest message: an older one that settles
     * later (after a restart, say) does not take that back.
     */
    readonly #lastAuthorEntry = new Map<ConversationId, number>();
    /** Whose newest message it is: a person wrote it themselves, or a delegation handed it over (else neither). */
    readonly #lastKind = new Map<ConversationId, "wrote" | "handed">();
    /** When each person last wrote a message in this process (`pulse-quiet.ts` cooldown). */
    readonly #lastWroteAt = new Map<string, number>();
    /** Who sent each submission, for queued messages. Filled from commits, or looked up once when missing. */
    readonly #submitters = new Map<number, string>();
    /** The submissions whose sender was looked up already, found or not. */
    readonly #lookups = new Set<number>();
    /** The newest message in each conversation that a schedule sent: its entry, and the schedule's task. */
    readonly #lastSending = new Map<
        ConversationId,
        { entry: number; task: string; requestId: string }
    >();

    constructor(app: NadiApp) {
        this.#app = app;
    }

    /**
     * Read back at startup who Pi works for in a conversation, from its authors document and, for the messages that
     * misses, from Pi Durable's records. Returns the ones it missed, for `repair`.
     */
    async recover(
        storage: Storage,
        id: ConversationId,
        authorsDoc:
            { entries: Record<string, string>; requesters?: Record<string, string> } | undefined,
    ): Promise<Missing[]> {
        const known: Record<string, string> = {
            ...authorsDoc?.requesters,
            ...authorsDoc?.entries,
        };
        const missing = await this.#unrecordedAuthors(storage, id, known);

        for (const { entry, userId } of missing) {
            known[String(entry)] = userId;
        }

        const newest = Object.entries(known).reduce<[string, string] | undefined>(
            (best, each) => (best === undefined || Number(each[0]) > Number(best[0]) ? each : best),
            undefined,
        );

        if (newest !== undefined) {
            const wrote =
                authorsDoc?.entries[newest[0]] !== undefined ||
                missing.some((m) => m.wrote && String(m.entry) === newest[0]);

            this.#setLast(id, Number(newest[0]), newest[1], wrote);
        }

        // Their authors are known: a message settling after the restart is not noted again.
        for (const entry of Object.keys(known)) {
            this.#authored.add(`${String(id)}:${entry}`);
        }

        return missing;
    }

    /** Write what `recover` found missing into the authors documents, all in one commit. */
    async repair(unrecorded: ReadonlyMap<ConversationId, readonly Missing[]>): Promise<void> {
        if (unrecorded.size > 0) {
            await this.#app.harness.commit(async (tx) => {
                for (const [id, missing] of unrecorded) {
                    const doc = await tx.doc(AuthorsDoc, id);

                    for (const { entry, userId, wrote } of missing) {
                        noteAuthor(doc, entry, userId, wrote);
                    }
                }
            }, context);
        }
    }

    /**
     * Store who wrote an entry, or (`wrote` false) whose work it is. Commit listeners may not call Session APIs, so
     * this commits right after.
     */
    #noteAuthor(
        conversationId: ConversationId,
        entry: EntryId,
        userId: string,
        wrote: boolean,
    ): void {
        setImmediate(() => {
            this.#app.harness
                .commit(
                    async (tx) =>
                        noteAuthor(await tx.doc(AuthorsDoc, conversationId), entry, userId, wrote),
                    context,
                )
                .catch((error: unknown) =>
                    this.#app.log(`author not recorded: ${describe(error)}`),
                );
        });
    }

    /**
     * Messages in a conversation whose person the authors document misses, from Pi Durable's records of them: it is
     * written just after a message enters, and a crash in between loses that. The same pass finds the newest message a
     * schedule sent.
     */
    async #unrecordedAuthors(
        storage: Storage,
        id: ConversationId,
        known: Readonly<Record<string, string>>,
    ): Promise<{ entry: EntryId; userId: string; wrote: boolean }[]> {
        const missing: { entry: EntryId; userId: string; wrote: boolean }[] = [];
        let cursor: Cursor | undefined;

        do {
            const page = await storage.scanSubmissions(
                { conversationId: id },
                256,
                cursor,
                context,
            );

            for (const record of page.items) {
                this.#noteSending(record);
                // Writes too: a `!` command Pi sees, or a note, is its person's (`shell.ts`, `Commands.note`).
                const entry = record.entry;
                const person = requestPerson(record.requestId);

                if (
                    entry !== undefined &&
                    person !== undefined &&
                    known[String(entry)] === undefined
                ) {
                    missing.push({ entry, ...person });
                }
            }

            cursor = page.next;
        } while (cursor !== undefined);

        return missing;
    }

    /** Note a message a schedule sent, when it is the newest one so far in its conversation. */
    #noteSending(record: SubmissionRecord): void {
        const task = sendingTask(record.requestId);

        if (!task || record.type !== "input" || record.entry === undefined || !record.requestId) {
            return;
        }

        const entry = Number(record.entry);

        if (entry >= (this.#lastSending.get(record.conversationId)?.entry ?? -1)) {
            this.#lastSending.set(record.conversationId, {
                entry,
                task,
                requestId: record.requestId,
            });
        }
    }

    scheduleSendingOf(id: ConversationId) {
        return this.#sendingIn(id) ?? this.#sendingIn(this.#app.rootOf(id));
    }

    scheduleTaskOf(id: ConversationId): string | undefined {
        return this.scheduleSendingOf(id)?.task;
    }

    lastAuthorEntryOf(id: ConversationId): number {
        return this.#lastAuthorEntry.get(id) ?? -1;
    }

    #sendingIn(id: ConversationId) {
        const s = this.#lastSending.get(id);

        return s !== undefined && s.entry >= (this.#lastAuthorEntry.get(id) ?? -1) ? s : undefined;
    }

    /** A message or write to Pi was placed or settled: who sent it, and whose work it is. */
    submissionCommitted(record: SubmissionRecord): void {
        const person = requestPerson(record.requestId);

        this.#noteSending(record);

        if (person?.wrote === true) {
            this.#submitters.set(record.id as unknown as number, person.userId);
        }

        // A message's submission changes as it is placed and answered; its author is noted once, when it enters.
        // A write that is a person's (a `!` command Pi sees, a note) counts as theirs too: it speaks to Pi.
        const key = `${record.conversationId}:${String(record.entry)}`;

        if (
            (record.type === "input" || person !== undefined) &&
            record.entry !== undefined &&
            !this.#authored.has(key)
        ) {
            const conversationId = record.conversationId;
            const parent = this.#app.parentOf(conversationId);
            // Subagent tasks started before they carried their person are the work of whoever the parent works for.
            const requester =
                person?.userId ??
                (record.requestId?.startsWith("subagent:") && parent !== undefined
                    ? this.requesterOf(parent)
                    : undefined);

            if (requester !== undefined) {
                this.#authored.add(key);
                const entry = Number(record.entry);
                const wrote = person?.wrote === true;

                if (entry >= (this.#lastAuthorEntry.get(conversationId) ?? -1)) {
                    this.#setLast(conversationId, entry, requester, wrote, record.requestId);
                }

                this.#noteWrote(requester, wrote);
                this.#noteAuthor(conversationId, record.entry, requester, wrote);
            }
        }
    }

    /** The newest message here so far: whose it is, and whether they wrote it themselves. */
    #setLast(id: ConversationId, entry: number, userId: string, wrote: boolean, request?: string) {
        const kind = wrote
            ? "wrote"
            : DELEGATION_REQUEST.test(request ?? "")
              ? "handed"
              : undefined;

        this.#lastAuthorEntry.set(id, entry);
        this.#lastAuthor.set(id, userId);

        if (kind === undefined) {
            this.#lastKind.delete(id);
        } else {
            this.#lastKind.set(id, kind);
        }
    }

    /** Whether a person wrote the newest message here themselves: then its answer is theirs, not handed-off work. */
    wroteLast(id: ConversationId): boolean {
        return this.#lastKind.get(id) === "wrote";
    }

    #noteWrote(userId: string, wrote: boolean) {
        if (wrote) {
            this.#lastWroteAt.set(userId, this.#app.now());
        }
    }

    /** When this person last wrote a message in Nadi during this process (0 if never). */
    lastWroteAt(userId: string): number {
        return this.#lastWroteAt.get(userId) ?? 0;
    }

    /** Whether the newest message here is a delegation's brief, also in a chat the bot already had. Not after a restart. */
    handedLast(id: ConversationId): boolean {
        return this.#lastKind.get(id) === "handed";
    }

    /** Who queued a message, when known without a lookup. */
    knownSubmitter(submissionId: number): string | undefined {
        return this.#submitters.get(submissionId);
    }

    /** Who queued a message: `{ by }` when known. Unknown ones (from before a restart) are looked up once. */
    submitterOf(submissionId: number, room: Room): { by?: string } {
        const by = this.#submitters.get(submissionId);

        if (by !== undefined) {
            return { by };
        }

        if (!this.#lookups.has(submissionId)) {
            this.#lookups.add(submissionId);
            void this.#app.harness
                .submission(submissionId as unknown as SubmissionId, context)
                .then((submission) => submission?.status(context))
                .then((record) => {
                    const person = requestPerson(record?.requestId);

                    if (person?.wrote === true) {
                        this.#submitters.set(submissionId, person.userId);
                        room.schedule();
                    }
                })
                .catch(() => {});
        }

        return {};
    }

    /**
     * Who Pi works for in a conversation: the last person who wrote to it, or, for a subagent, whoever its parent worked
     * for when it sent the subagent its last message.
     */
    requesterOf(id: ConversationId): string | undefined {
        return this.#lastAuthor.get(id) ?? this.#lastAuthor.get(this.#app.rootOf(id));
    }
}
