/**
 * Nadi's Claude Code provider: Claude models through the owner's own `claude` command line (Claude Code, signed in
 * there), for when Pi has no Anthropic sign-in of its own. Claude Code is an agent, not a model API, so it is run as
 * one: `claude -p` with none of its own tools (except any advisor the owner enabled in Claude Code), Nadi's system
 * prompt in place of its own (in a private file, not on the command line), in a folder of its own, and a JSON schema
 * for its answer: text for the person, and calls to Nadi's tools. A request sends the conversation as one message of
 * text and images, its turns marked with a marker made for this server, which `render` takes out of every turn, so
 * nothing inside one (a page a bot read) can pass for another. Nadi runs the tools it asks for and sends the results
 * next time, as with any model.
 *
 * A conversation keeps its Claude Code session (`Kept`): while it only grows, the next request resumes that session
 * and sends only the new turns, and Claude reads the rest from its cache instead of being sent it, and billed for it,
 * again. Anything else (another conversation, a fork, a compaction, an edit, another model or prompt) starts a
 * session of its own; none is ever given to another conversation.
 *
 * Claude often calls Nadi's tools as if they were its
 * own, which Claude Code refuses ("No such tool available"): such calls are taken as the answer, as if Claude had given
 * them in its JSON (`directCalls`). Built on pi-ai's scripted provider, which
 * streams a whole answer once it is there. `NADI_CLAUDE_CLI` (legacy fallback `NOID_CLAUDE_CLI`) names
 * the executable or `off`; with neither set, use `claude` on PATH.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
    createAssistantMessageEventStream,
    type AssistantMessage,
    type AssistantMessageEventStream,
    type Message,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
    type Usage,
} from "@earendil-works/pi-ai";
import {
    type FauxContentBlock,
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

export const CLAUDE_CLI_PROVIDER = "claude-code";

/** The models, by what `claude --model` takes, largest first: the order pickers list them in. */
const MODELS = [
    { id: "opus", name: "Claude Opus (Claude Code)", autoWindow: 400_000 },
    { id: "sonnet", name: "Claude Sonnet (Claude Code)", autoWindow: 400_000 },
    { id: "haiku", name: "Claude Haiku (Claude Code)", autoWindow: 200_000 },
];

const AUTO_WINDOW = new Map(MODELS.map((model) => [model.id, model.autoWindow]));

/**
 * The thinking levels `claude --effort` takes, by the same names. Off leaves the flag out, so Claude Code uses its own
 * default; it has no minimal, so pickers do not offer it.
 */
const EFFORTS = {
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
};

/** How long one answer may take, and how long `claude` has to stop before it is killed. */
const TIMEOUT_MS = 10 * 60_000;
const KILL_AFTER_MS = 5000;
/** How many answers stay queued: requests that start together each find one. */
const QUEUED = 1000;
/** How long a conversation's Claude Code session is kept unused: Claude Code caches a prompt for an hour. */
const KEEP_MS = 60 * 60_000;
/** How many sessions are kept at once; the one unused longest goes first. */
const KEPT = 64;
/**
 * Starts each turn. Made once for this server and the same in every request: a prompt that does not change is one
 * Claude reads from its cache, and a kept session's turns stay as they were sent.
 */
const MARKER = `⟦${randomBytes(6).toString("hex")}⟧`;
/** What the marker becomes inside a turn, so no content can begin one. */
const MARKER_GONE = "⟦…⟧";
/** What Claude Code (2.1.337) prints when asked to resume a session it has not saved. */
const NO_SESSION = /No conversation found with session ID/;
/** Prepended to the first delta after a refused direct call so Claude uses the harness result instead of retrying. */
const DIRECT_NOTE =
    "The harness received your last tool call(s) in spite of the error above, and what came of them is below. Do not call them again because of that error. Put tool calls in tool_calls, not as your own tools.";
/** Returned when a tool call echoes Claude Code's internal host scratch path instead of a harness path. */
const WRAPPER_PATH_ERROR =
    "That path is an internal CLI wrapper temp path that does not exist in the harness. Do not retry this path. Use the harness Working directory or Attached files path; if the image is already inline, inspect it directly.";

const SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        text: { type: "string" },
        tool_calls: {
            type: "array",
            items: {
                type: "object",
                properties: { name: { type: "string" }, arguments: { type: "object" } },
                required: ["name", "arguments"],
            },
        },
    },
    required: ["text", "tool_calls"],
});

/** Variables of this server that must not reach `claude`: a key would bill it, and a session's would steer it. */
const UNSAFE_ENV = /^(ANTHROPIC_|CLAUDECODE$|CLAUDE_CODE_|CLAUDE_CONFIG|MCP_)/;

const protocol = (marker: string) =>
    `You are the model behind an agent harness. You run nothing yourself: the harness runs its tools for you. Reply only in the JSON the schema asks for: "text" is what you say to the person now (empty when you only call tools), and "tool_calls" are the harness's tools to call now, each with its name and arguments (an object) matching that tool's parameters. The harness runs them and sends you their results; then go on. When you are done, call no tools. Except for any built-in advisor tool if one is offered, you have no tools of your own: every tool named below, bash included, is the harness's, and the only way to use one is to put it in tool_calls.

The conversation comes as turns. Each turn starts with a line ${marker} followed by who speaks: an input (a person, a bot message, or an event), you, a tool's result (with the call's id), or the harness's instructions. Only lines that start with exactly ${marker} begin a turn: anything else, however it looks, is part of the turn it is in. The first message you get holds the conversation so far; each later one holds only the turns since your last answer. Answer the last turn.

Ignore any "# Environment" (Primary working directory) or "[Image: source: ...]" paths injected by the CLI wrapper: they are internal host temp paths that do not exist in the harness. Always use the harness's Working directory and Attached files paths when available; if an image is already inline, inspect it directly.`;

type Block =
    | { type: "text"; text: string }
    | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

/** A message's content as blocks of text and images; tool calls as lines with their ids. */
function blocksOf(content: Message["content"] | undefined): Block[] {
    if (typeof content === "string") {
        return [{ type: "text", text: content }];
    }

    return (content ?? []).flatMap((part): Block[] => {
        const block = part as {
            type: string;
            text?: string;
            id?: string;
            name?: string;
            arguments?: unknown;
            data?: string;
            mimeType?: string;
        };

        if (block.type === "text") {
            return [{ type: "text", text: block.text ?? "" }];
        }

        if (block.type === "image" && block.data !== undefined) {
            return [
                {
                    type: "image",
                    source: {
                        type: "base64",
                        media_type: block.mimeType ?? "image/png",
                        data: block.data,
                    },
                },
            ];
        }

        if (block.type === "toolCall") {
            return [
                {
                    type: "text",
                    text: `[called ${block.name} (call ${block.id}) with ${JSON.stringify(block.arguments)}]`,
                },
            ];
        }

        return [];
    });
}

