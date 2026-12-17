/** Definitions and expansion for local working tools. Not a capability, MCP grant, or recipient list. */
import { HttpError } from "../../runtime/errors.ts";
import { pluginPolicyFile } from "../../extension-runtime/extension-names.ts";
import { csvOrList, isLocalToolName } from "../../runtime/selection-list.ts";

export type ToolGroup = { label?: string; description?: string; tools: string[] };
export type LocalToolSelection = {
    tools?: string[];
    toolGroups?: string[];
    excludeTools?: string[];
    /** True when `tools: null` explicitly selects default working tools alongside `excludeTools`. */
    defaultTools?: true;
};
export type GroupMembership = Record<string, string[]>;
export type ToolProvenance = "explicit" | "excluded" | `via group: ${string}`;

export const MAX_TOOL_GROUPS = 64;
export const MAX_LOCAL_TOOLS = 256;
export const MAX_EXPANDED_TOOLS = 1024;

const BUILT_IN_GROUPS: Readonly<Record<string, ToolGroup>> = {
    "code-read": {
        label: "Read & search files",
        description:
            "Read files, list folders, find files by name, and search text without a shell.",
        tools: ["read", "find", "grep", "ls"],
    },
    "core-coding": {
        label: "Core coding",
        description: "Read, search, write and edit files, and run shell commands.",
        tools: ["read", "write", "edit", "bash", "find", "grep", "ls"],
    },
    delivery: {
        label: "Delivery & questions",
        description: "Ask focused questions, deliver artifacts, and report feedback.",
        tools: ["ask", "artifact", "report_feedback"],
    },
    media: {
        label: "Media (vision & audio)",
        description: "Inspect images and transcribe audio files.",
        tools: [],
    },
    reminders: {
        label: "Reminders",
        description: "Schedule one-off or repeating reminders in this chat.",
        tools: ["schedule"],
    },
    "research-web": {
        label: "Web research",
        description: "Open and interact with pages using the browser tool.",
        tools: ["browser"],
    },
    "nadi-chat-tools": {
        label: "Ask, feedback & secrets",
        description:
            "Ask a question, request missing capabilities, title the session, report problems, or manage Secret box and workspace environment variables.",
        tools: [
            "ask",
            "report_feedback",
            "request_capability",
            "request_secret",
            "list_secrets",
            "write_dotenv",
            "set_env",
        ],
    },
    "nadi-subagent-tools": {
        label: "Quick workers",
        description:
            "Quick helper workers in this folder: team's quick mode (with team) or the older subagent tool.",
        tools: ["subagent"],
    },
    "nadi-memory-tools": {
        label: "Memory",
        description: "Save and look up persistent memory and Samskara cards.",
        tools: ["memory"],
    },
    "nadi-scheduling-tools": {
        label: "Routines, gates & webhooks",
        description:
            "Schedule messages, author Host gates, manage routines, webhooks and PR watches.",
        tools: ["schedule", "routine", "gate", "webhook", "watch_pr"],
    },
    "nadi-artifact-tools": {
        label: "Artifacts",
        description: "Create and manage artifacts for the current session.",
        tools: ["artifact"],
    },
    "nadi-tool-helpers": {
        label: "Codemode & tool search",
        description: "Find deferred tools and compose tool calls in Codemode.",
        tools: ["codemode", "tool_search"],
    },
};

/** Coverage exceptions, not admission rules. Discovered MCP tools use their own MCP rows. */
export const EXPLICIT_ONLY_TOOLS = {
    image: "Paid provider requests; grant explicitly to chosen bots.",
    chat_search: "Built into real conversations; reads only the caller's own history.",
    bot_brief: "Main bot management tool; not offered in bot permission rows.",
    bot_create: "Lets the main bot create bots; not offered in bot permission rows.",
    bot_update: "Lets the main bot update bots; not offered in bot permission rows.",
    bot_archive: "Lets the main bot archive bots; not offered in bot permission rows.",
    computer_maintenance:
        "Explicit pick for the main bot's original session on Host; changes the shared Computer.",
    classify:
        "Spends the owner's classifier budget on every call; the owner grants it to chosen bots.",
    skill_sort_dry_run:
        "Owner tool for the main bot; spends classifier budget and only proposes categories.",
    eval_mcp: "Trial-only bridge to that trial’s pinned MCP grants; never a bot tool pick.",
    background:
        "Spawns detached Host processes across restarts; granted explicitly to chosen Host bots.",
    antigravity:
        "Runs the owner's local Antigravity CLI (agy) on Host as an autonomous subagent; off by default and granted explicitly to chosen Host bots.",
    team: "Linked sessions via Agent Teams (off by default); granted explicitly when enabled.",
} as const;

