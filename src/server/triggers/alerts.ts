/**
 * Push notifications: who hears about what, and when. Pi finished, Pi needs approval, mentions, and chat messages go
 * to the people who take part in a session, unless they are looking at it or turned that kind off. A routine's own
 * run that ends without a failure, and a script routine's output, are unsolicited: they wait in the Noise filter
 * (`attention.ts`). A linked session or delegation finishing is `subagent`, off by default. Replies to a person (also
 * in a routine's chat), reminders in ordinary chats, approvals and every failure (`failure`) go out here at once.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { AuthorsDoc, ChatDoc } from "../storage/docs.ts";
import { describe } from "../runtime/errors.ts";
import { entryText, projectEntry, snippet } from "../sessions/records/projection.ts";
import type { RoutineProvenance } from "./attention.ts";
import { pushSubject, type PushMessage, type PushPrefs } from "./push.ts";

const context = BACKGROUND_CONTEXT;

/** How long a requested run must stay finished before "Pi finished" is pushed: a follow-up often starts right away. */
const DONE_DELAY_MS = 3000;
/**
 * A call is offered for allowing from a notification only when all of it shows there, collapsed: one short line. A
 * longer one could hide its risky part below the fold; it opens the app instead. Denying is always offered.
 */
const MAX_NOTIFIED_CALL = 120;
/** Characters that break a line, are invisible, or reorder text (or one `visible` wrote out): such a call may not read as it runs. */
const DISGUISING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\\u\{[0-9A-F]+\}/u;

type AssistantProjected = ReturnType<typeof projectEntry> & { kind: "assistant" };

const doneBody = (
    answer: AssistantProjected | undefined,
    failure: string | undefined,
    failed: boolean,
) => {
    if (!failed) {
        return (answer ? entryText(answer) : "") || "Done.";
    }

    const fb =
        answer?.stopReason === "length"
            ? "Response hit output limit."
            : "The model request failed.";

    return failure ?? answer?.error ?? fb;
};

export function composeDoneMessage(
    id: ConversationId,
    title: string,
    answer?: AssistantProjected,
    failure?: string,
    opts?: { forceFail?: boolean; tag?: string },
) {
    const failed = Boolean(
        failure !== undefined || opts?.forceFail || answer?.stopReason === "error",
    );

    return {
        failed,
        message: {
            title: `${failed ? "Pi stopped with an error" : "Pi finished"} · ${title}`,
            body: snippet(doneBody(answer, failure, failed), 400),
            url: `/s/${id}`,
            tag: opts?.tag ?? `done-${id}`,
        },
    };
}

/** Compose an already-bound routine answer entry for `attention.ts` (never reads "latest"). */
export function composeBoundRoutine(
    id: ConversationId,
    title: string,
    entry: EntryRecord | undefined,
    answerId: number,
    opts: { quiet?: boolean; program?: boolean },
) {
    const proj = entry ? projectEntry(entry) : undefined;
    const answer = proj?.kind === "assistant" ? proj : undefined;

    if (
        !answer ||
        answer.stopReason === "aborted" ||
        (opts.quiet && answer.stopReason === "stop")
    ) {
        return undefined;
    }

    const forceFail = opts.program === true && answer.stopReason !== "stop";
    const tag =
        forceFail || answer.stopReason === "error" ? `done-${id}` : `attention-${id}-${answerId}`;

    return composeDoneMessage(id, title, answer, undefined, { forceFail, tag });
}

export class Alerts {
    readonly #app: NadiApp;
    readonly #doneTimers = new Map<ConversationId, NodeJS.Timeout>();
    /** Approvals already announced, so each one is pushed once. */
    #approvalIds = new Set<string>();

    constructor(app: NadiApp) {
        this.#app = app;
    }

    /** Push to one person about a conversation, unless they cannot see it, turned that kind off, or are looking at it. */
    async push(
        userId: string,
        id: ConversationId,
        kind: keyof PushPrefs,
        message: PushMessage,
        urgency: "normal" | "high" = "normal",
    ): Promise<void> {
        const app = this.#app;
        const store = app.pushStore;
        const user = app.config.userById(userId);

        if (store === undefined || user === undefined || !app.canSee(user, id)) {
            return;
        }

        if (
            !store.prefs(userId)[kind] ||
            app.watching(userId, id) ||
            store.subscriptions(userId).length === 0
        ) {
            return;
        }

        await store.notify(userId, message, {
            urgency,
            subject: pushSubject(app.access?.url),
        });
    }