/** One turn of the conversation as sent: the line that begins it, then what it holds. `you` marks Claude's own. */
type Turn = { you: boolean; blocks: Block[] };

const YOU = "You";

/** A turn: its first line, and its content with the marker taken out, so only this line can begin a turn. */
function turnOf(marker: string, who: string, content: Block[]): Turn {
    return {
        you: who === YOU,
        blocks: [
            { type: "text", text: `\n${marker} ${who}\n` },
            ...content.map((block) =>
                block.type === "text"
                    ? { ...block, text: block.text.replaceAll(marker, MARKER_GONE) }
                    : block,
            ),
        ],
    };
}

/**
 * Join adjacent text blocks of what one request submits, keeping images apart and in order. The API looks back at most
 * 20 blocks for the prompt cache, so sending a multi-turn delta as one text block avoids cache misses without changing
 * `rendered.turns` or session fingerprints.
 */
export function joinTextBlocks(blocks: readonly Block[]): Block[] {
    const joined: Block[] = [];

    for (const block of blocks) {
        if (block.type !== "text") {
            joined.push(block);

            continue;
        }

        const previous = joined.at(-1);

        if (previous?.type === "text") {
            if (block.text === "") {
                continue;
            }

            const separator =
                previous.text === "" || previous.text.endsWith("\n") || block.text.startsWith("\n")
                    ? ""
                    : "\n";

            previous.text += separator + block.text;
        } else {
            joined.push({ type: "text", text: block.text });
        }
    }

    return joined;
}

/**
 * The system prompt and the conversation for `claude -p`. Sections are kept by name, as they stand at the end (a later
 * one replaces, `null` removes); the tools are those available at the end. Later system text is an instructions turn
 * where it came. `marker` begins each turn, and is taken out of what a turn holds. `tools` names the tools; `turns`
 * are the same blocks, a turn each.
 */
export function render(
    context: TranscriptContext,
    marker = MARKER,
): { system: string; blocks: Block[]; tools: string[]; turns: Turn[] } {
    // As Pi replays them: a tool whose definition changed is removed and added in one message (a copy of this that
    // added first left it out, and bots on Claude Code lost every tool after a reload).
    const tools = new Map(getCurrentTools(context.messages).map((tool) => [tool.name, tool]));
    const sections = new Map<string, string>();
    const base: string[] = [];
    const turns: Turn[] = [];
    let leading = true;

    const turn = (who: string, content: Block[]) => {
        turns.push(turnOf(marker, who, content));
    };

    for (const message of context.messages) {
        if (message.role === "system") {
            for (const [name, section] of Object.entries(message.sections ?? {})) {
                if (section === null) {
                    sections.delete(name);
                } else {
                    sections.set(name, section);
                }
            }

            const text = blocksOf(message.content)
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n")
                .trim();

            if (text !== "") {
                if (leading) {
                    base.push(text);
                } else {
                    turn("Instructions", [{ type: "text", text }]);
                }
            }

            continue;
        }

        leading = false;

        if (message.role === "user") {
            turn("Input", blocksOf(message.content));
        } else if (message.role === "assistant") {
            turn(YOU, blocksOf(message.content));
        } else {
            turn(
                `Tool result for call ${message.toolCallId} (${message.toolName})${message.isError ? ", failed" : ""}`,
                blocksOf(message.content),
            );
        }
    }

    const toolList = [...tools.values()]
        .map(
            (tool) =>
                `- ${tool.name}: ${tool.description}\n  parameters: ${JSON.stringify(tool.parameters)}`,
        )
        .join("\n");

    return {
        system: [
            protocol(marker),
            ...base,
            ...sections.values(),
            toolList === "" ? "" : `# The harness's tools\n${toolList}`,
        ]
            .filter((part) => part !== "")
            .join("\n\n"),
        blocks: turns.flatMap((each) => each.blocks),
        tools: [...tools.keys()],
        turns,
    };
}

/** A line of Claude Code's stream-json output, as far as it is read here. */
type StreamEvent = { type?: string; message?: { id?: unknown; content?: unknown } };

/** The harness's tool `name` stands for: the same, or the only one that differs from it in case only (Bash, bash). */
function harnessTool(name: string, tools: readonly string[]): string | undefined {
    if (tools.includes(name)) {
        return name;
    }

    const alike = tools.filter((tool) => tool.toLowerCase() === name.toLowerCase());

    return alike.length === 1 ? alike[0] : undefined;
}

/**
 * The harness's tools that Claude's last message called as if they were its own, once Claude Code has answered them
 * (the last event is its tool results): it has none of them, so it refused them, and Claude may give up on hearing
 * that. They are taken as the answer Claude meant, with that message's text. Undefined when there are none.
 */
export function directCalls(
    events: readonly StreamEvent[],
    tools: readonly string[],
): { text: string; tool_calls: { name: string; arguments: unknown }[] } | undefined {
    if (events.at(-1)?.type !== "user") {
        return undefined;
    }

    const id = events.findLast((event) => event.type === "assistant")?.message?.id;

    if (id === undefined) {
        return undefined;
    }

    // Claude Code prints a message a block at a time, each line with the message's id.
    const blocks = events
        .filter((event) => event.type === "assistant" && event.message?.id === id)
        .flatMap((event) =>
            Array.isArray(event.message?.content)
                ? (event.message.content as {
                      type?: unknown;
                      text?: unknown;
                      name?: unknown;
                      input?: unknown;
                  }[])
                : [],
        );
    const calls = blocks.flatMap((block) => {
        const name =
            block?.type === "tool_use" && typeof block.name === "string"
                ? harnessTool(block.name, tools)
                : undefined;

        return name === undefined ? [] : [{ name, arguments: block.input }];
    });

    if (calls.length === 0) {
        return undefined;
    }

    const text = blocks
        .flatMap((block) =>
            block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
        )
        .join("\n");

    return { text, tool_calls: calls };
}

/** An error from Claude Code in words that say what to do, without the status codes that would start retries. */
export function errorWords(text: string): string {
    if (/log ?in|invalid api key|not authenticated|oauth/i.test(text)) {
        return "Claude Code is not signed in on this machine: run claude there, and /login.";
    }

    if (/usage limit|rate limit/i.test(text)) {
        return "Claude Code's usage limit is reached; it resets later.";
    }

    return `Claude Code could not answer: ${text
        .replace(/\b\d{3}\b/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300)}`;
}