const RENAMED_GROUPS = new Map(
    [
        "artifact-tools",
        "chat-tools",
        "memory-tools",
        "scheduling-tools",
        "subagent-tools",
        "tool-helpers",
        "transcription-tools",
        "vision-tools",
    ].map((name) => [`noid-${name}`, `nadi-${name}`]),
);

/** A built-in group's current ID. Agent files, templates, drop-ins and saved policies may hold the old `noid-` one. */
export const currentGroupId = (id: string) => RENAMED_GROUPS.get(id) ?? id;

/** Rename old group IDs in every `toolGroups` list of a saved policy, in place. Returns whether any changed. */
export function renameSavedGroups(value: unknown): boolean {
    if (value === null || typeof value !== "object") {
        return false;
    }

    let changed = false;

    for (const [key, child] of Object.entries(value)) {
        if (key === "toolGroups" && Array.isArray(child)) {
            if (child.some((id) => RENAMED_GROUPS.has(id as string))) {
                (value as Record<string, unknown>)[key] = [...new Set(child.map(currentGroupId))];
                changed = true;
            }
        } else if (renameSavedGroups(child)) {
            changed = true;
        }
    }

    return changed;
}

function validGroupId(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length <= 48 &&
        /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) &&
        value !== "constructor" &&
        value !== "prototype"
    );
}

/** Templates use the same ID format, so this only validates: use `currentGroupId` for a group's old name. */
export function groupId(value: unknown): string {
    if (!validGroupId(value)) {
        throw new HttpError(
            400,
            "Use a tool group ID of up to 48 lowercase letters, digits and hyphens, starting with a letter.",
        );
    }

    return value;
}

const PLUGIN_PREFIX = "plugin:";
const pluginBasename = /^[a-zA-Z0-9_.-]{1,128}$/;

export const EVALS_MODULE = "nadi-evals.ts";

export function isPluginSelector(value: unknown): value is `plugin:${string}` {
    if (typeof value !== "string" || !value.startsWith(PLUGIN_PREFIX)) {
        return false;
    }

    const file = value.slice(PLUGIN_PREFIX.length);

    return file !== "." && file !== ".." && pluginBasename.test(file);
}

function parseSelectors(
    value: unknown,
    field: string,
    accepts: (value: unknown) => value is string,
): string[] {
    const ids = csvOrList(value);

    if (!Array.isArray(ids) || ids.length > MAX_TOOL_GROUPS || ![...ids].every(accepts)) {
        throw new HttpError(
            400,
            `${field} must list up to ${MAX_TOOL_GROUPS} valid tool group IDs. Use [] for none.`,
        );
    }

    return [...new Set(ids.map(currentGroupId))];
}

export function parseGroupList(value: unknown): string[] {
    return parseSelectors(
        value,
        "toolGroups",
        (id): id is string => validGroupId(id) || isPluginSelector(id),
    );
}

export function parseToolsField(value: unknown, field = "tools"): string[] {
    const names = csvOrList(value);

    if (!Array.isArray(names) || names.length > MAX_LOCAL_TOOLS || !names.every(isLocalToolName)) {
        throw new HttpError(
            400,
            `${field} must be a list or comma-separated names of local tools. Use [] for none.`,
        );
    }

    return [...new Set(names)];
}