    /** Push to the full owner about a Group thread, unless turned off or already watching that Group. */
    async pushGroup(
        groupId: string,
        kind: keyof PushPrefs,
        message: PushMessage,
        urgency: "normal" | "high" = "normal",
    ): Promise<void> {
        const app = this.#app;
        const store = app.pushStore;
        const owner = ownerOf(app);

        if (store === undefined || owner === undefined || owner.sessions !== undefined) {
            return;
        }

        if (
            !store.prefs(owner.id)[kind] ||
            app.watchingGroup(owner.id, groupId) ||
            store.subscriptions(owner.id).length === 0
        ) {
            return;
        }

        await store.notify(owner.id, message, {
            urgency,
            subject: pushSubject(app.access?.url),
        });
    }

    /** A Group round or delegated/late reply landed: one push to the owner linking straight to that Group. */
    groupUpdate(
        groupId: string,
        groupName: string,
        reply: { name: string; text: string; failed?: boolean },
    ): void {
        if (this.#app.pushStore === undefined) {
            return;
        }

        const failed = reply.failed === true;
        const message: PushMessage = {
            title: failed ? `${reply.name} failed · ${groupName}` : `${reply.name} · ${groupName}`,
            body: snippet(reply.text || "Done.", 400),
            url: `/?group=${encodeURIComponent(groupId)}`,
            tag: `group-${groupId}`,
        };

        void this.pushGroup(
            groupId,
            failed ? "failure" : "done",
            message,
            failed ? "high" : "normal",
        ).catch((error: unknown) => this.#app.log(`push failed: ${describe(error)}`));
    }

    /**
     * A run started or ended. "Pi finished" goes out once it has stayed finished for a moment. `failure`: the run failed
     * with this line (`app.ts` `failureText`), also when no answer of Pi's says so, as when its compaction failed.
     */
    runChanged(id: ConversationId, busy: boolean, failure?: string): void {
        clearTimeout(this.#doneTimers.get(id));
        this.#doneTimers.delete(id);

        // An owner's 1:1 bot turn ending on a clean answer leaves a warm follow-up pointer (`pulse-followup.ts`).
        if (!busy) {
            void this.#app.pulses.followUps
                .turnEnded(id, failure)
                .catch((error: unknown) => this.#app.log(`open thread: ${describe(error)}`));
            void this.#app.pulses
                .ownerRepliedInPulseChat(id)
                .catch((error: unknown) => this.#app.log(`pulse engagement: ${describe(error)}`));
        }

        // A pulse's or warm follow-up's end is the pulse engine's to deliver (a quiet pulse: nothing; said something: the Noise filter).
        if (
            busy ||
            this.#app.sessionMeta(id) === undefined ||
            this.#app.pushStore === undefined ||
            this.#app.pulses.ownsRun(id)
        ) {
            return;
        }

        const routine = failure === undefined ? this.#app.attention.resolveRoutine(id) : undefined;

        if (routine !== undefined) {
            void this.#app.attention
                .offer(id, undefined, routine)
                .catch((error: unknown) => this.#app.log(`alert not held: ${describe(error)}`));

            return;
        }

        const timer = setTimeout(() => {
            this.#doneTimers.delete(id);
            // A routine run its bot settled quietly has nothing to tell; a failure or the owner's follow-up still goes out.
            void this.#app.schedules
                .quietlySettled(id, failure)
                .then((quiet) => (quiet ? undefined : this.#pushDone(id, failure)))
                .catch((error: unknown) => this.#app.log(`push failed: ${describe(error)}`));
        }, DONE_DELAY_MS);

        timer.unref();
        this.#doneTimers.set(id, timer);
    }

    async #pushDone(id: ConversationId, failure?: string): Promise<void> {
        const done = await this.#composeDone(id, failure);

        if (done) {
            await this.sendDone(id, done.message, done.failed);
        }
    }

    /** What a finished run says; a routine's failure is pushed here. Undefined: nothing to say. */
    async #composeDone(
        id: ConversationId,
        failure?: string,
    ): Promise<{ message: PushMessage; failed: boolean } | undefined> {
        const app = this.#app;

        if (app.isBusy(id)) {
            return;
        }

        const conversation = await app.harness.conversation(id, context);

        if (conversation === undefined) {
            return;
        }

        // A routine that failed says which, and asks for a look sooner than a finished run. A run with no model to ask
        // fails before it answers anything, so this goes out without an answer to show.
        const routine = await app.schedules.failedSending(id).catch(() => undefined);

        if (routine !== undefined) {
            await this.pushRoutineFailed(id, routine);

            return;
        }

        const page = await conversation.entries({}, 12, undefined, context);
        const last = page.items
            .map((entry) => projectEntry(entry))
            .find((entry) => entry?.kind === "assistant");

        // A run that failed before any answer (its compaction failed, its model is gone) leaves the last answer as it
        // was: the failure says what happened, not that answer.
        if (
            failure === undefined &&
            (last?.kind !== "assistant" || last.stopReason === "aborted")
        ) {
            return;
        }

        const title = await app.conversationTitle(id);

        return composeDoneMessage(
            id,
            title,
            last?.kind === "assistant" ? last : undefined,
            failure,
        );
    }

    async sendDone(id: ConversationId, message: PushMessage, failed: boolean): Promise<void> {
        const app = this.#app;
        // A failure is never muted with handed-off work: it waits for a person.
        const kind = failed ? "failure" : this.#handedOff(id) ? "subagent" : "done";

        for (const userId of await this.participants(id)) {
            // The main bot follows this run and tells them what came of it: one notification, not two.
            if (await app.sessionTools.reportsOn(id, userId).catch(() => false)) {
                continue;
            }

            // A failure waits for a person: it goes out at once, also to a phone that saves its battery.
            void this.push(userId, id, kind, message, failed ? "high" : "normal");
        }
    }

    /**
     * A delegation's brief ending in any chat, or a linked or delegated chat's own work ending: unless a person wrote
     * its newest message themselves.
     */
    #handedOff(id: ConversationId): boolean {
        const { attribution, bots } = this.#app;

        return (
            attribution.handedLast(id) ||
            (!attribution.wroteLast(id) &&
                (this.#app.sessionMeta(id)?.linkedFrom !== undefined ||
                    bots.delegations.sourceOf(id) !== undefined))
        );
    }

    /** A schedule's run failed: everyone in the session hears which, sooner than of a finished run. */
    async pushRoutineFailed(
        id: ConversationId,
        routine: { schedule: { text: string } | undefined; error: string },
    ): Promise<void> {
        const app = this.#app;
        const title = await app.conversationTitle(id);
        const what =
            routine.schedule === undefined
                ? "A scheduled message"
                : `“${snippet(routine.schedule.text, 60)}”`;
        const message: PushMessage = {
            title: `Routine failed · ${title}`,
            body: snippet(`${what}: ${routine.error}`, 400),
            url: `/s/${String(id)}`,
            tag: `done-${String(id)}`,
        };

        // Even while the main bot follows the session: its report need not say the routine failed (a message of its own waiting
        // behind the routine is reported as not taken, and a run with no model has no answer to report).
        for (const userId of await this.participants(id)) {
            void this.push(userId, id, "failure", message, "high");
        }
    }

    /** A gate script failed and left a note in `id`: its people hear which gate and the fixed reason, never its output. */
    async pushGateNotice(id: ConversationId, gate: string, reason: string): Promise<void> {
        const title = await this.#app.conversationTitle(id);
        const message: PushMessage = {
            title: `Gate failed · ${title}`,
            body: snippet(`The gate script “${gate}” failed: ${reason}.`, 400),
            url: `/s/${String(id)}`,
            tag: `gate-${String(id)}`,
        };

        const people = await this.participants(id);
        const owner = ownerOf(this.#app);

        if (owner !== undefined) {
            people.add(owner.id);
        }

        await Promise.all(
            [...people].map((userId) => this.push(userId, id, "failure", message, "high")),
        );
    }

    /** A script-only routine delivered, unasked: its output's start waits for the owner's Noise filter. */
    async pushScriptOutput(
        id: ConversationId,
        name: string,
        output: string,
        provenance?: RoutineProvenance,
    ): Promise<void> {
        return this.#app.attention.offer(
            id,
            {
                title: name,
                body: snippet(output, 400),
                url: `/s/${String(id)}`,
                tag: `routine-${String(id)}`,
            },
            provenance,
        );
    }

    /** New approvals go out to everyone in the session who can answer them. */
    announceApprovals(): void {
        const app = this.#app;
        const pending = app.approvals.all();
        const fresh = pending.filter((approval) => !this.#approvalIds.has(approval.id));

        this.#approvalIds = new Set(pending.map((approval) => approval.id));

        if (app.pushStore === undefined) {
            return;
        }

        for (const approval of fresh) {
            void (async () => {
                const root = app.rootOf(approval.conversationId);
                const groupRoom = app.sessionMeta(root)?.groupRoom;

                // Group cards always push open-only directly to the Group (never to hidden `/s/<roomId>`
                // and never carrying Allow/Deny notification actions or secret text).
                if (groupRoom !== undefined) {
                    const groupName = await app.groups.cardGroupName(approval);

                    if (groupName === undefined) {
                        return;
                    }

                    const title = approval.hostLaunch
                        ? `Antigravity needs approval · ${groupName}`
                        : approval.secret !== undefined
                          ? `Secret requested · ${groupName}`
                          : approval.form !== undefined
                            ? `Bot asks you · ${groupName}`
                            : `Approval needed · ${groupName}`;
                    const body = approval.hostLaunch
                        ? "Open Nadi to review the Host launch."
                        : approval.secret !== undefined
                          ? "Open Nadi to answer in this group."
                          : approval.form !== undefined
                            ? snippet(approval.reason, 400)
                            : "Open Nadi to review in this group.";

                    await this.pushGroup(
                        groupRoom.groupId,
                        "approval",
                        {
                            title,
                            body,
                            url: `/?group=${encodeURIComponent(groupRoom.groupId)}`,
                            tag: `approval-${approval.id}`,
                        },
                        "high",
                    );

                    return;
                }

                // For a private launch, send no approval metadata: the notification must open the
                // full card, not offer actions.
                if (approval.hostLaunch) {
                    const owner = ownerOf(app);

                    if (owner) {
                        await this.push(
                            owner.id,
                            approval.bubbleTo ?? root,
                            "approval",
                            {
                                title: "Antigravity needs approval",
                                body: "Open Nadi to review the Host launch.",
                                url: "/s/" + String(approval.bubbleTo ?? root),
                                tag: "approval-" + approval.id,
                            },
                            "high",
                        );
                    }

                    return;
                }

                const title = await app.conversationTitle(root);
                const call = `${approval.tool}: ${approval.subject}`;
                const shown =
                    !DISGUISING.test(approval.subject) && call.length <= MAX_NOTIFIED_CALL;
                let people = await this.participants(root);

                if (people.size === 0) {
                    people = new Set(app.config.users.map((each) => each.id));
                }

                for (const userId of people) {
                    const user = app.config.userById(userId);

                    if (user === undefined || user.role === "viewer") {
                        continue;
                    }

                    // A question (Pi's `ask`) goes to the person who answers it, and is answered in the app: a
                    // notification's Allow cannot choose. It says what it asks.
                    if (approval.form !== undefined) {
                        if (app.cannotAllow(user, approval) === undefined) {
                            void this.push(
                                userId,
                                approval.conversationId,
                                "approval",
                                {
                                    title: `Pi asks you · ${title}`,
                                    body: snippet(approval.reason, 400),
                                    url: `/s/${String(approval.conversationId)}`,
                                    tag: `approval-${approval.id}`,
                                },
                                "high",
                            );
                        }

                        continue;
                    }

                    const message: PushMessage = {
                        title: `Pi needs approval · ${title}`,
                        body: snippet(call, 400),
                        url: `/s/${String(approval.conversationId)}`,
                        tag: `approval-${approval.id}`,
                        approval: {
                            id: approval.id,
                            // A Secret box is saved on its card, never allowed from a notification.
                            allow:
                                shown &&
                                approval.secret === undefined &&
                                app.cannotAllow(user, approval) === undefined,
                        },
                    };

                    void this.push(userId, approval.conversationId, "approval", message, "high");
                }
            })().catch((error: unknown) => app.log(`push failed: ${describe(error)}`));
        }
    }

    /** People who take part in a session: whoever started it, wrote to Pi, or chatted there. */
    async participants(id: ConversationId): Promise<Set<string>> {
        const app = this.#app;
        const root = app.rootOf(id);
        const people = new Set<string>();
        const createdBy = app.sessionMeta(root)?.createdBy;

        if (createdBy !== undefined) {
            people.add(createdBy);
        }

        for (const userId of Object.values(
            (await app.harness.snapshot(AuthorsDoc, root, context))?.entries ?? {},
        )) {
            people.add(userId);
        }

        for (const message of (await app.harness.snapshot(ChatDoc, root, context))?.messages ??
            []) {
            if (message.kind !== "event") {
                people.add(message.userId);
            }
        }

        return people;
    }

    close(): void {
        for (const timer of this.#doneTimers.values()) {
            clearTimeout(timer);
        }

        this.#doneTimers.clear();
    }
}