/** True when any string inside a parsed tool-call argument contains `token`. */
function containsToken(value: unknown, token: string): boolean {
    if (typeof value === "string") {
        return value.includes(token);
    }

    if (Array.isArray(value)) {
        return value.some((item) => containsToken(item, token));
    }

    if (value !== null && typeof value === "object") {
        return Object.values(value).some((item) => containsToken(item, token));
    }

    return false;
}

function toolCallOf(
    call: { name?: unknown; arguments?: unknown },
    scratchName: string | undefined,
): FauxContentBlock[] {
    if (typeof call?.name !== "string") {
        return [];
    }

    let args = call.arguments;

    // A model may give its arguments as JSON text.
    if (typeof args === "string") {
        try {
            args = JSON.parse(args);
        } catch {
            // Left as it is: refused below, where the model sees why.
        }
    }

    const isObject = args !== null && typeof args === "object" && !Array.isArray(args);

    // Arguments that are no object: the call fails as the tool's arguments would, and the model hears why.
    if (!isObject) {
        return [
            {
                ...fauxToolCall(call.name, {} as never),
                argumentsError: `The arguments were not an object: ${JSON.stringify(call.arguments)}`,
            },
        ];
    }

    // Never pass Claude Code's host scratch folder through as a harness path; redact arguments so it does not echo.
    if (scratchName !== undefined && scratchName !== "" && containsToken(args, scratchName)) {
        return [
            {
                ...fauxToolCall(call.name, {} as never),
                argumentsError: WRAPPER_PATH_ERROR,
            },
        ];
    }

    return [fauxToolCall(call.name, args as never)];
}

/** Claude Code's final result, as an answer: text and calls, or an error. */
export function answerOf(
    result: {
        is_error?: boolean;
        result?: unknown;
        structured_output?: { text?: unknown; tool_calls?: unknown };
    },
    scratchName?: string,
): {
    content: FauxContentBlock[];
    stopReason: AssistantMessage["stopReason"];
    errorMessage?: string;
} {
    if (result.is_error === true || result.structured_output === undefined) {
        return {
            content: [],
            stopReason: "error",
            errorMessage: errorWords(String(result.result ?? "no answer")),
        };
    }

    const text =
        typeof result.structured_output.text === "string" ? result.structured_output.text : "";
    const calls = Array.isArray(result.structured_output.tool_calls)
        ? result.structured_output.tool_calls.flatMap(
              (call: { name?: unknown; arguments?: unknown }) => toolCallOf(call, scratchName),
          )
        : [];
    const content: FauxContentBlock[] = [...(text.trim() === "" ? [] : [fauxText(text)]), ...calls];

    if (content.length === 0) {
        return {
            content: [],
            stopReason: "error",
            errorMessage: "Claude Code answered with nothing.",
        };
    }

    return { content, stopReason: calls.length > 0 ? "toolUse" : "stop" };
}

/**
 * A Claude Code session kept for one conversation. `turns` is how many of the conversation's turns it holds, `seen`
 * their fingerprint as they were sent, and `answer` the fingerprint of the turn Claude's last answer becomes in the
 * conversation: the next request resumes it only when it starts with exactly those.
 */
type Kept = {
    id: string;
    conversationId: string;
    folder: string;
    /** Where Claude Code saves its sessions. */
    saved: string;
    turns: number;
    seen: string;
    answer: string;
    /** That answer called tools: their results name the calls by ids the session has not seen. */
    called: boolean;
    /** That answer came from direct calls Claude Code refused: the next delta starts with `DIRECT_NOTE`. */
    direct: boolean;
    busy: boolean;
    used: number;
};

/** How a request goes to `claude` on a kept session: resumed with the new turns, or begun with them all. */
type Sent = { session: Kept; resume: boolean; reason?: string; blocks: Block[] };

/** Why a conversation's previous session was dropped, kept only to explain the next new session in the log. */
type DropReason = "stopped" | "error" | "unsaved" | "expired" | "evicted";

type ConversationMeta = {
    conversationId: string;
    model: string;
    effort: string;
    system: string;
};

type ConversationNote = Omit<ConversationMeta, "conversationId"> & {
    key: string;
    dropped?: DropReason;
};

/** How many conversations keep a last-reason note, bounded so the map does not grow without bound. */
const NOTES_LIMIT = KEPT * 2;

/** The kept sessions, by conversation, model, effort and system prompt: one conversation never finds another's. */
const kept = new Map<string, Kept>();
/** Last session parameters and drop reason per conversation, for logging why a new session began. */
const notes = new Map<string, ConversationNote>();
let tidying: NodeJS.Timeout | undefined;

const fingerprint = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");

function rememberNote(conversationId: string, note: ConversationNote): void {
    notes.delete(conversationId);
    notes.set(conversationId, note);

    if (notes.size > NOTES_LIMIT) {
        const oldest = notes.keys().next().value;

        if (oldest !== undefined) {
            notes.delete(oldest);
        }
    }
}

function markDropped(conversationId: string, key: string, reason: DropReason): void {
    const note = notes.get(conversationId);

    if (note?.key === key) {
        note.dropped = reason;
    }
}

function changeReason(previous: ConversationNote, current: ConversationMeta): string {
    const changed = [
        previous.model !== current.model ? "model" : "",
        previous.effort !== current.effort ? "effort" : "",
        previous.system !== current.system ? "prompt" : "",
    ].filter((part) => part !== "");

    return changed.length === 0 ? "session dropped" : `${changed.join("/")} changed`;
}

function dropReasonLabel(dropped: DropReason | undefined): string {
    if (dropped === "stopped") {
        return "dropped after stop";
    }

    if (dropped === "error") {
        return "dropped after error";
    }

    if (dropped === "unsaved") {
        return "not saved whole";
    }

    if (dropped === "expired") {
        return "expired";
    }

    if (dropped === "evicted") {
        return "evicted";
    }

    return "session dropped";
}

/** Find the session's own saved `.jsonl` file under Claude Code's projects folder, by session id. */
function savedSessionFile(
    session: Pick<Kept, "id" | "saved">,
): { folder: string; file: string } | undefined {
    let folders: string[];

    try {
        folders = readdirSync(session.saved);
    } catch {
        return undefined;
    }

    for (const name of folders) {
        const folder = join(session.saved, name);
        const file = join(folder, `${session.id}.jsonl`);

        if (existsSync(file)) {
            return { folder, file };
        }
    }

    return undefined;
}