export function parseLocalTools(frontmatter: Record<string, unknown>): LocalToolSelection {
    const toolsNull = Object.hasOwn(frontmatter, "tools") && frontmatter.tools === null;
    const tools =
        Object.hasOwn(frontmatter, "tools") && frontmatter.tools !== null
            ? parseToolsField(frontmatter.tools)
            : undefined;
    const toolGroups = Object.hasOwn(frontmatter, "toolGroups")
        ? parseGroupList(frontmatter.toolGroups)
        : undefined;
    const excludeTools = Object.hasOwn(frontmatter, "excludeTools")
        ? parseToolsField(frontmatter.excludeTools, "excludeTools")
        : undefined;

    if (toolsNull && toolGroups !== undefined && toolGroups.length > 0) {
        throw new HttpError(
            400,
            "tools: null (default working tools) cannot be combined with toolGroups.",
        );
    }

    return {
        ...(tools !== undefined ? { tools } : {}),
        ...(toolsNull && excludeTools !== undefined && excludeTools.length > 0
            ? { defaultTools: true as const }
            : {}),
        ...(toolGroups === undefined || (toolsNull && toolGroups.length === 0)
            ? {}
            : { toolGroups }),
        ...(excludeTools === undefined || (toolsNull && excludeTools.length === 0)
            ? {}
            : { excludeTools }),
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object") {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);

    return prototype === Object.prototype || prototype === null;
}

function groupEntries(value: unknown): [string, unknown][] {
    if (!isRecord(value)) {
        throw new HttpError(400, "toolGroups must be a map keyed by group ID.");
    }

    const entries = Object.entries(value);

    if (entries.length > MAX_TOOL_GROUPS) {
        throw new HttpError(400, `Use at most ${MAX_TOOL_GROUPS} tool group definitions.`);
    }

    return entries;
}

function groupTools(value: unknown): string[] {
    if (
        !Array.isArray(value) ||
        value.length > MAX_LOCAL_TOOLS ||
        ![...value].every(isLocalToolName)
    ) {
        throw new HttpError(
            400,
            `Each group needs a list of up to ${MAX_LOCAL_TOOLS} local tool names.`,
        );
    }

    return [...new Set(value)];
}

function groupText(field: string, value: unknown, limit: number): string | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "string" || value.length > limit || !value.trim()) {
        throw new HttpError(400, `${field} must be non-blank text of at most ${limit} characters.`);
    }

    return value.trim();
}

function groupDefinition(value: unknown): ToolGroup {
    if (
        !isRecord(value) ||
        Object.keys(value).some((key) => !["label", "description", "tools"].includes(key))
    ) {
        throw new HttpError(400, "A tool group may contain only label, description, and tools.");
    }

    const { label, description, tools } = value;

    return {
        label: groupText("label", label, 80),
        description: groupText("description", description, 400),
        tools: groupTools(tools),
    };
}

export function parseToolGroups(value: unknown): Record<string, ToolGroup> {
    return Object.fromEntries(
        groupEntries(value).map(([id, definition]) => [
            currentGroupId(groupId(id)),
            groupDefinition(definition),
        ]),
    );
}

export function parseGroupContribution(
    value: unknown,
    owned: ReadonlySet<string>,
): GroupMembership {
    if (value === undefined) {
        return {};
    }

    return Object.fromEntries(
        groupEntries(value).map(([id, value]) => {
            const tools = groupTools(value);
            const foreign = tools.find((name) => !owned.has(name));

            if (foreign !== undefined) {
                throw new Error(
                    `tool group ${id} lists ${foreign}, which this module does not install`,
                );
            }

            return [currentGroupId(groupId(id)), tools];
        }),
    );
}

export function parseGroupExclusions(value: unknown, owned: ReadonlySet<string>) {
    const tools = value === undefined ? [] : groupTools(value);
    const foreign = tools.find((name) => !owned.has(name));

    if (foreign !== undefined) {
        throw new Error(`toolGroupExclude lists ${foreign}, which this module does not install`);
    }

    return new Set(tools);
}

export type GroupModule = {
    file: string;
    status: "active" | "reload-failed" | "disabled" | "unavailable";
    groups: GroupMembership;
};

type Contribution = { file: string; status: GroupModule["status"]; tools: string[] };

/** Owner metadata takes precedence; membership is an additive union, in stable name order. */
export function groupCatalogue(owner: Record<string, ToolGroup>, modules: GroupModule[]) {
    const contributions = new Map<string, Contribution[]>();

    for (const { file, status, groups } of modules) {
        for (const [id, tools] of Object.entries(groups)) {
            const entries = contributions.get(id) ?? [];

            entries.push({ file, status, tools });
            contributions.set(id, entries);
        }
    }

    const ids = new Set([
        ...Object.keys(BUILT_IN_GROUPS),
        ...Object.keys(owner),
        ...contributions.keys(),
    ]);

    return new Map(
        [...ids].sort().map((id) => {
            const builtIn = Object.hasOwn(BUILT_IN_GROUPS, id) ? BUILT_IN_GROUPS[id] : undefined;
            const custom = Object.hasOwn(owner, id) ? owner[id] : undefined;
            const extensions = contributions.get(id) ?? [];
            const tools = [
                ...new Set([
                    ...(builtIn?.tools ?? []),
                    ...(custom?.tools ?? []),
                    ...extensions.flatMap((entry) => entry.tools),
                ]),
            ].sort();

            return [
                id,
                {
                    id,
                    label: custom?.label ?? builtIn?.label,
                    description: custom?.description ?? builtIn?.description,
                    builtIn,
                    owner: custom,
                    extensions,
                    tools,
                },
            ];
        }),
    );
}

