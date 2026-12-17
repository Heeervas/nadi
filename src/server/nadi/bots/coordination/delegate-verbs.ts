/**
 * `bot_delegate`'s verbs: one model-facing tool over the handlers it absorbed (`bot_intercom`, `bots`,
 * `bot_sessions`). Each verb keeps the check its old tool had, so no stored grant is renamed or widened:
 *
 * - `start`, `status`, `read`, `stop` and receipt search (`list` with `query`): `bot_delegate`'s own grant, which the
 *   tool guard already checked, and the delegation handlers' own checks (delegates list, receipt ownership, Groups).
 * - `send`, `ask`, `reply`: the live `bot_intercom` grant, then the intercom body (direct mail still needs
 *   `intercomDirect`; Groups still reach only their own tasks).
 * - `list` without fields: the bot roster under `bots`, live peers under `bot_intercom`; `list` with `profile`: that
 *   bot's recent chats under `bot_sessions`, which still refuses Groups.
 */
import type { Context } from "@earendil-works/chord/context";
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

const GRANT_OFF: Readonly<Record<string, string>> = {
    bot_intercom: "Bot intercom (send, ask, reply) is off for this bot.",
    bot_sessions: "Listing a bot's chats is off for this bot.",
};

type Reply = { output: { type: "text"; text: string }[] };
/** An intercom ask parks the call until its reply: a sleep, not a reply. */
type VerbResult = Reply | Awaited<ReturnType<NadiApp["botMail"]["intercom"]>>;
type VerbArgs = Record<string, unknown> & { action: DelegateAction };

/** The delegation side of the facade, kept in `Delegations` with the receipts it reads. */
export type DelegateHandlers = {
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

/** The live grant of a legacy tool, as its own call would be checked now (delegated chains included). */
async function granted(app: NadiApp, api: ToolExecutionApi, ctx: Context, tool: string) {
    const id = api.conversationId;

    return (
        (await app.toolPolicies.allows(id, ctx))(tool) &&
        (await app.toolPolicies.check(id, tool, ctx, api.taskId)) === undefined
    );
}

async function requireGrant(app: NadiApp, api: ToolExecutionApi, ctx: Context, tool: string) {
    if (!(await granted(app, api, ctx, tool))) {
        throw new Error(GRANT_OFF[tool] ?? `${tool} is off for this bot.`);
    }
}

async function list(
    app: NadiApp,
    handlers: DelegateHandlers,
    args: VerbArgs,
    api: ToolExecutionApi,
    ctx: Context,
) {
    if (args.query !== undefined) {
        return handlers.recall({ mode: "search", ...pick(args, VERB_KEYS.list) });
    }

    if (args.profile !== undefined) {
        await requireGrant(app, api, ctx, "bot_sessions");

        return handlers.chats(String(args.profile));
    }

    const parts: string[] = [];

    if (await granted(app, api, ctx, "bots")) {
        parts.push(`Bots:\n${await app.botMail.roster(api.conversationId)}`);
    }

    if (await granted(app, api, ctx, "bot_intercom")) {
        parts.push(`Your live tasks and teammates (peer IDs):\n${await app.botMail.peers(api)}`);
    }

    if (parts.length === 0) {
        throw new Error("Bot mail is off for this bot: nothing to list.");
    }

    return reply(parts.join("\n\n"));
}

/** Run one verb through the handler it always had, after that handler's own grant. */
export async function runDelegateVerb(
    app: NadiApp,
    handlers: DelegateHandlers,
    raw: Record<string, unknown>,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<VerbResult> {
    const args = verbArgs(raw);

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
            return list(app, handlers, args, api, ctx);
        default:
            await requireGrant(app, api, ctx, "bot_intercom");

            return app.botMail.intercom(args as IntercomArgs, api);
    }
}