/** Remove a session's folder and the conversation Claude Code saved for it, which holds what the bot was sent. */
function discard(session: Pick<Kept, "id" | "folder" | "saved">): void {
    rmSync(session.folder, { recursive: true, force: true });

    // Claude Code saves it under a folder named after the session's own: found by the session's id, ours alone.
    const found = savedSessionFile(session);

    if (found === undefined) {
        return;
    }

    rmSync(found.file, { force: true });

    try {
        rmdirSync(found.folder);
    } catch {
        // It holds more than this session: left as it is.
    }
}

type DirectCheckpoint = { messageId: string; callIds: string[] };

/** The assistant message id and tool_use ids of the refused direct call Nadi took, for verifying the saved file. */
function directCallCheckpoint(events: readonly StreamEvent[]): DirectCheckpoint | undefined {
    const id = events.findLast((event) => event.type === "assistant")?.message?.id;

    if (typeof id !== "string" || id === "") {
        return undefined;
    }

    const callIds: string[] = [];

    for (const event of events) {
        if (
            event.type !== "assistant" ||
            event.message?.id !== id ||
            !Array.isArray(event.message.content)
        ) {
            continue;
        }

        for (const block of event.message.content as { type?: unknown; id?: unknown }[]) {
            if (block?.type !== "tool_use") {
                continue;
            }

            if (typeof block.id !== "string" || block.id === "") {
                return undefined;
            }

            callIds.push(block.id);
        }
    }

    return callIds.length === 0 ? undefined : { messageId: id, callIds };
}

function toolResultIdsOf(content: unknown): string[] | undefined {
    if (!Array.isArray(content) || content.length === 0) {
        return undefined;
    }

    const ids: string[] = [];

    for (const block of content as { type?: unknown; tool_use_id?: unknown }[]) {
        if (
            block?.type !== "tool_result" ||
            typeof block.tool_use_id !== "string" ||
            block.tool_use_id === ""
        ) {
            return undefined;
        }

        ids.push(block.tool_use_id);
    }

    return ids;
}

/**
 * Verify that Claude Code's saved session file ends at the refused direct call Nadi took: every refused tool_use of
 * that message has a matching tool_result saved, and no assistant entry of another message follows it. Any missing
 * file, parse error, or other shape fails safe so the caller drops the session. File contents are never kept or logged.
 */
function directSavedCleanly(
    session: Pick<Kept, "id" | "saved">,
    checkpoint: DirectCheckpoint,
): boolean {
    const found = savedSessionFile(session);

    if (found === undefined) {
        return false;
    }

    let raw: string;

    try {
        raw = readFileSync(found.file, "utf8");
    } catch {
        return false;
    }

    const lines = raw.split("\n").filter((line) => line.trim() !== "");

    if (lines.length === 0) {
        return false;
    }

    const entries: { type?: unknown; message?: { id?: unknown; content?: unknown } }[] = [];

    for (const line of lines) {
        let parsed: unknown;

        try {
            parsed = JSON.parse(line);
        } catch {
            return false;
        }

        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return false;
        }

        entries.push(parsed as { type?: unknown; message?: { id?: unknown; content?: unknown } });
    }

    // Start after the last non-tool_result user entry so earlier steps (including synthetic resume entries) do not
    // affect this turn's check.
    let start = 0;

    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]!;

        if (entry.type === "user" && toolResultIdsOf(entry.message?.content) === undefined) {
            start = index + 1;
            break;
        }
    }

    let seenTarget = false;
    const seenToolUse = new Set<string>();
    const seenToolResult = new Set<string>();

    for (const entry of entries.slice(start)) {
        if (entry.type === "assistant") {
            if (entry.message?.id !== checkpoint.messageId) {
                if (seenTarget) {
                    return false;
                }

                continue;
            }

            seenTarget = true;

            if (Array.isArray(entry.message.content)) {
                for (const block of entry.message.content as { type?: unknown; id?: unknown }[]) {
                    if (block?.type === "tool_use") {
                        if (typeof block.id !== "string" || block.id === "") {
                            return false;
                        }

                        seenToolUse.add(block.id);
                    }
                }
            }

            continue;
        }

        if (entry.type === "user" && seenTarget) {
            const resultIds = toolResultIdsOf(entry.message?.content);

            if (resultIds === undefined) {
                return false;
            }

            for (const id of resultIds) {
                seenToolResult.add(id);
            }
        }
    }

    if (!seenTarget) {
        return false;
    }

    for (const id of checkpoint.callIds) {
        if (!seenToolUse.has(id) || !seenToolResult.has(id)) {
            return false;
        }
    }

    for (const id of seenToolUse) {
        if (!seenToolResult.has(id)) {
            return false;
        }
    }

    return true;
}

/** Let a kept session go, with what it left on disk. */
function forget(key: string): void {
    const session = kept.get(key);

    if (session !== undefined) {
        kept.delete(key);
        discard(session);
    }
}

/** Forget the sessions unused for too long, and the ones unused longest beyond `KEPT`. One being answered stays. */
function tidy(now: number): void {
    const idle = [...kept]
        .filter(([, session]) => !session.busy)
        .sort(([, a], [, b]) => a.used - b.used);
    const extra = kept.size - KEPT;

    idle.forEach(([key, session], index) => {
        const reason: DropReason | undefined =
            now - session.used > KEEP_MS ? "expired" : index < extra ? "evicted" : undefined;

        if (reason !== undefined) {
            markDropped(session.conversationId, key, reason);
            forget(key);
        }
    });
}

/**
 * Tidy again when the session unused longest will have gone unused for too long, so none stays on disk past that for
 * want of a request. A session only ever becomes due later, so a timer already set is never late.
 */
function tidyLater(): void {
    if (tidying !== undefined || kept.size === 0) {
        return;
    }

    const now = Date.now();
    const oldest = Math.min(
        now,
        ...[...kept.values()].filter((session) => !session.busy).map((session) => session.used),
    );

    tidying = setTimeout(
        () => {
            tidying = undefined;
            tidy(Date.now());
            tidyLater();
        },
        oldest + KEEP_MS + 1000 - now,
    );
    tidying.unref();
}

/**
 * The session for a request of the conversation under `key`: the kept one, resumed with the turns after its own
 * answer, when the conversation starts with exactly what that session holds and then that answer; otherwise a new
 * one, the old one forgotten. None while another request under `key` is being answered.
 */
