/** Stored tool-policy shapes and their field check: a leaf, so agent files and recipes need not import the policy. */
import { HttpError } from "../../runtime/errors.ts";
import type { SkillFields } from "../skills/skill-policy.ts";
import type { LocalToolSelection, ToolProvenance } from "./tool-groups.ts";
import type { TemplateBinding } from "./tool-templates.ts";

export const MAIN_TOOLS = ["bot_brief", "bot_create", "bot_update", "bot_archive"];

export const DELEGATION_TOOLS = ["bot_delegate"];

export const TOOL_POLICY_GUARD = "noid-tool-policy";

export const DESKTOP_EXTENSION = "noid-desktop";

export const CAPABILITY_REQUEST_TOOL = "request_capability";

export const SAMSKARA_TOOL_NAMES = [
    "samsk_context",
    "samsk_search",
    "samsk_get",
    "samsk_health",
    "samsk_add",
    "samsk_update",
] as const;

/**
 * Session dispatch outside `team`/`bot_delegate`: only the main bot and bot-less owner sessions use it. Session tools,
 * however granted, bring another bot the rest (`sessions`, `session_read`, ...), never these.
 */
export const SESSION_DISPATCH_TOOLS = ["session_start", "session_send"];

/** The tools each system capability brings. */
export const SYSTEM = {
    mail: [...MAIN_TOOLS, ...DELEGATION_TOOLS],
    intercomDirect: [] as string[],
    chatSearch: ["chat_search"],
    botSettings: ["bot_settings"],
    sessionTools: [
        "sessions",
        "session_read",
        "session_start",
        "session_send",
        "session_follow",
        "session_stop",
        "session_archive",
        "session_schedule",
        "approvals",
        "repo_watch",
        "session_watch_pr",
    ],
    /** Read-only cross-chat history in the owner's own private turns (`session_read` history modes). */
    sessionHistory: ["session_read"],
    /** History may also read Pi sessions the bot did not start: a flag, like `intercomDirect`. */
    sessionHistoryPi: [] as string[],
    desktop: ["desktop"],
};

export type BotSystemCapabilities = Record<keyof typeof SYSTEM, boolean>;
export type ToolSelection = LocalToolSelection &
    SkillFields & {
        system?: Partial<BotSystemCapabilities>;
        delegates?: "all" | string[];
        mcp?: string[];
        codemodeTools?: string[];
    };
export type BotToolPolicy = TemplateBinding & {
    /** Last projected template ID, or true if unresolved without an ID. Not binding authority. */
    templateProjection?: string | true;
    /** Last projection was from allTools. Describes future coverage; grants are concrete names. */
    allToolsProjection?: true;
    unresolvedTemplate?: true;
    file?: ToolSelection;
    override?: ToolSelection;
    /** A non-local override (MCP, Codemode or system) does not shadow any file-local fields. */
    followLocalFile?: true;
    /** Installed, eligible local names at the original chat's last group-aware projection. */
    projectedTools?: string[];
    /** Historical display labels only; never read by admission or dispatch. */
    localOrigins?: [string, ToolProvenance][];
    reloadedFromFile?: true;
    independentSystem?: true;
    fileSettings?: boolean;
};
export type NamedToolSelection = {
    path: string;
    folder?: string;
    computerFolder?: string;
    folderError?: string;
    toolSelection: ToolSelection;
    requestedTools?: string[];
    includeAgentsMd?: boolean;
    /** The worker's memory (`worker-context.ts`); left out, `read`. */
    memory?: "read" | "none" | "write";
};

/**
 * The Read-only kit's stored choice: every capability it names off, chat search included. New capabilities stay off
 * too. Packs that leave `chatSearch` out (most starter bots) are not this kit; `botSettings` does not count, as every
 * fresh chat freezes it off (`freezePolicy`).
 */
export function allSystemOff(system: Partial<BotSystemCapabilities> | undefined): boolean {
    const values = Object.entries(system ?? {})
        .filter(([key]) => key !== "botSettings")
        .map(([, on]) => on);

    return system?.chatSearch === false && values.every((on) => on === false);
}

export function parseSystemField(value: unknown): Partial<BotSystemCapabilities> {
    if (
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.entries(value).some(
            ([name, on]) => !Object.hasOwn(SYSTEM, name) || typeof on !== "boolean",
        )
    ) {
        throw new HttpError(400, "system must map bot capabilities to true or false.");
    }

    return value as Partial<BotSystemCapabilities>;
}
