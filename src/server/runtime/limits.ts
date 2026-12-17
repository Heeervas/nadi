/**
 * The owner's model-facing limits: one table of what can be changed, its bounds, and what each means. Values live in
 * `config.json` under `limits` (`ConfigStore.limit`); a key that is absent, unknown, or out of bounds reads as its
 * default, so an old or hand-edited file always loads. Every reader takes the value at use, so a change applies
 * without a restart (`applies` says when).
 */
import { HttpError } from "./errors.ts";
import { TEXT_LIMITS } from "./limit-rows.ts";

export type LimitGroup = "compaction" | "toolOutput" | "tools" | "gates" | "messages" | "content";
export type LimitUnit =
    | "tokens"
    | "bytes"
    | "lines"
    | "seconds"
    | "minutes"
    | "matches"
    | "characters"
    | "items"
    | "days";

export interface LimitDefinition {
    readonly key: string;
    readonly group: LimitGroup;
    readonly unit: LimitUnit;
    readonly default: number;
    readonly min: number;
    readonly max: number;
    /** 0 is also allowed, and means what `zero` says (automatic, or off). */
    readonly zero?: string;
    readonly label: string;
    readonly description: string;
    /** When a change takes effect. */
    readonly applies: string;
}

/** Stored under `noidCompactAt`, not `limits`: the main bot's threshold predates this table. */
export const MAIN_BOT_COMPACT_KEY = "mainBotCompactAt";

const AUTOMATIC = "Automatic, by model";
const NEXT_REQUEST = "From the next model request";

const DEFINITIONS = [
    {
        key: "coldResumeIdleMinutes",
        group: "compaction",
        unit: "minutes",
        default: 90,
        min: 1,
        max: 10_080,
        zero: "Off",
        label: "Refresh context after inactivity",
        description:
            "After this long without a reply, the next message can refresh a large context. Recent dialogue stays and the full history is still available.",
        applies: "From the next new message",
    },
    {
        key: "coldResumeMinTokens",
        group: "compaction",
        unit: "tokens",
        default: 100_000,
        min: 1,
        max: 2_000_000,
        label: "Minimum context for inactivity refresh",
        description:
            "Refresh only if the last completed reply measured at least this many context tokens.",
        applies: "From the next new message",
    },
    {
        key: "compactionReserveTokens",
        group: "compaction",
        unit: "tokens",
        default: 0,
        min: 16_384,
        max: 1_000_000,
        zero: AUTOMATIC,
        label: "Room kept free",
        description:
            "A session compacts when its context comes this close to the model's window; the summary may use 80% of it.",
        applies: NEXT_REQUEST,
    },
    {
        key: "compactionKeepRecentTokens",
        group: "compaction",
        unit: "tokens",
        default: 0,
        min: 2_000,
        max: 500_000,
        zero: AUTOMATIC,
        label: "Recent context kept",
        description:
            "How much of the latest conversation stays word for word after compacting (automatic: 20k, 40k from 500k windows, 60k from 1M).",
        applies: "From the next compaction",
    },
    {
        key: "compactionBackgroundTokens",
        group: "compaction",
        unit: "tokens",
        default: 0,
        min: 1_024,
        max: 1_000_000,
        zero: AUTOMATIC,
        label: "Early compaction margin",
        description:
            "Compaction starts in the background this many tokens before the session would have to stop and compact.",
        applies: NEXT_REQUEST,
    },
    {
        key: "mainBotCompactAt",
        group: "compaction",
        unit: "tokens",
        default: 0,
        min: 1,
        max: 2_000_000,
        zero: "As sessions do",
        label: "Main bot compacts above",
        description:
            "Once idle above this many tokens of context, the main bot compacts itself, which keeps each reply cheaper.",
        applies: "When the main bot is next idle",
    },
    {
        key: "claudeCodeWindow",
        group: "compaction",
        unit: "tokens",
        default: 0,
        min: 150_000,
        max: 1_000_000,
        zero: AUTOMATIC,
        label: "Claude Code context window",
        description:
            "Context window for Claude Code models (automatic: 400k for Opus and Sonnet, 200k for Haiku), never above what Claude Code reports.",
        applies: NEXT_REQUEST,
    },
    {
        key: "toolOutputMaxBytes",
        group: "toolOutput",
        unit: "bytes",
        default: 100 * 1024,
        min: 4 * 1024,
        max: 1024 * 1024,
        label: "Tool output size",
        description:
            "The most of one tool result the model sees; the rest is cut with a notice. Tools with their own limit keep it.",
        applies: "From the next tool call",
    },
    {
        key: "toolOutputMaxLines",
        group: "toolOutput",
        unit: "lines",
        default: 4000,
        min: 100,
        max: 100_000,
        label: "Tool output lines",
        description:
            "The most lines of one tool result the model sees, whichever limit comes first.",
        applies: "From the next tool call",
    },
    {
        key: "codemodeTimeoutSeconds",
        group: "tools",
        unit: "seconds",
        default: 180,
        min: 5,
        max: 3600,
        label: "Codemode script time",
        description:
            "The longest one codemode script may run, not counting waits for your approval; a script may ask for less.",
        applies: "From the next script",
    },
    {
        key: "codemodeInlineTokens",
        group: "tools",
        unit: "tokens",
        default: 1000,
        min: 0,
        max: 20_000,
        label: "Codemode tools in the prompt",
        description:
            "Tokens of tool declarations the codemode section lists up front; the rest are found by search. More costs prompt.",
        applies: NEXT_REQUEST,
    },
    {
        key: "toolSearchMatches",
        group: "tools",
        unit: "matches",
        default: 2,
        min: 1,
        max: 20,
        label: "Tool search matches",
        description:
            "How many tools a text search loads when the model does not say. More costs prompt.",
        applies: "From the next search",
    },
    ...TEXT_LIMITS,
] as const satisfies readonly LimitDefinition[];