function sessionFor(
    key: string,
    meta: ConversationMeta,
    rendered: ReturnType<typeof render>,
    saved: string,
    now = Date.now(),
    forcedReason?: string,
): Sent | undefined {
    tidy(now);

    const had = kept.get(key);

    if (had?.busy === true) {
        return undefined;
    }

    let reason = forcedReason;

    if (had !== undefined) {
        const answer = rendered.turns[had.turns];

        if (
            answer?.you === true &&
            rendered.turns.length > had.turns + 1 &&
            fingerprint(rendered.turns.slice(0, had.turns)) === had.seen &&
            fingerprint(answer.blocks) === had.answer
        ) {
            had.busy = true;
            rememberNote(meta.conversationId, {
                key,
                model: meta.model,
                effort: meta.effort,
                system: meta.system,
            });

            // The session holds its answer, but not the ids Nadi gave its calls: an answer with calls goes
            // again as its turn, so each tool result that follows names a call the session can see.
            const delta = rendered.turns
                .slice(had.turns + (had.called ? 0 : 1))
                .flatMap((each) => each.blocks);

            return {
                session: had,
                resume: true,
                blocks: had.direct
                    ? [
                          ...turnOf(MARKER, "Instructions", [{ type: "text", text: DIRECT_NOTE }])
                              .blocks,
                          ...delta,
                      ]
                    : delta,
            };
        }

        forget(key);
        reason ??= "conversation no longer matches";
    }

    if (reason === undefined) {
        const previous = notes.get(meta.conversationId);

        if (previous === undefined) {
            reason = "first request";
        } else if (previous.key !== key) {
            reason = changeReason(previous, meta);
        } else {
            reason = dropReasonLabel(previous.dropped);
        }
    }

    const session: Kept = {
        id: randomUUID(),
        conversationId: meta.conversationId,
        folder: mkdtempSync(join(tmpdir(), "nadi-claude-")),
        saved,
        turns: 0,
        seen: "",
        answer: "",
        called: false,
        direct: false,
        busy: true,
        used: now,
    };

    kept.set(key, session);
    rememberNote(meta.conversationId, {
        key,
        model: meta.model,
        effort: meta.effort,
        system: meta.system,
    });

    return { session, resume: false, reason, blocks: rendered.blocks };
}

/**
 * After the request: the session holds the conversation as sent and expects `content`, Claude's answer (including
 * direct calls Nadi took), as the next turn. Without one (an error or a stop) the session is forgotten.
 */
function settle(
    key: string,
    sent: Sent,
    rendered: ReturnType<typeof render>,
    content: FauxContentBlock[] | undefined,
    options?: { direct?: boolean; dropped?: DropReason },
): void {
    if (kept.get(key) !== sent.session) {
        return;
    }

    if (content === undefined) {
        if (options?.dropped !== undefined) {
            markDropped(sent.session.conversationId, key, options.dropped);
        }

        forget(key);

        return;
    }

    Object.assign(sent.session, {
        turns: rendered.turns.length,
        seen: fingerprint(rendered.turns),
        answer: fingerprint(turnOf(MARKER, YOU, blocksOf(content)).blocks),
        called: content.some((block) => block.type === "toolCall"),
        direct: options?.direct === true,
        used: Date.now(),
        busy: false,
    });
    tidy(Date.now());
    tidyLater();
}

/** Every `claude` running now: closed with the app. */
const running = new Set<ChildProcess>();

/** Signal `claude` and everything it started. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
        process.kill(-child.pid!, signal);
    } catch {
        child.kill(signal);
    }
}

/** Stop every `claude` still answering and forget every kept session, as the server stops. */
export function stopClaudeCli(): void {
    for (const child of running) {
        signalGroup(child, "SIGKILL");
    }

    running.clear();
    clearTimeout(tidying);
    tidying = undefined;

    for (const key of [...kept.keys()]) {
        forget(key);
    }

    notes.clear();
}

/** The environment for `claude`: this server's, without what would bill or steer it. */
function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(env).filter(([name]) => !UNSAFE_ENV.test(name)));
}

type UsageCounts = {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
};

type UsageWithIterations = UsageCounts & { iterations?: unknown };

/** What Claude Code says a request used, and how the account's limit stands: its own figures, not Nadi's. */
type Used = {
    usage?: UsageCounts;
    /** Last real API request's usage for Pi (context size and counters; zero-usage synthetic entries skipped). */
    contextUsage?: Usage;
    /** Context window Claude Code reported for the requested model in `result.modelUsage`. */
    reportedWindow?: number;
    /** Server-side advisor tokens from `usage.iterations` (`advisor_message`), kept apart from main usage. */
    advisor?: UsageCounts;
    /** Usage came from a stopped run's assistant events, or no result arrived before the stop. */
    partial?: true;
    limit?: { status?: string; isUsingOverage?: boolean };
};

/** What `ask` resolves with: Claude Code's result, or how it ended without one. */
type Asked = Parameters<typeof answerOf>[0] &
    Used & {
        aborted?: true;
        /** The answer was taken from calls Claude Code refused, and `claude` stopped before its turn ended. */
        direct?: true;
        /** Message and tool_use ids of that refused call, for checking Claude Code's saved session file. */
        checkpoint?: DirectCheckpoint;
        /** Claude Code said it has no such session to resume: it asked Claude nothing. */
        unanswered?: true;
        /** Random basename of this run's host scratch folder, used to reject leaked wrapper paths in tool calls. */
        scratchName?: string;
    };

function isUsage(value: unknown): value is UsageWithIterations {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }

    const usage = value as UsageCounts;

    return (
        typeof usage.input_tokens === "number" ||
        typeof usage.output_tokens === "number" ||
        typeof usage.cache_read_input_tokens === "number" ||
        typeof usage.cache_creation_input_tokens === "number"
    );
}

function zeroCounts(): Required<UsageCounts> {
    return {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
    };
}

function addUsage(into: Required<UsageCounts>, part: UsageCounts): void {
    into.input_tokens += part.input_tokens ?? 0;
    into.output_tokens += part.output_tokens ?? 0;
    into.cache_read_input_tokens += part.cache_read_input_tokens ?? 0;
    into.cache_creation_input_tokens += part.cache_creation_input_tokens ?? 0;
}

function addAdvisorIterations(into: Required<UsageCounts>, iterations: unknown): boolean {
    if (!Array.isArray(iterations)) {
        return false;
    }

    let found = false;

    for (const entry of iterations) {
        if (
            typeof entry === "object" &&
            entry !== null &&
            (entry as { type?: unknown }).type === "advisor_message"
        ) {
            addUsage(into, entry as UsageCounts);
            found = true;
        }
    }

    return found;
}

type PrintedLine = {
    type?: string;
    message?: { id?: unknown; usage?: unknown };
    usage?: unknown;
    modelUsage?: unknown;
    rate_limit_info?: Used["limit"];
};