type GroupCatalogue = ReturnType<typeof groupCatalogue>;

export type PluginModule = Pick<GroupModule, "file" | "status"> & { tools: string[] };

export type ExtensionToolModule = {
    file: string;
    title: string;
    summary: string;
    source: "built-in" | "drop-in";
    status: GroupModule["status"];
    tools: string[];
};

export type BotExtensionEntry = {
    id: string;
    module: string;
    label: string;
    description: string;
    source: "built-in" | "drop-in";
    status: GroupModule["status"];
    tools: { name: string; available: boolean; explicitOnly: boolean }[];
};

const BOT_EXTENSION_META: Readonly<Record<string, { label: string; description: string }>> = {
    "nadi-samskara.ts": {
        label: "Samskara",
        description: "Portable long-term memory cards and active learning.",
    },
    "nadi-external-history.ts": {
        label: "External history",
        description: "Search and read sessions from external harnesses.",
    },
    "antigravity.ts": {
        label: "Antigravity",
        description: "Run the owner's local Antigravity CLI on Host.",
    },
    "background.ts": {
        label: "Background",
        description: "Spawn detached Host processes across restarts.",
    },
    "agent-teams.ts": {
        label: "Agent teams",
        description: "Coordinate linked sessions through Agent Teams.",
    },
    "nadi-vision.ts": {
        label: "Vision",
        description: "Inspect images with the owner's vision model.",
    },
    "nadi-transcription.ts": {
        label: "Transcription",
        description: "Transcribe audio files.",
    },
    "nadi-image.ts": {
        label: "Image generation",
        description: "Generate and edit images via configured providers.",
    },
    "nadi-evals.ts": {
        label: "Evals",
        description: "List, draft and run evaluation benchmarks.",
    },
    "secrets.ts": {
        label: "Secrets",
        description: "Use redacted owner credentials and workspace env vars.",
    },
    "schedules.ts": {
        label: "Routines & schedules",
        description: "Schedule messages and recurring bot routines.",
    },
    "triggers.ts": {
        label: "Gates & webhooks",
        description: "Author Host gates, webhooks and PR watches.",
    },
    "nadi-classify.ts": {
        label: "Classify",
        description: "Run owner classifier calls and skill sort dry-runs.",
    },
};

const evalTools = new Set(["eval_list", "eval_get", "eval_draft", "eval_run", "eval_report"]);

/**
 * Per-bot extension inventory for Edit bot → Extensions and Auto-equip:
 * includes every curated per-bot Nadi extension plus any drop-in extension that installs local tools.
 */
export function botExtensionCatalogue(
    modules: readonly ExtensionToolModule[],
    eligible: ReadonlySet<string>,
    isSystem: (name: string) => boolean,
): BotExtensionEntry[] {
    const entries: BotExtensionEntry[] = [];

    for (const mod of modules) {
        const meta = Object.hasOwn(BOT_EXTENSION_META, mod.file)
            ? BOT_EXTENSION_META[mod.file]
            : undefined;
        const rawTools = [...new Set(mod.tools)]
            .filter(
                (name) =>
                    isLocalToolName(name) &&
                    !isSystem(name) &&
                    (mod.file !== EVALS_MODULE || evalTools.has(name)),
            )
            .sort();

        if (meta === undefined && (mod.source !== "drop-in" || rawTools.length === 0)) {
            continue;
        }

        if (rawTools.length === 0 && mod.file !== "nadi-external-history.ts") {
            continue;
        }

        entries.push({
            id: mod.file.replace(/\.[jt]s$/, ""),
            module: mod.file,
            label: meta?.label ?? (mod.title || mod.file.replace(/\.[jt]s$/, "")),
            description: meta?.description ?? (mod.summary || "Installed extension."),
            source: mod.source,
            status: mod.status,
            tools: rawTools.map((name) => ({
                name,
                available: eligible.has(name),
                explicitOnly: Object.hasOwn(EXPLICIT_ONLY_TOOLS, name),
            })),
        });
    }

    return entries.sort((a, b) => a.label.localeCompare(b.label, "en"));
}