export type LimitKey = (typeof DEFINITIONS)[number]["key"];
interface LimitRow extends LimitDefinition {
    readonly key: LimitKey;
}

export const LIMITS: readonly LimitRow[] = DEFINITIONS;
const ROWS = new Map<string, LimitRow>(LIMITS.map((row) => [row.key, row]));

/** Reads a limit's value in force (`ConfigStore.limit`), for code that has no app of its own. */
export type LimitReader = (key: LimitKey) => number;

/** The built-in value of every limit: what a reader without the owner's config uses. */
export const defaultLimit: LimitReader = (key) => limitRow(key).default;

export function limitRow(key: LimitKey): LimitRow {
    return ROWS.get(key)!;
}

/** Whether `value` is one `row` accepts. */
export function isLimitValue(row: LimitRow, value: unknown): value is number {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        return false;
    }

    if (value === 0 && row.zero !== undefined) {
        return true;
    }

    return value >= row.min && value <= row.max;
}

/** The stored value when `row` accepts it, else its default. */
export function limitValue(row: LimitRow, stored: unknown): number {
    return isLimitValue(row, stored) ? stored : row.default;
}

export type LimitChanges = Partial<Record<LimitKey, number | null>>;

/** Check a write whole before anything changes: known keys, values in bounds, `null` to go back to the default. */
export function parseLimitChanges(body: unknown): LimitChanges {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, "limits must be an object of limit names and values.");
    }

    const changes: LimitChanges = {};

    for (const [key, value] of Object.entries(body)) {
        const row = ROWS.get(key);

        if (row === undefined) {
            throw new HttpError(400, `Unknown limit: ${key}`);
        }

        if (value !== null && !isLimitValue(row, value)) {
            const zero = row.zero === undefined ? "" : `, or 0 (${row.zero.toLowerCase()})`;

            throw new HttpError(
                400,
                `${key} must be a whole number from ${row.min} to ${row.max}${zero}, or null for the default.`,
            );
        }

        changes[row.key] = value as number | null;
    }

    return changes;
}