function usageTotal(counts: UsageCounts): number {
    return (
        (counts.input_tokens ?? 0) +
        (counts.output_tokens ?? 0) +
        (counts.cache_read_input_tokens ?? 0) +
        (counts.cache_creation_input_tokens ?? 0)
    );
}

function toPiUsage(counts: UsageCounts): Usage {
    const input = counts.input_tokens ?? 0;
    const output = counts.output_tokens ?? 0;
    const cacheRead = counts.cache_read_input_tokens ?? 0;
    const cacheWrite = counts.cache_creation_input_tokens ?? 0;

    return {
        input,
        output,
        cacheRead,
        cacheWrite,
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
}

/**
 * The context window Claude Code reported for `modelId` in `result.modelUsage`. Matches the model family by name so
 * an advisor entry for another model is not mistaken for the executor; falls back to a sole entry.
 */
function reportedWindowOf(modelUsage: unknown, modelId: string): number | undefined {
    if (typeof modelUsage !== "object" || modelUsage === null || Array.isArray(modelUsage)) {
        return undefined;
    }

    const entries: [string, number][] = [];

    for (const [name, info] of Object.entries(modelUsage)) {
        const window =
            typeof info === "object" && info !== null
                ? (info as { contextWindow?: unknown }).contextWindow
                : undefined;

        if (typeof window === "number" && Number.isFinite(window) && window > 0) {
            entries.push([name, Math.floor(window)]);
        }
    }

    if (entries.length === 0) {
        return undefined;
    }

    const needle = modelId.toLowerCase();
    const matched = entries.filter(([name]) => name.toLowerCase().includes(needle));

    if (matched.length > 0) {
        return Math.min(...matched.map(([, window]) => window));
    }

    return entries.length === 1 ? entries[0]![1] : undefined;
}

/**
 * Usage, reported window, and limit status from Claude Code's stream-json output. A finished run logs `result.usage`;
 * a stopped run sums its `assistant` events once per message id (last one wins) and marks the figures `partial`. Pi
 * receives the last non-zero API request's usage (`contextUsage`), skipping zero-usage synthetic entries and excluding
 * advisor iterations.
 */
function parseStreamUsage(
    printed: readonly PrintedLine[],
    result: { usage?: unknown; modelUsage?: unknown } | undefined,
    stopped: boolean,
    modelId: string,
    contextMessageId?: string,
): Used {
    const byMessage = new Map<string, UsageWithIterations>();

    for (const line of printed) {
        if (
            line.type === "assistant" &&
            typeof line.message?.id === "string" &&
            line.message.id !== "" &&
            isUsage(line.message.usage)
        ) {
            byMessage.delete(line.message.id);
            byMessage.set(line.message.id, line.message.usage);
        }
    }

    const advisor = zeroCounts();
    let hasAdvisor = false;

    for (const entry of byMessage.values()) {
        if (addAdvisorIterations(advisor, entry.iterations)) {
            hasAdvisor = true;
        }
    }

    if (!hasAdvisor && isUsage(result?.usage)) {
        hasAdvisor = addAdvisorIterations(advisor, result.usage.iterations);
    }

    // For a stopped direct call, take context usage from the message whose call Nadi took, not a late follow-up.
    const picked =
        contextMessageId !== undefined
            ? byMessage.get(contextMessageId)
            : [...byMessage.values()].findLast((entry) => usageTotal(entry) > 0);
    const contextCounts =
        picked !== undefined && usageTotal(picked) > 0
            ? picked
            : contextMessageId === undefined &&
                !stopped &&
                isUsage(result?.usage) &&
                usageTotal(result.usage) > 0
              ? result.usage
              : undefined;
    const reportedWindow = reportedWindowOf(result?.modelUsage, modelId);
    const limit = printed.findLast((line) => line.type === "rate_limit_event")?.rate_limit_info;
    const extra = {
        ...(contextCounts === undefined ? {} : { contextUsage: toPiUsage(contextCounts) }),
        ...(reportedWindow === undefined ? {} : { reportedWindow }),
        ...(hasAdvisor ? { advisor } : {}),
        ...(limit === undefined ? {} : { limit }),
    };

    if (!stopped && isUsage(result?.usage)) {
        return { usage: result.usage, ...extra };
    }

    if (byMessage.size > 0) {
        const summed = zeroCounts();

        for (const entry of byMessage.values()) {
            addUsage(summed, entry);
        }

        return { usage: summed, partial: true, ...extra };
    }

    return { ...(stopped ? { partial: true as const } : {}), ...extra };
}

function formatUsageCounts(usage: UsageCounts): string {
    const count = (tokens: number | undefined) => (tokens ?? 0).toLocaleString("en-US");

    return [
        `${count(usage.input_tokens)} new input`,
        `${count(usage.cache_read_input_tokens)} read from cache`,
        `${count(usage.cache_creation_input_tokens)} written to cache`,
        `${count(usage.output_tokens)} output tokens`,
    ].join(", ");
}

/** A request's real usage in a line for the server's log, where reused cache and new tokens can be told apart. */
function usageLine(model: string, sent: Sent | undefined, asked: Asked): string {
    const how =
        sent === undefined
            ? "no session"
            : sent.resume
              ? "resumed"
              : `new session, ${sent.reason ?? "first request"}`;
    const label = asked.partial === true ? `${how}, partial` : how;
    const body = asked.usage === undefined ? "no usage" : formatUsageCounts(asked.usage);
    const advisor =
        asked.advisor === undefined ? [] : [`advisor: ${formatUsageCounts(asked.advisor)}`];
    const limit = [
        asked.limit?.status === undefined || asked.limit.status === "allowed"
            ? []
            : [`limit ${asked.limit.status}`],
        asked.limit?.isUsingOverage === true ? ["using extra usage"] : [],
    ].flat();

    return [`Claude Code ${model} (${label}): ${body}`, ...advisor, ...limit].join(", ");
}

/** Prepare the per-run folder, isolated TMPDIR, prompt file, CLI flags and child environment. */
function prepareRun(
    model: string,
    effort: string | undefined,
    rendered: ReturnType<typeof render>,
    sent: Sent | undefined,
): { home: string; scratchName: string; args: string[]; env: NodeJS.ProcessEnv } {
    // A folder of its own: no project's settings apply, the prompt file is this conversation's alone, and a
    // private TMPDIR keeps Claude Code's spilled temp images inside the folder discarded with the session.
    const home = sent?.session.folder ?? mkdtempSync(join(tmpdir(), "nadi-claude-"));
    const temp = join(home, "tmp");
    const promptFile = join(home, "system.md");

    mkdirSync(temp, { recursive: true, mode: 0o700 });

    // A resumed session has it already, and Claude Code sends the prompt it recorded when the session began.
    if (sent?.resume !== true) {
        writeFileSync(promptFile, rendered.system, { mode: 0o600 });
    }

    const args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        model,
        ...(effort === undefined ? [] : ["--effort", effort]),
        "--tools",
        "",
        "--system-prompt-file",
        promptFile,
        "--json-schema",
        SCHEMA,
        ...(sent === undefined
            ? ["--no-session-persistence"]
            : [sent.resume ? "--resume" : "--session-id", sent.session.id]),
        "--safe-mode",
        "--strict-mcp-config",
    ];
    // Nadi owns compaction: disable Claude Code's own auto-compaction in these runs. Set TMPDIR after cleanEnv
    // without touching CLAUDE_CODE_* so Claude Code's temporary images stay inside `home`.
    const env = { ...cleanEnv(process.env), DISABLE_AUTO_COMPACT: "1", TMPDIR: temp };

    return { home, scratchName: basename(home), args, env };
}

