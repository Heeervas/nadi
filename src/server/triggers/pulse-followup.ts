/**
 * Warm follow-ups. Every clean answer to something the owner wrote in their own 1:1 bot chat leaves a pointer to that
 * answer in the pulse log. About 25 minutes later, if the owner has not replied and nothing of that bot runs
 * (`isBotQuietForPulse`), the owner's classifier model is asked once whether a short reminder would help. Yes: the bot
 * takes one normal, visible turn in that same chat, on the chat's own model and transcript, and the engine delivers its
 * outcome. No, or no answer: the pointer is dropped and nothing happens.
 */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ClassifierQuestion } from "@earendil-works/pi-ai";
import {
    AgentDoc,
    ConversationBusy,
    type ConversationId,
    type EntryRecord,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import type { BotProfile } from "../nadi/bots/bots.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { admitWithColdResume } from "../nadi/context/cold-resume.ts";
import { describe } from "../runtime/errors.ts";
import { dialogue } from "../sessions/lifecycle/titles.ts";
import { entryText, projectEntry, snippet } from "../sessions/records/projection.ts";
import { requestFor } from "../sessions/submissions/requests.ts";
import { chatIsArchived } from "../storage/docs.ts";
import { botProactivityLevel } from "./attention.ts";
import {
    type BotPulseState,
    botPulse,
    type PulseEntry,
    PulseLogDoc,
    recordFollowUp,
} from "./pulse-log.ts";
import { clipSummary } from "./pulse-prompt.ts";
import { isBotQuietForPulse } from "./pulse-quiet.ts";

type Thread = NonNullable<BotPulseState["openThreads"]>[string];
type Flight = NonNullable<BotPulseState["warmInFlight"]>;
/** A settled turn as the engine reads it (`background-pulses.ts` `turnOf`). */
export type Turn = { text: string; failed?: string; cacheRead?: number; timedOut?: true };
export type WarmCandidate = { bot: BotProfile; thread: Thread };
/** What the pulse engine lends a warm follow-up: its halt check, its answer wait and its delivery. */
export type WarmHooks = {
    halt: () => string | undefined;
    answer: (chat: ConversationId, requestId: string) => Promise<Turn>;
    deliver: (bot: BotProfile, chat: ConversationId, entry: PulseEntry) => Promise<void>;
};
/** A chat's warm input: current while it is the newest message there (its entry is known once it settled). */
type Marker = { requestId: string; entry?: number };

const MINUTE = 60_000;

export const MAX_OPEN_THREADS = 5;
const EXPIRE_MS = 24 * 60 * MINUTE;
/** One window for every proactivity level: due this long after the answer, never after the second bound. */
const DUE_MS = 25 * MINUTE;
const TOO_LATE_MS = 120 * MINUTE;

/** How a follow-up's input starts: the transcript labels `[via …]` inputs nobody typed as automatic. */
const FOLLOW_UP_VIA = "[via Follow-up] ";
/** What the classifier is sent, in characters and counts: only what its question needs. */
const TAIL = {
    entries: 48,
    messages: 6,
    chars: 1_500,
    answerStart: 500,
    answerEnd: 995,
    role: 120,
};

const REMINDER_HELPS: ClassifierQuestion = {
    type: "bool",
    instructions:
        "The owner has not replied for 25 minutes. Would a short reminder of the pending question help him pick this up again? Answer yes only if the last message needs his answer to move on; answer no if the conversation is finished, if the assistant is the one who owes the next step, or if the last message only reports or summarises.",
    criteria: {
        true: "Yes: the last message needs the owner's answer to move on.",
        false: "No: the conversation is finished, the assistant owes the next step, or the last message only reports or summarises.",
    },
};

/** The one follow-up turn: a short visible reminder, nothing else. */
function followUpPrompt(minutes: number) {
    return `${FOLLOW_UP_VIA}This input is automatic: the owner did not write it. The owner has not replied for ${minutes} minutes to your last message, which is waiting on him. Write one short reminder of the pending question, one or two sentences, in the conversation's language. Do not use tools, do not start new work and do not act externally.`;
}

/** A long final answer keeps its start and its end: the question usually sits at the end. */
function clipAnswer(text: string) {
    return text.length <= TAIL.chars
        ? text
        : `${text.slice(0, TAIL.answerStart)}\n[…]\n${text.slice(-TAIL.answerEnd)}`;
}

/** The newest message a chat shows, from its newest entries (newest first). */
function newestMessage(items: readonly EntryRecord[]) {
    return items
        .map((item) => projectEntry(item))
        .find((shown) => shown?.kind === "user" || shown?.kind === "assistant");
}

/** Inside the admission: the chat's newest message is still the very answer the pointer was made from. */
async function stillOpen(tx: Tx, chat: ConversationId, thread: Thread) {
    const page = await tx.scanEntries({ conversationId: chat, order: "descending" }, 16);

    return thread.answer !== undefined && newestMessage(page.items)?.id === thread.answer;
}

/** A warm input still queued or placed in a running turn. */
const running = (submission: { status: string } | undefined) =>
    submission?.status === "queued" || submission?.status === "placed";

/** The five newest pointers of a bot. */
function newest(threads: Record<string, Thread>) {
    return Object.fromEntries(
        Object.entries(threads)
            .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
            .slice(0, MAX_OPEN_THREADS),
    );
}

export class WarmFollowUps {
    readonly #app: NadiApp;
    readonly #isPulseChat: (id: ConversationId) => boolean;
    /** Each chat's latest warm input, by chat. */
    readonly #markers = new Map<number, Marker>();

    constructor(app: NadiApp, isPulseChat: (id: ConversationId) => boolean) {
        this.#app = app;
        this.#isPulseChat = isPulseChat;
    }

    /** Whether a run's end here is the engine's to deliver: its newest message is a warm follow-up's. */
    owns(id: ConversationId): boolean {
        const root = this.#app.rootOf(id);
        const marker = this.#markers.get(Number(root));

        return marker !== undefined && this.#current(root, marker);
    }

    #current(root: ConversationId, marker: Marker) {
        const { attribution } = this.#app;

        return marker.entry === undefined
            ? !attribution.wroteLast(root)
            : attribution.lastAuthorEntryOf(root) === marker.entry;
    }

    /**
     * A run ended: a clean answer to what the owner wrote in their 1:1 bot chat sets its chat's pointer, any other end of
     * an owner's turn clears it; a warm turn's end is the engine's. Intended: the answer to the requested result of a
     * hand-off the owner asked for leaves a pointer too. That wake keeps the owner as the chat's last writer
     * (`attribution.ts`), it reports work he asked for in the chat he reads, and the classifier decides if it waits on him.
     */
    async turnEnded(id: ConversationId, failure: string | undefined): Promise<void> {
        const marker = this.#markers.get(Number(id));

        if (marker !== undefined && this.#current(id, marker)) {
            return;
        }

        this.#markers.delete(Number(id));
        const bot = this.#ownerTurn(id);

        if (bot === undefined) {
            return;
        }

        const app = this.#app;
        const on = botProactivityLevel(bot) !== "off";
        // An unattended routine's input is not the owner writing, even in an ordinary chat and under his own request id.
        const asked = app.attribution.scheduleSendingOf(id) === undefined;
        const answer = failure === undefined && on && asked ? await this.#answerIn(id) : undefined;
        const doc = await app.harness.snapshot(PulseLogDoc, context);
        const had = doc?.bots[bot.id]?.openThreads?.[String(id)] !== undefined;

        if (!had && answer === undefined) {
            return;
        }

        await app.harness.commit(async (tx) => {
            const state = botPulse(await tx.doc(PulseLogDoc), bot.id);
            const threads = { ...state.openThreads };

            delete threads[String(id)];

            if (answer !== undefined) {
                threads[String(id)] = { chatId: id, updatedAt: app.now(), answer };
            }

            state.openThreads = newest(threads);
        }, context);
    }

    /** The bot of an owner's own 1:1 chat whose newest message the owner wrote. */
    #ownerTurn(id: ConversationId): BotProfile | undefined {
        const app = this.#app;
        const owner = ownerOf(app);
        const written =
            owner !== undefined &&
            app.attribution.wroteLast(id) &&
            app.attribution.requesterOf(id) === owner.id;

        return written && this.#ownChat(id) ? app.bots.of(id) : undefined;
    }

    /** An owner's own private 1:1 bot chat: no routine, group, link, hand-off, pulse or archived chat. */
    #ownChat(id: ConversationId) {
        const app = this.#app;
        const meta = app.sessionMeta(id);
        const owner = ownerOf(app);

        return (
            meta !== undefined &&
            owner !== undefined &&
            app.rootOf(id) === id &&
            meta.groupRoom === undefined &&
            meta.linkedFrom === undefined &&
            meta.routine === undefined &&
            meta.routineRun === undefined &&
            !chatIsArchived(meta) &&
            !this.#isPulseChat(id) &&
            app.bots.delegations.sourceOf(id) === undefined &&
            app.isOwnerPrivateSession(owner, id)
        );
    }

    /** The entry of the chat's last answer when it ended cleanly with text: what a pointer holds. */
    async #answerIn(id: ConversationId) {
        const conversation = await this.#app.harness.conversation(id, context);
        const page = await conversation?.entries({}, 12, undefined, context);
        const last = page?.items
            .map((entry) => projectEntry(entry))
            .find((entry) => entry?.kind === "assistant");
        const clean =
            last?.kind === "assistant" &&
            last.stopReason === "stop" &&
            entryText(last).trim() !== "";

        return clean ? last.id : undefined;
    }

    /** Pointers of enabled bots inside the window, in chats still there, oldest first. */
    due(
        enabled: { bot: BotProfile }[],
        bots: Record<string, BotPulseState>,
        now: number,
    ): WarmCandidate[] {
        const due = enabled.flatMap(({ bot }) =>
            Object.values(bots[bot.id]?.openThreads ?? {})
                .filter((thread) => this.#due(thread, now))
                .map((thread) => ({ bot, thread })),
        );

        return due.sort((a, b) => a.thread.updatedAt - b.thread.updatedAt);
    }

    #due(thread: Thread, now: number) {
        const age = now - thread.updatedAt;

        return age >= DUE_MS && age <= TOO_LATE_MS && !this.#gone(thread.chatId);
    }

    #gone(chat: ConversationId) {
        return !this.#ownChat(chat);
    }

    /**
     * Drop pointers past a day old, made before pointers held their answer, or whose chat was deleted, archived or is no
     * longer an own 1:1 chat.
     */
    async prune(bots: Record<string, BotPulseState>, now: number): Promise<void> {
        const stale = (thread: Thread) =>
            now - thread.updatedAt > EXPIRE_MS ||
            thread.answer === undefined ||
            this.#gone(thread.chatId);
        const any = Object.values(bots).some((state) =>
            Object.values(state.openThreads ?? {}).some(stale),
        );

        if (!any) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            for (const state of Object.values((await tx.doc(PulseLogDoc)).bots)) {
                for (const [key, thread] of Object.entries(state.openThreads ?? {})) {
                    if (stale(thread)) {
                        delete state.openThreads![key];
                    }
                }
            }
        }, context);
    }

    /**
     * What the classifier is asked about: the bot in a line and the chat's last messages up to the pointer's answer, tool
     * rows dropped and each clipped. Undefined when that answer is no longer the chat's newest message.
     */
    async #tail(bot: BotProfile, thread: Thread) {
        const conversation = await this.#app.harness.conversation(thread.chatId, context);
        const page = await conversation?.entries({}, TAIL.entries, undefined, context);
        const items = page?.items ?? [];
        const { answer } = thread;

        if (answer === undefined || newestMessage(items)?.id !== answer) {
            return undefined;
        }

        // Clipped here, not by `dialogue`: it would keep only the start of the answer.
        const upTo = items.filter((item) => Number(item.id) <= answer);
        const [last, ...earlier] = dialogue(upTo, Number.MAX_SAFE_INTEGER).slice(0, TAIL.messages);

        if (last?.role !== "assistant") {
            return undefined;
        }

        const before = earlier
            .map(({ role, text }) => ({ role, text: text.slice(0, TAIL.chars) }))
            .reverse();

        return {
            bot: { name: bot.name, role: snippet(bot.role, TAIL.role) },
            messages: [...before, { role: last.role, text: clipAnswer(last.text) }],
        };
    }

    /**
     * The classifier's one verdict on a due pointer: whether a reminder would help. No classifier, a daily cap reached, a
     * timeout or any other failure is a no: never a retry, never another model.
     */
    async #reminderHelps(bot: BotProfile, thread: Thread): Promise<boolean> {
        const app = this.#app;
        const state = await this.#tail(bot, thread);

        if (state === undefined) {
            return false;
        }

        const result = await app.classifier
            .classify({ purpose: "follow-up", state, questions: { remind: REMINDER_HELPS } })
            .catch((error: unknown) => {
                app.log(`warm follow-up classify: ${describe(error)}`);

                return undefined;
            });
        const verdict = result?.status === "answered" ? result.answers.remind : undefined;

        // A decisions-type classifier answers a yes/no question with a probability only: a half or more is a yes.
        return verdict?.type === "bool" && verdict.probability >= 0.5;
    }

    /** Drop a pointer, unless the chat got a newer one meanwhile. */
    async #drop(botId: string, thread: Thread) {
        await this.#app.harness.commit(async (tx) => {
            const threads = botPulse(await tx.doc(PulseLogDoc), botId).openThreads;
            const key = String(thread.chatId);

            if (threads?.[key]?.updatedAt === thread.updatedAt) {
                delete threads[key];
            }
        }, context);
    }

    /**
     * One warm follow-up: deferred (never queued or steered) unless the bot is quiet and the owner not watching. Only
     * then is the classifier asked, outside any commit; anything but a yes drops the pointer. The quiet check and the
     * owner's silence are checked again inside the admission, which a busy chat refuses.
     */
    async run({ bot, thread }: WarmCandidate, hooks: WarmHooks): Promise<PulseEntry> {
        const app = this.#app;
        const at = app.now();
        const deferred = (summary: string): PulseEntry => ({
            at,
            outcome: "deferred",
            summary,
        });
        const wait =
            hooks.halt() ??
            (await isBotQuietForPulse(app, bot.id, thread.chatId, { ownerCooldown: true })).reason;

        if (wait !== undefined) {
            return deferred(wait);
        }

        if (!(await this.#reminderHelps(bot, thread))) {
            await this.#drop(bot.id, thread);

            return deferred("No reminder is needed.");
        }

        const flight: Flight = {
            requestId: requestFor(ownerOf(app)!.id, `warm-${String(thread.chatId)}-${at}`),
            chatId: thread.chatId,
            at,
            openedAt: thread.updatedAt,
        };
        const prompt = followUpPrompt(Math.round((at - thread.updatedAt) / MINUTE));
        const admitted = await this.#admit(bot.id, flight, prompt, hooks.halt).catch(
            (error: unknown) => {
                if (error instanceof ConversationBusy) {
                    return "The chat got busy.";
                }

                throw error;
            },
        );

        // Deferred after a yes: the pointer stays and the next tick asks again. Documented limit: the classifier's answer
        // cache is per process, so a restart or a changed classifier model can cost one more call.
        return admitted === true ? this.#settle(bot, flight, hooks) : deferred(admitted);
    }

    async #admit(
        botId: string,
        flight: Flight,
        content: string,
        halt: () => string | undefined,
    ): Promise<true | string> {
        const app = this.#app;
        const { chatId: chat, requestId } = flight;
        const raw = await app.harness.conversation(chat, context);

        if (raw === undefined) {
            return "The chat is gone.";
        }

        app.spend.check(ownerOf(app)!, chat);
        const marker: Marker = { requestId };

        const drop = () => {
            if (this.#markers.get(Number(chat)) === marker) {
                this.#markers.delete(Number(chat));
            }
        };

        const result = await app.harness
            .commit(async (tx): Promise<true | string> => {
                await app.assertNotDeletedInTx(tx, chat);
                const why =
                    halt() ??
                    (await isBotQuietForPulse(app, botId, chat, { ownerCooldown: true, tx }))
                        .reason;

                if (why !== undefined) {
                    return why;
                }

                const state = botPulse(await tx.doc(PulseLogDoc), botId);

                const thread = state.openThreads?.[String(chat)];

                if (thread?.updatedAt !== flight.openedAt) {
                    return "The thread changed.";
                }

                if (this.#gone(chat) || !(await stillOpen(tx, chat, thread))) {
                    delete state.openThreads![String(chat)];

                    return "The thread closed.";
                }

                // Marked before the input exists: its run's end is never taken for an owner's turn.
                this.#markers.set(Number(chat), marker);
                // Persisted with the input: a restart marks and settles it once.
                state.warmInFlight = flight;
                // The chat's own model and transcript, no cold-resume cut: an unasked turn never rewrites its head.
                await admitWithColdResume(
                    tx,
                    raw,
                    { type: "input", content, whenBusy: "reject", requestId },
                    {
                        now: app.now(),
                        idleMinutes: 0,
                        minTokens: 0,
                        excluded: true,
                        deferred: false,
                    },
                );

                return true;
            }, context)
            .catch((error: unknown) => {
                drop();

                throw error;
            });

        if (result !== true) {
            drop();
        }

        return result;
    }

    /**
     * Record the warm turn once, in its own list, and consume its pointer, in one commit. A turn still running at the
     * wait's limit keeps its flight (marked recorded) so a restart marks it again.
     */
    async #settle(
        bot: BotProfile,
        { requestId, chatId: chat, at, openedAt }: Flight,
        hooks: Pick<WarmHooks, "answer" | "deliver">,
    ): Promise<PulseEntry> {
        const app = this.#app;
        const turn = await hooks.answer(chat, requestId);
        const model = (await app.harness.snapshot(AgentDoc, chat, context))?.model;
        const failed = turn.failed !== undefined;
        const said = (turn.failed ?? clipSummary(turn.text)) || "no text";
        const entry: PulseEntry = {
            at,
            outcome: failed ? "failed" : "spoke",
            summary: `Warm follow-up: ${said}`.slice(0, 200),
            ...(model ? { model: `${model.provider}/${model.modelId}` } : {}),
            ...(turn.cacheRead !== undefined ? { cacheRead: turn.cacheRead } : {}),
        };

        const recorded = await app.harness.commit(async (tx) => {
            const state = botPulse(await tx.doc(PulseLogDoc), bot.id);
            const submission = await tx.submissionByRequest(chat, requestId);
            const marker = this.#markers.get(Number(chat));
            const flight = state.warmInFlight;

            if (marker?.requestId === requestId && submission?.entry !== undefined) {
                marker.entry = Number(submission.entry);
            }

            // Recorded once: a second settle of the same turn writes and delivers nothing.
            if (flight?.requestId !== requestId || flight.recorded === true) {
                return false;
            }

            recordFollowUp(state, entry);

            if (state.openThreads?.[String(chat)]?.updatedAt === openedAt) {
                delete state.openThreads[String(chat)];
            }

            if (running(submission)) {
                flight.recorded = true;
            } else {
                delete state.warmInFlight;
            }

            return true;
        }, context);

        if (!recorded) {
            return entry;
        }

        // Documented limit: the record and the flight are committed before this delivery. A crash between the two loses
        // the notification, never the visible answer or the record.
        await hooks.deliver(bot, chat, entry);

        return entry;
    }

    /**
     * After a restart, before Durable resumes any turn: each bot's admitted warm input is marked again and, unless
     * recorded at the turn limit, settled once, whether its turn still runs or already answered before the crash.
     */
    async restore(
        bots: Record<string, BotPulseState>,
        settle: (botId: string, work: () => Promise<PulseEntry>) => void,
        hooks: (botId: string) => WarmHooks,
    ): Promise<void> {
        const app = this.#app;

        for (const [botId, { warmInFlight: flight }] of Object.entries(bots)) {
            const bot = app.bots.list().find((each) => each.bot.id === botId)?.bot;

            if (flight === undefined || bot === undefined) {
                continue;
            }

            // One unreadable chat never keeps the engine from starting.
            const submission = await app.harness
                .commit((tx) => tx.submissionByRequest(flight.chatId, flight.requestId), context)
                .catch((error: unknown) => {
                    app.log(`warm follow-up restore: ${describe(error)}`);

                    return null;
                });

            if (submission === null) {
                continue;
            }

            if (submission === undefined || (flight.recorded === true && !running(submission))) {
                await this.#forget(botId, flight.requestId).catch((error: unknown) =>
                    app.log(`warm follow-up restore: ${describe(error)}`),
                );
                continue;
            }

            this.#markers.set(Number(flight.chatId), {
                requestId: flight.requestId,
                ...(submission.entry === undefined ? {} : { entry: Number(submission.entry) }),
            });

            if (flight.recorded !== true) {
                // Settling is the engine's tracked work; its errors are logged there.
                settle(botId, () => this.#settle(bot, flight, hooks(botId)));
            }
        }
    }

    /** Drop a bot's warm flight that has nothing left to settle or mark. */
    async #forget(botId: string, requestId: string) {
        await this.#app.harness.commit(async (tx) => {
            const state = botPulse(await tx.doc(PulseLogDoc), botId);

            if (state.warmInFlight?.requestId === requestId) {
                delete state.warmInFlight;
            }
        }, context);
    }
}