export function generatedGroups(modules: PluginModule[], eligible: ReadonlySet<string>) {
    const groups = new Map<string, PluginModule>();

    for (const { file, status, tools } of modules) {
        const id = `${PLUGIN_PREFIX}${pluginPolicyFile(file)}`;

        if (!isPluginSelector(id)) {
            continue;
        }

        const members = [...new Set(tools)].filter(
            (name) =>
                isLocalToolName(name) &&
                eligible.has(name) &&
                (file !== EVALS_MODULE || evalTools.has(name)),
        );

        if (members.length > 0 || file === EVALS_MODULE) {
            groups.set(id, { file, status, tools: members.sort() });
        }
    }

    return groups;
}

type GeneratedGroups = ReturnType<typeof generatedGroups>;

function installedPluginGroup(catalogue: GeneratedGroups, id: string) {
    const group = catalogue.get(id);

    return group?.tools.length ? group : undefined;
}

const selectionModes = [
    { mode: "snapshot", label: "Pin these tools" },
    { mode: "follow", label: "Always, including its changes" },
] as const;

function localMember(name: string, available: boolean) {
    return { type: "local" as const, name, available };
}

export function localRecommendations(
    legacy: GroupCatalogue,
    generated: GeneratedGroups,
    installed: ReadonlySet<string>,
) {
    return [
        ...Array.from(legacy.values(), (group) => ({
            id: group.id,
            kind: "custom" as const,
            label: group.label ?? group.id,
            description: group.description ?? "Reusable local tool group.",
            members: group.tools.map((name) => localMember(name, installed.has(name))),
            source: {
                type: "local-group" as const,
                builtIn: group.builtIn !== undefined,
                owner: group.owner !== undefined,
                contributors: group.extensions.map(({ file, status }) => ({ file, status })),
            },
        })),
        ...Array.from(generated, ([id, { file, status, tools }]) => ({
            id,
            kind: file === EVALS_MODULE ? ("evals" as const) : ("plugin" as const),
            label: file === EVALS_MODULE ? "Evals" : file.replace(/\.ts$/, ""),
            description: "Eligible local tools installed by this extension.",
            members: tools.map((name) => localMember(name, true)),
            source: { type: "module" as const, file, status },
            selectionModes,
        })),
    ];
}

/** Replace snapshot selectors with exact picks, or reject the Save without changing policy. */
export function snapshotGroups(
    value: unknown,
    local: LocalToolSelection,
    catalogue: GeneratedGroups,
): LocalToolSelection {
    const snapshots = parseSelectors(value, "snapshotToolGroups", isPluginSelector);
    const unavailable = snapshots.filter((id) => installedPluginGroup(catalogue, id) === undefined);

    if (unavailable.length > 0) {
        throw new HttpError(
            409,
            `Tool groups unavailable for snapshot: ${unavailable.join(", ")}.`,
        );
    }

    const tools = new Set(local.tools);
    const excluded = new Set(local.excludeTools);

    for (const id of snapshots) {
        for (const name of catalogue.get(id)?.tools ?? []) {
            if (!excluded.has(name)) {
                tools.add(name);
            }
        }
    }

    return {
        ...local,
        tools: parseToolsField([...tools]),
        ...(local.toolGroups === undefined
            ? {}
            : { toolGroups: local.toolGroups.filter((id) => !snapshots.includes(id)) }),
    };
}

export function usesGroups(selection?: LocalToolSelection): boolean {
    if (selection?.defaultTools === true) {
        return false;
    }

    return selection?.toolGroups !== undefined || selection?.excludeTools !== undefined;
}

export function localRows(
    selection: LocalToolSelection | undefined,
    catalogue: GroupCatalogue,
    generated: GeneratedGroups,
) {
    const rows = new Map<string, ToolProvenance[]>();
    const missingGroups: string[] = [];
    const add = (name: string, via: ToolProvenance) =>
        rows.set(name, [...(rows.get(name) ?? []), via]);

    for (const name of selection?.tools ?? []) {
        add(name, "explicit");
    }

    for (const id of (selection?.toolGroups ?? []).map(currentGroupId)) {
        const group = catalogue.get(id) ?? installedPluginGroup(generated, id);

        if (group === undefined) {
            missingGroups.push(id);
        }

        for (const name of group?.tools ?? []) {
            add(name, `via group: ${id}`);
        }
    }

    for (const name of selection?.excludeTools ?? []) {
        rows.set(name, ["excluded"]);
    }

    return { rows, missingGroups };
}