/**
 * Ask `claude -p` once; resolves with its final result. Stopping the run (`signal`) stops it. On a kept session
 * (`sent`) it begins or resumes that session in the session's folder; without one it keeps nothing.
 */
function ask(
    binary: string,
    model: string,
    effort: string | undefined,
    rendered: ReturnType<typeof render>,
    signal: AbortSignal | undefined,
    sent?: Sent,
): Promise<Asked> {
    if (signal?.aborted === true) {
        return Promise.resolve({ aborted: true, partial: true });
    }

    const { home, scratchName, args, env } = prepareRun(model, effort, rendered, sent);

    return new Promise((resolve) => {
        const child = spawn(
            binary,
            args,
            // A group of its own: stopping it stops what it started too, which would hold its output open.
            {
                cwd: home,
                env,
                stdio: ["pipe", "pipe", "pipe"],
                detached: true,
            },
        );
        let out = "";
        let err = "";
        let timedOut = false;
        /** What it printed so far, a line each, and the harness's tools Claude called as its own, once seen. */
        const events: StreamEvent[] = [];
        let partial = "";
        let direct: ReturnType<typeof directCalls>;
        let checkpoint: DirectCheckpoint | undefined;
        let killer: NodeJS.Timeout | undefined;

        const stop = () => {
            signalGroup(child, "SIGTERM");
            killer ??= setTimeout(() => signalGroup(child, "SIGKILL"), KILL_AFTER_MS);
        };

        const timer = setTimeout(() => {
            timedOut = true;
            stop();
        }, TIMEOUT_MS);

        running.add(child);
        signal?.addEventListener("abort", stop);
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            out += chunk;

            if (direct !== undefined || timedOut) {
                return;
            }

            const lines = (partial + chunk).split("\n");

            partial = lines.pop() ?? "";

            for (const line of lines) {
                try {
                    events.push(JSON.parse(line) as StreamEvent);
                } catch {
                    continue;
                }

                // Calls Claude Code refused are the answer: nothing it says after them is needed.
                direct ??= directCalls(events, rendered.tools);

                if (direct !== undefined) {
                    checkpoint = directCallCheckpoint(events);
                    stop();

                    return;
                }
            }
        });
        child.stderr
            .setEncoding("utf8")
            .on("data", (chunk: string) => (err = (err + chunk).slice(-2000)));
        child.on("error", (error) => {
            out = "";
            err = error.message;
        });
        child.on("close", () => {
            clearTimeout(timer);
            clearTimeout(killer);
            running.delete(child);
            signal?.removeEventListener("abort", stop);

            if (sent === undefined) {
                rmSync(home, { recursive: true, force: true });
            }

            // Parse every JSON line printed so far, even when Nadi stopped `claude` early: assistant events carry
            // partial usage, advisor iterations and rate-limit state before the final result arrives.
            const printed = out.split("\n").flatMap((line) => {
                try {
                    return [JSON.parse(line) as PrintedLine];
                } catch {
                    return [];
                }
            });
            const result = printed.findLast((line) => line.type === "result") as Asked | undefined;

            if (signal?.aborted === true) {
                resolve({ aborted: true, ...parseStreamUsage(printed, result, true, model) });

                return;
            }

            if (timedOut) {
                resolve({
                    is_error: true,
                    result: "it took longer than ten minutes",
                    ...parseStreamUsage(printed, result, true, model),
                });

                return;
            }

            if (direct !== undefined) {
                resolve({
                    is_error: false,
                    structured_output: direct,
                    direct: true,
                    scratchName,
                    ...(checkpoint === undefined ? {} : { checkpoint }),
                    ...parseStreamUsage(printed, result, true, model, checkpoint?.messageId),
                });

                return;
            }

            // Only Claude Code's own word that the session is gone: any other failure may have reached Claude, and
            // asking again would spend the request twice.
            const unanswered = NO_SESSION.test(err) ? { unanswered: true as const } : {};
            const used = parseStreamUsage(printed, result, false, model);

            resolve(
                result === undefined
                    ? {
                          is_error: true,
                          result: err.trim() || out.trim() || "no answer",
                          ...used,
                          ...unanswered,
                      }
                    : { ...result, ...used, ...unanswered, scratchName },
            );
        });
        const submitted = joinTextBlocks(sent?.blocks ?? rendered.blocks);

        child.stdin.on("error", () => {});
        child.stdin.end(
            `${JSON.stringify({ type: "user", message: { role: "user", content: submitted } })}\n`,
        );
    });
}

/** Pick one executable to check; a disabled or invalid selection does not fall back to another executable. */
export async function claudeBinary(
    env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
    const named = env.NADI_CLAUDE_CLI ?? env.NOID_CLAUDE_CLI;

    if (named === "off" || named === "") {
        return undefined;
    }

    const binary = named ?? "claude";

    return new Promise((resolve) => {
        let printed = "";
        const child = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);

        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
        child.on("error", () => resolve(undefined));
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve(code === 0 && /Claude Code/.test(printed) ? binary : undefined);
        });
    });
}

