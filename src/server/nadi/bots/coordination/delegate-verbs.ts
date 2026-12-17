/**
 * `bot_delegate`'s verbs: the one bot-to-bot tool. Bot mail (`system.mail`) grants it, and the tool guard checked that
 * live grant before any verb runs. What a verb may then do depends on the chat:
 *
 * - It may start work (its "Can delegate to" list, `Delegations.canActFrom`): every verb. `start`, `status`, `read`,
 *   `stop` and `list` with `query` or `profile` keep the delegation handlers' own checks (delegates list, receipt
 *   ownership, Groups); `list` alone shows the bots it may reach and its live peers.
 * - Bot mail only (peer-only): `list` alone (live peers), `send`/`ask` with `peer`, `reply`, and `send` with `to`
 *   only under direct intercom, which then reaches the main bot alone.
 *
 * Direct mail always needs `intercomDirect` and a recipient on the list or the main bot; a Group never sees the roster
 * and reaches only its own tasks.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { bool, opt, str } from "@earendil-works/pi-schema";
import type { NadiApp } from "../../../app.ts";
import { isRawEmpty } from "../../../runtime/optional-args.ts";
import type { IntercomArgs } from "./intercom.ts";

export const DELEGATE_ACTIONS = [
    "start",
    "send",
    "ask",
    "reply",
    "list",
    "status",
    "stop",
    "read",
] as const;
export type DelegateAction = (typeof DELEGATE_ACTIONS)[number];

export const DELEGATE_VERB_FIELDS = {
    action: opt(
        StringEnum(DELEGATE_ACTIONS, {
            description: "What to do. Omit only for older calls (brief alone, id alone, mode).",
        }),
    ),
    peer: opt(str({ description: "send/ask: a live teammate or your own task, by ID from list" })),
    to: opt(
        str({ description: "send: a bot's name, as direct mail (its own permission, no Groups)" }),
    ),
    message: opt(str({ description: "send/ask/reply: the text" })),
    askId: opt(str({ description: "reply: the askId of the question you answer" })),
    steer: opt(bool({ description: "send with to: join that bot's running work now" })),
};

const START_KEYS = [
    ...["brief", "refs", "profile", "chat", "reason", "model", "thinking", "folder"],
    ...["resourceKey", "role", "replace"],
];

/** The fields each verb reads; others are dropped, never routed elsewhere. */
const VERB_KEYS: Readonly<Record<DelegateAction, readonly string[]>> = {
    start: START_KEYS,
    status: ["id", "includeAnswer"],
    read: ["id", "offset", "limit"],
    stop: ["id"],
    list: ["query", "profile", "cursor", "limit"],
    send: ["peer", "to", "message", "steer"],
    ask: ["peer", "message"],
    reply: ["askId", "message"],
};

/** Verbs a bot with bot mail only may use: what its live teammates need. */
const PEER_VERBS: ReadonlySet<DelegateAction> = new Set(["send", "ask", "reply", "list"]);
const PEER_ONLY =
    "With bot mail only (no Can delegate to list), bot_delegate answers live teammates: list, send or ask with peer, reply.";

type Reply = { output: { type: "text"; text: string }[] };
/** An intercom ask parks the call until its reply: a sleep, not a reply. */
type VerbResult = Reply | Awaited<ReturnType<NadiApp["botMail"]["intercom"]>>;
type VerbArgs = Record<string, unknown> & { action: DelegateAction };

/** The delegation side of the facade, kept in `Delegations` with the receipts it reads. */
export type DelegateHandlers = {
    /** Whether this chat may start work, and whether its turn belongs to a Group. */
    scope(): Promise<{ full: boolean; group: boolean }>;
    start(args: Record<string, unknown>): Promise<Reply>;
    status(id: string, includeAnswer: boolean): Promise<Reply>;
    recall(request: Record<string, unknown>): Promise<Reply>;
    chats(profile: string): Promise<Reply>;
    stop(id: string): Promise<Reply>;
};

const reply = (text: string): Reply => ({ output: [{ type: "text", text }] });

/** Whether a call names a verb; without one it is an older call, parsed as before. */
export function hasAction(input: unknown): boolean {
    const action = (input as { action?: unknown } | null | undefined)?.action;

    return typeof action === "string" && action.trim() !== "";
}

/** One boundary for empty optional values (`""`, `null`, `[]`, `{}`): absent, then only the verb's own fields. */
export function verbArgs(raw: Record<string, unknown>): VerbArgs {
    const action = String(raw.action).trim() as DelegateAction;
    const keys = Object.hasOwn(VERB_KEYS, action) ? VERB_KEYS[action] : undefined;

    if (keys === undefined) {
        throw new Error(`Unknown action. Use one of: ${DELEGATE_ACTIONS.join(", ")}.`);
    }

    const out: VerbArgs = { action };

    for (const key of keys) {
        if (!isRawEmpty(raw[key])) {
            out[key] = raw[key];
        }
    }

    return out;
}

function pick(args: VerbArgs, keys: readonly string[]) {
    return Object.fromEntries(keys.flatMap((key) => (key in args ? [[key, args[key]]] : [])));
}

function needed(args: VerbArgs, key: string): string {
    const value = args[key];

    if (typeof value !== "string") {
        throw new Error(`${args.action} needs ${key}.`);
    }

    return value;
}

async function list(
    app: NadiApp,
    handlers: DelegateHandlers,
    args: VerbArgs,
    api: ToolExecutionApi,
    scope: { full: boolean; group: boolean },
) {
    if (args.query !== undefined) {
        return handlers.recall({ mode: "search", ...pick(args, VERB_KEYS.list) });
    }

    if (args.profile !== undefined) {
        return handlers.chats(String(args.profile));
    }

    const peers = `Your live tasks and teammates (peer IDs):\n${await app.botMail.peers(api)}`;

    if (!scope.full || scope.group) {
        return reply(peers);
    }

    return reply(`Bots:\n${await app.botMail.roster(api.conversationId)}\n\n${peers}`);
}

/** Run one verb through its handler, within what this chat may do now. */
export async function runDelegateVerb(
    app: NadiApp,
    handlers: DelegateHandlers,
    raw: Record<string, unknown>,
    api: ToolExecutionApi,
): Promise<VerbResult> {
    const args = verbArgs(raw);
    const scope = await handlers.scope();
    const peerList =
        args.action === "list" && args.query === undefined && args.profile === undefined;

    if (!scope.full && (!PEER_VERBS.has(args.action) || (args.action === "list" && !peerList))) {
        throw new Error(PEER_ONLY);
    }

    switch (args.action) {
        case "start":
            return handlers.start(args);
        case "status":
            return handlers.status(needed(args, "id"), args.includeAnswer === true);
        case "read":
            return handlers.recall({
                mode: "read",
                id: needed(args, "id"),
                ...pick(args, ["offset", "limit"]),
            });
        case "stop":
            return handlers.stop(needed(args, "id"));
        case "list":
            return list(app, handlers, args, api, scope);
        default:
            return app.botMail.intercom(args as IntercomArgs, api);
    }
}
