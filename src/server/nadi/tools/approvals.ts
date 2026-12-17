/** Shared payment and question helpers, run attribution, and legacy approval data. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    CompactionTask,
    defineDoc,
    defineExtension,
    hook,
    type ConversationId,
    type EntryRecord,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { ApprovalAnswer } from "../../extension-runtime/host.ts";
import { AuthorsDoc, rebased } from "../../storage/docs.ts";
import { ownerOf } from "../bots/owner.ts";
import { urlSite } from "../computer/access/sites.ts";
import { isDelegationEntry, isResultEntry } from "../bots/coordination/delegation-entries.ts";
import { cutWhole, tailWhole } from "../../sessions/records/cut.ts";

/** The persisted prefix used by existing approval questions. */
const STORED_APPROVAL_PREFIX = "noid:";

/** The start of the id of a question auto review raised: never made into an "always allow" rule. */
export const AUTO_REVIEW_APPROVAL = `${STORED_APPROVAL_PREFIX}review:`;
/** The start of the id of a question asked every time: never made into an "always allow" rule. */
export const EVERY_TIME_APPROVAL = `${STORED_APPROVAL_PREFIX}every:`;

/** Legacy Always allow rules. Retain the stored document for older readers; A1 does not consult it. */
export const ApprovalRulesDoc = defineDoc<{
    rules: { bot: string; tool: string; at: number; by: string }[];
}>({
    kind: "x.noid.approval-rules",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ rules: [] }),
});

/**
 * A subject `clipMiddle` cut: what is not shown could be anything, so such a call is never allowed, only denied. In a
 * command the marker stands on lines of its own; in an argument shown as JSON its new lines are written `\n`.
 */
export const NOT_SHOWN = /(?:\n|\\n)… \d+ characters not shown …(?:\n|\\n)/;

/** Text too long to hold whole: its start and its end, and between them how much is not shown, so the card says so. */
export function clipMiddle(text: string, max: number): string {
    return text.length <= max
        ? text
        : `${cutWhole(text, max / 2)}\n… ${String(text.length - max)} characters not shown …\n${tailWhole(text, max / 2)}`;
}

/**
 * Tools whose results bring in nothing someone else wrote: the bot's own notes and plans, the lists of its sessions
 * and bots (titles come on one line, quoted, as data), and what the session tools say they did (written by the server:
 * a session started, a message sent, a run followed, stopped, or archived), so starting two sessions does not ask for
 * the second. Any other result (a page, a file, a command's output, another session's words, a subagent's report,
 * the calls waiting for approval, which hold what other bots wrote) taints the run (rakazo's `toolResultTaintsRun`).
 */
export const CLEAN_RESULTS = new Set([
    "memory",
    "bot_settings",
    "schedule",
    "goal",
    "sessions",
    "session_start",
    "session_send",
    "session_follow",
    "session_stop",
    "session_archive",
    // What the owner chose on a question's card (`ask.ts`).
    "ask",
    // tool_search is not clean: it can return descriptions and schemas from an MCP peer.
]);
/** How many of a conversation's newest entries are looked through for the run since the owner last wrote. */
const RUN_LOOKBACK = 500;

/** A tool call in a stored assistant message: its id, tool, and arguments. */
type StoredCall = {
    type?: string;
    id?: string;
    name?: string;
    arguments?: Record<string, unknown>;
};

const runInput = (entry: EntryRecord) =>
    entry.kind === "pi.user" || isResultEntry(entry) || isDelegationEntry(entry);

const runOwner = async (app: NadiApp, id: ConversationId) =>
    (await app.bots.delegations.hasResultInput(id, BACKGROUND_CONTEXT))
        ? undefined
        : ownerOf(app)?.id;

/**
 * A bot's run so far, back to the message it answers: whether the owner wrote that message, whether a tool brought in
 * what someone else wrote since, and the sites its browser opened since (calls that ran, not this one). Read from the
 * conversation, so a restart finds the same. Nothing found within the lookback counts as not the owner's.
 */
export async function runSoFar(
    app: NadiApp,
    id: ConversationId,
    callId: string,
): Promise<{ byOwner: boolean; delegated: boolean; outside: boolean; opened: Set<string> }> {
    const ownerId = await runOwner(app, id);
    const written = (await app.harness.snapshot(AuthorsDoc, id, BACKGROUND_CONTEXT))?.entries ?? {};
    const conversation = await app.harness.conversation(id, BACKGROUND_CONTEXT);
    const page = await conversation?.entries({}, RUN_LOOKBACK, undefined, BACKGROUND_CONTEXT);
    const ran = new Set<string>();
    const opened = new Set<string>();
    let outside = false;

    // Newest first: a call's result comes before the message that made it.
    for (const entry of page?.items ?? []) {
        const message = entry.model?.[0] as
            | { toolName?: unknown; toolCallId?: unknown; isError?: unknown; content?: unknown }
            | undefined;

        if (runInput(entry)) {
            return {
                byOwner: ownerId !== undefined && written[String(entry.id)] === ownerId,
                delegated: isDelegationEntry(entry),
                outside,
                opened,
            };
        }

        if (entry.kind === "pi.tool-result") {
            outside ||= !CLEAN_RESULTS.has(String(message?.toolName ?? ""));

            if (message?.isError !== true) {
                ran.add(String(message?.toolCallId ?? ""));
            }
        }

        if (entry.kind === "pi.assistant" && Array.isArray(message?.content)) {
            for (const block of message.content as StoredCall[]) {
                const url = block.arguments?.url;

                if (
                    block.type === "toolCall" &&
                    block.name === "browser" &&
                    block.arguments?.action === "navigate" &&
                    typeof url === "string" &&
                    block.id !== callId &&
                    ran.has(String(block.id))
                ) {
                    const site = urlSite(url);

                    if (site !== undefined) {
                        opened.add(site);
                    }
                }
            }
        }
    }

    return { byOwner: false, delegated: false, outside: true, opened };
}

/** How long a question waits before denial (NADI_APPROVAL_MINUTES, default an hour). */
export function waitMs(): number {
    const minutes = Number(
        process.env.NADI_APPROVAL_MINUTES ?? process.env.NOID_APPROVAL_MINUTES ?? 60,
    );

    return (minutes > 0 ? minutes : 60) * 60_000;
}

/** Who answered a bot's call that nobody answered in `waitMs`: no. */
export const NOBODY_IN_TIME = "nobody, in time";

/** Answer a bot's waiting call `id` no once `waitMs` is over: a timer to clear once it is answered. */
export function denyInTime(
    approvals: { answer(id: string, answer: ApprovalAnswer): unknown },
    id: string,
): NodeJS.Timeout {
    const timer = setTimeout(
        () => approvals.answer(id, { allow: false, by: NOBODY_IN_TIME }),
        waitMs(),
    );

    timer.unref();

    return timer;
}

/** Preserve origin-aware compaction. Tool calls from result turns use each action's own limits. */
export function createApprovals(app: NadiApp) {
    return defineExtension({
        name: "noid-approvals",
        hooks: [
            hook(CompactionTask, {
                beforeCompact: (compaction, api, context) =>
                    app.nadiCompaction.summarize(compaction, api, context),
            }),
        ],
    });
}