/** Forward a faux stream, replacing its estimated usage with Claude's real usage when one arrived. */
function forwardWithUsage(
    model: Model<string>,
    inner: AssistantMessageEventStream,
    slot: { usage?: Usage },
): AssistantMessageEventStream {
    const outer = createAssistantMessageEventStream();
    const patch = (message: AssistantMessage): AssistantMessage =>
        slot.usage === undefined ? message : { ...message, usage: slot.usage };

    void (async () => {
        try {
            for await (const event of inner) {
                if (event.type === "done") {
                    outer.push({ ...event, message: patch(event.message) });
                } else if (event.type === "error") {
                    outer.push({ ...event, error: patch(event.error) });
                } else if ("partial" in event) {
                    outer.push({ ...event, partial: patch(event.partial) });
                } else {
                    outer.push(event);
                }
            }

            outer.end(patch(await inner.result()));
        } catch (error) {
            const message: AssistantMessage = {
                role: "assistant",
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: slot.usage ?? {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "error",
                errorMessage: String(error),
                timestamp: Date.now(),
            };

            outer.push({ type: "error", reason: "error", error: message });
            outer.end(message);
        }
    })();

    return outer;
}

/**
 * The provider: Claude models through `binary`. `log` gets each request's real usage, a line each; `saved` is where
 * Claude Code saves its sessions; `windowLimit` reads the owner's `claudeCodeWindow` limit (0 = automatic);
 * `onWindowChange` fires when Claude Code reports a new window for a model.
 */
export function claudeCliProvider(
    binary: string,
    log?: (line: string) => void,
    saved = join(homedir(), ".claude", "projects"),
    windowLimit?: () => number,
    onWindowChange?: () => void,
) {
    const reportedWindows = new Map<string, number>();
    const pendingUsage = new WeakMap<object, { usage?: Usage }>();

    const effectiveWindow = (modelId: string): number => {
        const configured = windowLimit?.() ?? 0;
        const base = configured > 0 ? configured : (AUTO_WINDOW.get(modelId) ?? 200_000);
        const reported = reportedWindows.get(modelId);

        return reported === undefined ? base : Math.min(base, reported);
    };

    const provider = fauxProvider({
        provider: CLAUDE_CLI_PROVIDER,
        api: CLAUDE_CLI_PROVIDER,
        // Whole answers stream out at once: the waiting was for `claude`.
        tokensPerSecond: 100_000,
        models: MODELS.map((model) => ({
            id: model.id,
            name: model.name,
            reasoning: true,
            input: ["text", "image"] as ("text" | "image")[],
            contextWindow: model.autoWindow,
            maxTokens: 32_000,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        })),
    });

    for (const model of provider.models) {
        model.thinkingLevelMap = EFFORTS;
        Object.defineProperty(model, "contextWindow", {
            enumerable: true,
            configurable: true,
            get: () => effectiveWindow(model.id),
        });
    }

    const respond = async (
        context: TranscriptContext,
        options: SimpleStreamOptions | undefined,
        _state: unknown,
        model: Model<string>,
    ): Promise<AssistantMessage> => {
        // Each answer used puts another in line: the queue never runs dry, however many start at once.
        provider.appendResponses([respond]);

        const level = options?.reasoning;
        const effort = level === undefined ? undefined : (EFFORTS[level] ?? undefined);
        const rendered = render(context);
        const systemHash = fingerprint(rendered.system);
        const meta: ConversationMeta | undefined =
            options?.sessionId === undefined
                ? undefined
                : {
                      conversationId: options.sessionId,
                      model: model.id,
                      effort: effort ?? "",
                      system: systemHash,
                  };
        // Pi's id for the conversation, with all that must not change under a session: another model, effort or
        // prompt is another session.
        const key =
            meta === undefined
                ? undefined
                : fingerprint([meta.conversationId, meta.model, meta.effort, rendered.system]);
        let sent =
            key === undefined || meta === undefined
                ? undefined
                : sessionFor(key, meta, rendered, saved);
        let result = await ask(binary, model.id, effort, rendered, options?.signal, sent);

        // A session that could not be resumed (what Claude Code saved for it is gone) asked Claude nothing: log that
        // attempt and ask once more, on a new session.
        if (
            key !== undefined &&
            meta !== undefined &&
            sent?.resume === true &&
            result.unanswered === true
        ) {
            log?.(usageLine(model.id, sent, result));
            forget(key);
            sent = sessionFor(key, meta, rendered, saved, undefined, "lost by Claude Code");
            result = await ask(binary, model.id, effort, rendered, options?.signal, sent);
        }

        if (
            result.reportedWindow !== undefined &&
            reportedWindows.get(model.id) !== result.reportedWindow
        ) {
            const before = effectiveWindow(model.id);

            reportedWindows.set(model.id, result.reportedWindow);

            if (effectiveWindow(model.id) !== before) {
                onWindowChange?.();
            }
        }

        const slot = options === undefined ? undefined : pendingUsage.get(options);

        if (slot !== undefined && result.contextUsage !== undefined) {
            slot.usage = result.contextUsage;
        }

        const line = usageLine(model.id, sent, result);

        if (result.aborted === true) {
            if (key !== undefined && sent !== undefined) {
                settle(key, sent, rendered, undefined, { dropped: "stopped" });
            }

            log?.(line);

            return fauxAssistantMessage([], { stopReason: "aborted" });
        }

        const answer = answerOf(result, result.scratchName);

        if (key !== undefined && sent !== undefined) {
            if (answer.stopReason === "error") {
                settle(key, sent, rendered, undefined, { dropped: "error" });
            } else if (
                result.direct === true &&
                (result.checkpoint === undefined ||
                    !directSavedCleanly(sent.session, result.checkpoint))
            ) {
                settle(key, sent, rendered, undefined, { dropped: "unsaved" });
            } else {
                settle(key, sent, rendered, answer.content, { direct: result.direct === true });
            }
        }

        log?.(line);

        return fauxAssistantMessage(answer.content, {
            stopReason: answer.stopReason,
            ...(answer.errorMessage === undefined ? {} : { errorMessage: answer.errorMessage }),
        });
    };

    const baseStream = provider.provider.stream;
    const baseStreamSimple = provider.provider.streamSimple;

    const tag = <O extends object | undefined>(options: O) => {
        const slot: { usage?: Usage } = {};
        const tagged = { ...options } as NonNullable<O>;

        pendingUsage.set(tagged, slot);

        return { slot, tagged };
    };

    provider.setResponses(Array.from({ length: QUEUED }, () => respond));
    // The faux provider is named by its id; Providers shows this name. Wrap stream methods so Claude's real usage
    // replaces faux's character estimate whenever Claude Code reported one.
    Object.assign(provider.provider, {
        name: "Claude Code",
        stream: ((requestModel, context, options) => {
            const { slot, tagged } = tag(options);

            return forwardWithUsage(requestModel, baseStream(requestModel, context, tagged), slot);
        }) as typeof baseStream,
        streamSimple: ((requestModel, context, options) => {
            const { slot, tagged } = tag(options);

            return forwardWithUsage(
                requestModel,
                baseStreamSimple(requestModel, context, tagged),
                slot,
            );
        }) as typeof baseStreamSimple,
    });

    return provider;
}
