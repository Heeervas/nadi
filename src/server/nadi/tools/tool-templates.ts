/**
 * Tool templates (TG-2B): named base tool policies in one owner file, `~/.agents/nadi/tool-templates.yaml`.
 * A Save applies a recipe once to the bots the owner picks; `template` on a bot is a display tag only.
 * Legacy `templateMode: follow` bots are read (fail-closed) until their owner detaches them.
 */
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Document, isMap, isScalar, parseDocument, type YAMLMap } from "yaml";
import { HttpError } from "../../runtime/errors.ts";
import {
    checkAgentFilePermissions,
    compareAndReplaceAgentFile,
    fieldLineRange,
    readAgentFileForEdit,
} from "../agent-files/agent-file-edit.ts";
import { isMcpDeny, matchMcpGrants, parseMcpEntries } from "../mcp/grants.ts";
import { parseSkillsField } from "../skills/skill-policy.ts";
import {
    groupId,
    parseGroupList,
    parseToolNames,
    upgradeRetiredSelection,
    upgradeTemplateOverrides,
    type LocalToolSelection,
} from "./tool-groups.ts";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import {
    allSystemOff,
    parseSystemField,
    type BotSystemCapabilities,
    type ToolSelection,
} from "./policy-types.ts";

export const TEMPLATES_FILE = join(".agents", "nadi", "tool-templates.yaml");
export const LEGACY_TEMPLATES_FILE = join(".agents", "noid", "tool-templates.yaml");

export const STARTER_TEMPLATES_YAML = `# Tool templates: named base tool policies (~/.agents/nadi/tool-templates.yaml).
# Saving a template changes only the bots you pick in the confirmation, once.
templates:
    full:
        label: Full
        description: Everything installed; grows automatically with new tools.
        allTools: true
        toolGroups: []
        tools: []
        excludeTools: []
        mcp: []
        system: {mail: true, chatSearch: true, botSettings: true, sessionTools: true, desktop: true, sessionHistory: true, sessionHistoryPi: true}
    dev:
        label: Dev
        description: Coding, file search, team workers (quick helpers and linked sessions), browser QA, delivery, memory, routines, reminders, media and image generation.
        toolGroups: [core-coding, research-web, delivery, nadi-memory-tools, nadi-tool-helpers, reminders, media, nadi-chat-tools, nadi-scheduling-tools]
        tools: [image, team]
        excludeTools: []
        mcp: []
        system: {mail: false, chatSearch: true, botSettings: false, sessionTools: false, desktop: false, sessionHistory: true, sessionHistoryPi: false}
    dev-review:
        label: Review
        description: Code review with read/search, team workers, shell checks, browser QA, delivery, memory and media; no file edits.
        toolGroups: [core-coding, research-web, delivery, nadi-memory-tools, nadi-tool-helpers, media, nadi-chat-tools]
        tools: [team]
        excludeTools: [write, edit]
        mcp: []
        system: {mail: false, chatSearch: true, botSettings: false, sessionTools: false, desktop: false, sessionHistory: true, sessionHistoryPi: false}
    research:
        label: Research
        description: Web browser, team workers, file read/search, delivery, memory, reminders and media; no shell or edits.
        toolGroups: [code-read, research-web, delivery, nadi-memory-tools, nadi-tool-helpers, reminders, media]
        tools: [team]
        excludeTools: []
        mcp: []
        system: {mail: false, chatSearch: true, botSettings: false, sessionTools: false, desktop: false, sessionHistory: true, sessionHistoryPi: false}
    assistant:
        label: Assistant
        description: Everyday assistant with files, browser, team workers, delegation/mail, delivery, memory, routines, reminders, media and image generation.
        toolGroups: [core-coding, research-web, delivery, nadi-memory-tools, nadi-tool-helpers, reminders, media, nadi-chat-tools, nadi-scheduling-tools]
        tools: [image, team]
        excludeTools: []
        mcp: []
        system: {mail: true, chatSearch: true, botSettings: false, sessionTools: false, desktop: false, sessionHistory: true, sessionHistoryPi: false}
    limited:
        label: Read-only
        description: Minimal read and search access with ask/artifact only.
        toolGroups: [code-read, delivery, nadi-tool-helpers]
        tools: []
        excludeTools: []
        mcp: []
        system: {mail: false, chatSearch: false, botSettings: false, sessionTools: false, desktop: false, sessionHistory: false, sessionHistoryPi: false}
`;

export const MAX_TEMPLATES = 16;

const SYSTEM_KEYS = [
    "mail",
    "intercomDirect",
    "chatSearch",
    "botSettings",
    "sessionTools",
    "desktop",
    "sessionHistory",
    "sessionHistoryPi",
] as const;
const RECIPE_FIELDS = [
    "label",
    "description",
    "allTools",
    "toolGroups",
    "tools",
    "excludeTools",
    "mcp",
    "system",
    "skills",
    "excludeSkills",
];
const LOCAL_KEYS = ["tools", "toolGroups", "excludeTools"] as const;

export type TemplateRecipe = {
    label?: string;
    description: string;
    /** Follow the installed working-tool inventory instead of the recipe's tools and groups. */
    allTools?: true;
    toolGroups: string[];
    /** null: default working tools, live (a standing grant). [] is an intentionally empty exact list. */
    tools: string[] | null;
    excludeTools: string[];
    mcp: string[];
    system: BotSystemCapabilities;
    /** Optional Kit skill allowlist (exact names); omit to leave a bot's skill access unrestricted/unchanged. */
    skills?: string[];
    /** Optional Kit skill denylist (exact names); mutually exclusive with `skills`. */
    excludeSkills?: string[];
};

export type TemplateOverrides = {
    tools?: string[] | null;
    toolGroups?: string[];
    excludeTools?: string[];
    mcp?: string[];
    capabilities?: Partial<BotSystemCapabilities>;
};

export type TemplateBinding = {
    template?: string;
    templateMode?: "compare" | "follow";
    templateOverrides?: TemplateOverrides;
};

export function readTemplateMode(source: { templateMode?: unknown }): {
    templateMode?: TemplateBinding["templateMode"];
    invalidTemplateBinding?: true;
} {
    const { templateMode } = source;

    if (!Object.hasOwn(source, "templateMode")) {
        return {};
    }

    if (templateMode === "follow" || templateMode === "compare") {
        return { templateMode };
    }

    return { templateMode: "follow", invalidTemplateBinding: true };
}

const OVERRIDE_KEYS = [...LOCAL_KEYS, "mcp", "capabilities"] as const;

export function parseTemplateOverrides(value: unknown): TemplateOverrides {
    if (
        !isRecord(value) ||
        Object.keys(value).some((key) => !OVERRIDE_KEYS.some((k) => k === key))
    ) {
        throw new HttpError(
            400,
            "Use only tools, toolGroups, excludeTools, mcp and capabilities overrides.",
        );
    }

    const overrides: TemplateOverrides = {
        ...(value.tools === undefined
            ? {}
            : { tools: value.tools === null ? null : parseToolNames(value.tools, "tools") }),
        ...(value.toolGroups === undefined ? {} : { toolGroups: parseGroupList(value.toolGroups) }),
        ...(value.excludeTools === undefined
            ? {}
            : { excludeTools: parseExcluded(value.excludeTools) }),
        ...(value.mcp === undefined ? {} : { mcp: parseMcpEntries(value.mcp) }),
        ...(value.capabilities === undefined
            ? {}
            : { capabilities: parseSystemField(value.capabilities) }),
    };

    // Read from the agent file at every sync: retired picks settle with its exclusions each time.
    upgradeTemplateOverrides(overrides);

    return overrides;
}

export function inheritedSelection(
    recipe: TemplateRecipe,
    installed: () => string[],
    overrides: TemplateOverrides = {},
) {
    const { excludeTools = recipe.excludeTools, mcp = recipe.mcp, capabilities } = overrides;
    const allTools =
        recipe.allTools === true &&
        overrides.tools === undefined &&
        overrides.toolGroups === undefined;
    const local = allTools
        ? expandInstalledTools(installed(), excludeTools)
        : overriddenLocalSelection(recipe, overrides, excludeTools);
    const selection: ToolSelection = {
        ...local,
        mcp,
        system: { ...recipe.system, ...capabilities },
    };

    return { selection, allTools };
}

function expandInstalledTools(installed: string[], excludeTools: string[]) {
    const excluded = new Set(excludeTools);

    return { tools: installed.filter((name) => !excluded.has(name)), excludeTools };
}

function overriddenLocalSelection(
    recipe: TemplateRecipe,
    overrides: TemplateOverrides,
    excludeTools: string[],
): LocalToolSelection {
    // Any saved selector replaces Everything installed rather than inheriting dormant recipe picks.
    const fallback = recipe.allTools ? undefined : recipe;
    const { tools = fallback?.tools, toolGroups = fallback?.toolGroups ?? [] } = overrides;

    if (tools !== null) {
        // Saved overrides keep a retired group as written: only here are the picks it joins known.
        const local = { tools: [...(tools ?? [])], toolGroups: [...toolGroups] };

        upgradeRetiredSelection(local);

        return { ...local, excludeTools };
    }

    if (toolGroups.length > 0 && !recipe.allTools) {
        const reason = overrides.toolGroups?.length
            ? `The toolGroups override (${toolGroups.join(", ")}) cannot be combined with default working tools.`
            : "The tools: null override cannot be combined with template tool groups.";

        throw new HttpError(400, reason);
    }

    return excludeTools.length > 0 ? { defaultTools: true, excludeTools } : {};
}

/** The only binding edit left: stop following, keeping `template` as a display tag. */
export function detachBinding(current: TemplateBinding, value: unknown): TemplateBinding {
    if (
        !isRecord(value) ||
        value.action !== "detach" ||
        Object.keys(value).some((key) => !["action", "revision"].includes(key))
    ) {
        throw new HttpError(400, 'Send only {action: "detach"} with the previewed revision.');
    }

    if (current.templateMode !== "follow") {
        throw new HttpError(409, "This bot does not follow a tool template.");
    }

    return current.template === undefined ? {} : { template: current.template };
}

type FieldError = { field: string; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return (
        value !== null &&
        typeof value === "object" &&
        Object.getPrototypeOf(value) === Object.prototype
    );
}

function text(value: unknown, limit: number): string {
    if (typeof value !== "string" || value.length > limit) {
        throw new HttpError(400, `Use text of at most ${limit} characters.`);
    }

    return value.trim();
}

function completeSystem(value: unknown): BotSystemCapabilities {
    const parsed = parseSystemField(value);
    // Templates saved before Session history: Read-only kits (all off) stay off, others get the bot default.
    const history = !allSystemOff(parsed);
    const system = {
        intercomDirect: false,
        sessionHistory: history,
        sessionHistoryPi: history && parsed.sessionTools === true,
        ...parsed,
    };

    if (!SYSTEM_KEYS.every((key) => typeof system[key] === "boolean")) {
        throw new HttpError(400, `system must set all of ${SYSTEM_KEYS.join(", ")}.`);
    }

    return system as BotSystemCapabilities;
}

/** Validate one recipe field by field, so the editor can show every error at once. */
export function parseRecipe(value: unknown) {
    const errors: FieldError[] = [];
    const notices: string[] = [];

    if (!isRecord(value)) {
        return { errors: [{ field: "recipe", message: "A template must be a map." }], notices };
    }

    const field = <T>(name: string, parse: (value: unknown) => T): T | undefined => {
        try {
            return parse(value[name]);
        } catch (error) {
            const message = error instanceof HttpError ? error.message : "Invalid value.";

            errors.push({ field: name, message });

            return undefined;
        }
    };

    const list =
        <T>(parse: (value: unknown) => T, empty: T) =>
        (item: unknown) =>
            item === undefined ? empty : parse(item);

    for (const key of Object.keys(value).filter((key) => !RECIPE_FIELDS.includes(key))) {
        errors.push({ field: key.slice(0, 48), message: "Unknown template field." });
    }

    const label = field("label", (item) => (item === undefined ? undefined : text(item, 80)));
    const description = field(
        "description",
        list((item) => text(item, 400), ""),
    );
    const allTools = field("allTools", parseAllTools);
    const toolGroups = field("toolGroups", list(parseGroupList, []));
    const tools = field("tools", (item) => {
        if (item === undefined && allTools === true) {
            return [];
        }

        if (item === undefined) {
            throw new HttpError(400, "List tools, or use null for default working tools.");
        }

        return item === null ? null : parseToolNames(item, "tools");
    });
    const excludeTools = field("excludeTools", list(parseExcluded, []));
    const mcp = field("mcp", list(parseMcpEntries, []));
    const system = field("system", completeSystem);
    const skills = field("skills", (item) =>
        item === undefined ? undefined : parseSkillsField(item, "skills"),
    );
    const excludeSkills = field("excludeSkills", (item) =>
        item === undefined ? undefined : parseSkillsField(item, "excludeSkills"),
    );

    if (tools === null && toolGroups?.length) {
        errors.push({
            field: "tools",
            message: "tools: null (default working tools) cannot be combined with tool groups.",
        });
    }

    if (skills !== undefined && excludeSkills !== undefined) {
        errors.push({
            field: "skills",
            message: "Use either skills (allowlist) or excludeSkills (denylist), not both.",
        });
    }

    if (errors.length > 0) {
        return { errors, notices };
    }

    // Picks and exclusions settle together: an excluded retired tool's group grants no successor.
    const picks = { tools: tools!, toolGroups: toolGroups!, excludeTools: excludeTools! };

    upgradeRetiredSelection(picks);

    const recipe: TemplateRecipe = {
        ...(label ? { label } : {}),
        description: description!,
        ...(allTools ? { allTools } : {}),
        toolGroups: picks.toolGroups,
        tools: picks.tools,
        excludeTools: picks.excludeTools,
        mcp: mcp!,
        system: system!,
        ...(skills !== undefined ? { skills } : {}),
        ...(excludeSkills !== undefined ? { excludeSkills } : {}),
    };

    return { recipe, errors, notices };
}

/** Exclusions as written: retired ones settle with the picks they sit beside. */
const parseExcluded = (value: unknown) => parseToolNames(value, "excludeTools");

function parseAllTools(value: unknown): true | undefined {
    if (value === undefined || value === false) {
        return undefined;
    }

    if (value !== true) {
        throw new HttpError(400, "allTools must be a boolean.");
    }

    return true;
}

/** The whole file, strictly: a bad file lists no templates rather than part of them. */
export function parseTemplatesSource(source: string): Map<string, TemplateRecipe> {
    const doc = parseDocument(source);

    if (doc.errors.length > 0) {
        throw new Error("invalid YAML");
    }

    const root: unknown = doc.toJS({ maxAliasCount: 0 });

    if (!isRecord(root) || Object.keys(root).some((key) => key !== "templates")) {
        throw new Error("The file holds only a templates map.");
    }

    const entries = root.templates ?? {};

    if (!isRecord(entries) || Object.keys(entries).length > MAX_TEMPLATES) {
        throw new Error(`templates must be a map of at most ${MAX_TEMPLATES} entries.`);
    }

    return new Map(
        Object.entries(entries).map(([id, value]) => {
            const { recipe } = parseRecipe(value);

            if (recipe === undefined) {
                throw new Error("invalid template");
            }

            return [groupId(id), recipe];
        }),
    );
}

const MISSING = "No tool templates file yet.";
const INVALID = "The tool templates file cannot be read or is not valid; fix it by hand.";

function readTemplateFile(home: string) {
    const path = join(home, TEMPLATES_FILE);

    try {
        return { file: readAgentFileForEdit(path), legacy: false };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }

        if (
            lstatSync(path, { throwIfNoEntry: false }) ||
            lstatSync(dirname(path), { throwIfNoEntry: false })?.isSymbolicLink()
        ) {
            throw new Error("The canonical tool templates path is not a readable file.");
        }

        return { file: readAgentFileForEdit(join(home, LEGACY_TEMPLATES_FILE)), legacy: true };
    }
}

function safeDirectoryForCreate(dir: string, stopAt: string): boolean {
    const checks: string[] = [];
    let cursor = dir;

    while (cursor !== stopAt && cursor !== dirname(cursor)) {
        checks.push(cursor);
        cursor = dirname(cursor);
    }

    for (const candidate of checks.reverse()) {
        const stat = lstatSync(candidate, { throwIfNoEntry: false });

        if (stat !== undefined && (stat.isSymbolicLink() || !stat.isDirectory())) {
            return false;
        }
    }

    return true;
}

/** Seed starter templates on first run without ever overwriting canonical or legacy files or following symlinks. */
export function seedStarterTemplates(home: string): { created: boolean } {
    const root = resolve(home);
    const target = join(root, TEMPLATES_FILE);
    const legacy = join(root, LEGACY_TEMPLATES_FILE);
    const parent = dirname(target);

    if (
        !safeDirectoryForCreate(parent, root) ||
        !safeDirectoryForCreate(dirname(legacy), root) ||
        lstatSync(target, { throwIfNoEntry: false }) !== undefined ||
        lstatSync(legacy, { throwIfNoEntry: false }) !== undefined
    ) {
        return { created: false };
    }

    mkdirSync(parent, { recursive: true, mode: 0o700 });

    if (!safeDirectoryForCreate(parent, root)) {
        return { created: false };
    }

    try {
        writeFileSync(target, STARTER_TEMPLATES_YAML, { flag: "wx", mode: 0o600 });

        return { created: true };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            return { created: false };
        }

        throw error;
    }
}

/** Never a path or parser text in the result: only a fixed reason. */
export function readTemplates(home: string) {
    let input: ReturnType<typeof readTemplateFile>;

    try {
        input = readTemplateFile(home);
    } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";

        return {
            file: missing
                ? { state: "missing" as const, reason: MISSING }
                : { state: "invalid" as const, reason: INVALID },
            templates: new Map<string, TemplateRecipe>(),
        };
    }

    const { file, legacy } = input;

    try {
        return {
            revision: file.revision,
            file: { state: "ok" as const },
            legacy,
            templates: parseTemplatesSource(file.source),
            snapshot: file,
        };
    } catch {
        return {
            revision: file.revision,
            file: { state: "invalid" as const, reason: INVALID },
            templates: new Map<string, TemplateRecipe>(),
        };
    }
}

/** Legacy recipes remain available for comparison, never as a fallback for live grants. */
export function followRecipes(
    file: ReturnType<typeof readTemplates>,
): ReadonlyMap<string, TemplateRecipe> {
    return file.legacy ? new Map() : file.templates;
}

/** What grows on its own without another Save: local selectors, followed groups, MCP globs. */
export function liveExpressions(
    local?: ToolSelection,
    grants: readonly string[] = [],
    follows = false,
    allTools = false,
) {
    const defaults =
        local?.defaultTools === true ||
        (local?.tools === undefined &&
            local?.toolGroups === undefined &&
            local?.excludeTools === undefined);
    const expressions = [];

    if (allTools) {
        expressions.push("allTools: true");
    } else if (defaults) {
        expressions.push("tools: null");
    }

    return [
        ...expressions,
        ...(local?.toolGroups ?? [])
            .filter((id) => follows || id.startsWith("plugin:"))
            .map((id) => `follow ${id}`),
        ...grants.filter((grant) => !grant.includes(":") || grant.includes("*")),
    ];
}

/** Write one entry, keeping every other byte of the file; refuse stale revisions and missing files. */
export function writeTemplate(
    home: string,
    revision: unknown,
    id: string,
    recipe: TemplateRecipe | null,
) {
    const path = join(home, TEMPLATES_FILE);
    const { file, templates, snapshot, legacy } = readTemplates(home);

    if (snapshot === undefined) {
        throw new HttpError(409, file.state === "missing" ? MISSING : INVALID);
    }

    if (legacy) {
        throw new HttpError(
            409,
            "Legacy tool templates are read-only. Move the file to the Nadi configuration folder before editing.",
        );
    }

    if (typeof revision !== "string" || revision !== snapshot.revision) {
        throw new HttpError(409, "The templates file changed. Reload it and keep your draft.");
    }

    if (recipe === null && !templates.has(id)) {
        throw new HttpError(404, "No tool template with that ID.");
    }

    if (recipe !== null && !templates.has(id) && templates.size >= MAX_TEMPLATES) {
        throw new HttpError(409, `Use at most ${MAX_TEMPLATES} tool templates.`);
    }

    const next = spliceTemplate(snapshot.source, id, recipe);
    const expected = new Map(templates);

    if (recipe === null) {
        expected.delete(id);
    } else {
        expected.set(id, recipe);
    }

    let written: Map<string, TemplateRecipe>;

    try {
        written = parseTemplatesSource(next);
    } catch {
        throw new HttpError(409, INVALID);
    }

    if (!isDeepStrictEqual(Object.fromEntries(written), Object.fromEntries(expected))) {
        throw new HttpError(409, "The edit would change other templates; edit the file by hand.");
    }

    try {
        compareAndReplaceAgentFile(path, snapshot, next, checkAgentFilePermissions(path));
    } catch (error) {
        throw new HttpError(409, `Could not save the templates file. ${(error as Error).message}`);
    }
}

function renderEntry(id: string, recipe: TemplateRecipe, indent: number, newline: string) {
    const doc = new Document();
    const entry = doc.createNode({}) as YAMLMap;
    const outer = doc.createNode({}) as YAMLMap;

    for (const [key, value] of Object.entries(recipe)) {
        entry.set(key, doc.createNode(value, { flow: true }));
    }

    outer.set(id, entry);
    doc.contents = outer;

    return doc
        .toString({ indent, lineWidth: 0, flowCollectionPadding: false })
        .split("\n")
        .map((line) => (line === "" ? line : " ".repeat(indent) + line))
        .join(newline);
}

/** Replace, add or remove one entry by its line range, as the agent-file editor replaces one field. */
function spliceTemplate(source: string, id: string, recipe: TemplateRecipe | null) {
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const { keyEnd, entries } = templateEntries(source);
    const indent = entries[0]?.column || 4;
    const text = recipe === null ? "" : renderEntry(id, recipe, indent, newline);
    const found = entries.find((entry) => entry.id === id);

    if (found !== undefined) {
        return source.slice(0, found.start) + text + source.slice(found.end);
    }

    const at = entries.at(-1)?.end ?? fieldLineRange(source, keyEnd, keyEnd)[1];
    const separator = at === source.length && !source.endsWith("\n") ? newline : "";

    return source.slice(0, at) + separator + text + source.slice(at);
}

/** Each entry's whole lines under a block `templates:` map, and where the `templates` key ends. */
function templateEntries(source: string) {
    const root = parseDocument(source).contents;
    const pair = isMap(root)
        ? root.items.find(({ key }) => isScalar(key) && key.value === "templates")
        : undefined;
    const map = pair?.value;
    const items = isMap(map) && !map.flow ? map.items : undefined;

    if (!isScalar(pair?.key) || (items === undefined && !emptyValue(map))) {
        throw new HttpError(409, "Keep templates as a block YAML map to edit it here.");
    }

    const entries = (items ?? []).map(({ key, value }) => {
        const node = key as { value?: unknown; range: [number, number, number] };
        const valueEnd = (value as { range?: [number, number, number] } | null)?.range?.[2];
        const [start, end] = fieldLineRange(source, node.range[0], valueEnd ?? node.range[2]);

        return { id: node.value, column: column(source, node.range[0]), start, end };
    });

    // S6: a trailing comment can end a value's range on the next key's line; never cut into it.
    entries.forEach((entry, index) => {
        entry.end = Math.min(entry.end, entries[index + 1]?.start ?? entry.end);
    });

    return { keyEnd: pair!.key!.range![2], entries };
}

function emptyValue(value: unknown) {
    return value === null || (isScalar(value) && value.value === null);
}

function column(source: string, offset: number) {
    return offset - (source.lastIndexOf("\n", offset - 1) + 1);
}

/** Exact concrete access, compared through Nadi's own resolution (`ToolPolicies` supplies `project`). */
export type Projection = {
    local: string[];
    mcp: string[];
    live: string[];
    system: Record<string, boolean>;
};

export type TemplatePatch = {
    replaceLocal?: true;
    tools?: string[] | null;
    toolGroups?: string[] | null;
    excludeTools?: string[] | null;
    mcp?: string[];
    system?: Partial<BotSystemCapabilities>;
    skills?: string[];
    excludeSkills?: string[];
};

export type CandidateInputs = {
    /** The bot's stored effective selection: local trio, MCP grants and system choices. */
    current: ToolSelection;
    linked: ReadonlySet<string>;
    /** The recipe's exact local names after groups and exclusions, before eligibility. */
    expanded: { names: string[]; missingGroups: string[] };
    usable(name: string): boolean;
    retainedMcp: ReadonlySet<string>;
    project(selection: ToolSelection): Projection;
    /** Keeps what a template never controls on this bot (Om's mail and Computer maintenance). */
    protect?(patch: TemplatePatch): void;
};

function resetPatch(recipe: TemplateRecipe, inputs: CandidateInputs) {
    const { names, missingGroups } = inputs.expanded;
    const defaults = usesDefaultTools(recipe);
    const local = defaults ? [] : names;
    const isExact = (grant: string) =>
        !isMcpDeny(grant) && grant.includes(":") && !grant.includes("*");
    // An exact list keeps its exclusions too: they also deny on-demand extras such as Vision.
    const exclusions = recipe.excludeTools.length > 0 ? [...recipe.excludeTools].sort() : null;
    // Keep an existing bot's legacy excerpt behavior when applying a kit.
    const { chatSearch: _legacy, ...system } = recipe.system;
    // Patch #7: MCP entries are stored policy; a catalog outage must never drop one from the Save.
    const patch: TemplatePatch = {
        replaceLocal: true,
        tools: defaults ? null : local.filter(inputs.usable).sort(),
        toolGroups: null,
        excludeTools: exclusions,
        mcp: [...recipe.mcp],
        system,
        ...(recipe.skills !== undefined ? { skills: [...recipe.skills] } : {}),
        ...(recipe.excludeSkills !== undefined ? { excludeSkills: [...recipe.excludeSkills] } : {}),
    };
    const skipped = {
        tools: local.filter((name) => !inputs.usable(name)).sort(),
        groups: missingGroups,
        /** Kept in the patch; listed because the catalog does not show them right now. */
        mcp: recipe.mcp.filter((grant) => isExact(grant) && !inputs.retainedMcp.has(grant)),
        linked: [] as string[],
    };

    return { patch, skipped };
}

/** Never removes, never re-adds an excluded name, never turns a flag off; built from stored values. */
function addPatch(reset: TemplatePatch, { current, project }: CandidateInputs) {
    const patch: TemplatePatch = {};
    const have = project(current);
    const wanted = project(applyPatch(current, reset));
    const excluded = new Set(current.excludeTools);
    const defaults = liveExpressions(current).includes("tools: null");
    const missing = wanted.local.filter(
        (name) => !have.local.includes(name) && !excluded.has(name),
    );

    if (missing.length > 0) {
        const existing = defaults ? have.local : (current.tools ?? []);

        patch.replaceLocal = true;
        patch.tools = [...new Set([...existing, ...missing])];
        patch.toolGroups = current.toolGroups ?? null;
        patch.excludeTools = current.excludeTools ?? null;
    }

    const grants = current.mcp ?? [];
    const newGrants = (reset.mcp ?? []).filter((grant) => {
        const [server = "", tool] = grant.split(":");

        if (isMcpDeny(grant) || grants.includes(grant)) {
            return false;
        }

        // An exact grant already covered by a broader one adds nothing; live expressions are kept as written.
        const exact = tool !== undefined && !tool.includes("*");

        return !exact || !matchMcpGrants(grants, server, tool);
    });

    if (newGrants.length > 0) {
        patch.mcp = [...grants, ...newGrants];
    }

    const flags = SYSTEM_KEYS.filter(
        (key) => reset.system?.[key] && current.system?.[key] === false,
    );

    if (flags.length > 0) {
        patch.system = Object.fromEntries(flags.map((key) => [key, true]));
    }

    return patch;
}

function edited(
    list: readonly string[] | undefined,
    change: { added: string[]; removed: string[] },
) {
    const removed = new Set(change.removed);

    return [...new Set([...(list ?? []), ...change.added])].filter((item) => !removed.has(item));
}

/**
 * "Changes only": this edit's exact adds and removes on top of the bot's own selection, so its extras stay.
 * Anything its selection cannot carry cleanly is a conflict; the owner can pick Replace for that bot.
 */
function deltaPatch(before: TemplateRecipe, after: TemplateRecipe, current: ToolSelection) {
    const changes = recipeChanges(before, after);
    const conflicts: string[] = [];
    const patch: TemplatePatch = {};
    const defaults = liveExpressions(current).includes("tools: null");
    const picks = [changes.tools, changes.toolGroups].some(
        ({ added, removed }) => added.length + removed.length > 0,
    );
    const exclusions = changes.excludeTools.added.length + changes.excludeTools.removed.length > 0;

    if (changes.allTools.from !== changes.allTools.to) {
        conflicts.push("The edit turns Everything installed on or off.");
    } else if (changes.defaultTools.from !== changes.defaultTools.to) {
        conflicts.push("The edit switches default working tools on or off.");
    } else if (defaults && picks) {
        conflicts.push(
            "This bot uses default working tools, so named tools or groups can't be added.",
        );
    } else if (picks || exclusions) {
        const tools = edited(current.tools, changes.tools);
        const groups = edited(current.toolGroups, changes.toolGroups);
        const excluded = edited(current.excludeTools, changes.excludeTools);

        patch.replaceLocal = true;
        // Groups alone never fall back to defaults: removing the last one leaves an explicit empty list.
        patch.tools =
            defaults || (tools.length === 0 && current.tools === undefined && groups.length > 0)
                ? null
                : tools;
        patch.toolGroups = defaults || groups.length === 0 ? null : groups;
        patch.excludeTools = excluded.length === 0 ? null : excluded;
    }

    if (changes.mcp.added.length + changes.mcp.removed.length > 0) {
        patch.mcp = edited(current.mcp, changes.mcp);

        for (const grant of changes.mcp.removed) {
            const [server = "", tool] = grant.split(":");
            const exact = tool !== undefined && !tool.includes("*");

            if (exact && matchMcpGrants(patch.mcp, server, tool)) {
                conflicts.push(`${grant} stays: a broader MCP grant on this bot still covers it.`);
            }
        }
    }

    if (changes.system.length > 0) {
        patch.system = Object.fromEntries(changes.system.map(({ key, to }) => [key, to === true]));
    }

    return { patch, conflicts, removedTools: changes.tools.removed };
}

function applyPatch(current: ToolSelection, patch: TemplatePatch): ToolSelection {
    const next: ToolSelection = { ...current };

    if (patch.replaceLocal === true) {
        delete next.defaultTools;

        for (const key of LOCAL_KEYS) {
            const value = patch[key];

            if (value === null || value === undefined) {
                delete next[key];
            } else {
                next[key] = value;
            }
        }

        if (
            patch.tools === null &&
            next.excludeTools !== undefined &&
            next.excludeTools.length > 0
        ) {
            next.defaultTools = true;
        }
    }

    if (patch.mcp !== undefined) {
        next.mcp = patch.mcp;
    }

    if (patch.system !== undefined) {
        next.system = { ...current.system, ...patch.system };
    }

    if (patch.skills !== undefined) {
        next.skills = patch.skills;
        delete next.excludeSkills;
    } else if (patch.excludeSkills !== undefined) {
        next.excludeSkills = patch.excludeSkills;
        delete next.skills;
    }

    return next;
}

/** F1: a linked key is the shared top-level list Pi reads; a template Save never writes through it. */
function dropLinked(patch: TemplatePatch, linked: ReadonlySet<string>) {
    const skipped: string[] = [];

    if (patch.replaceLocal === true && LOCAL_KEYS.some((key) => linked.has(key))) {
        for (const key of [...LOCAL_KEYS, "replaceLocal"] as const) {
            delete patch[key];
        }

        skipped.push("local");
    }

    for (const key of ["mcp", "system", "skills", "excludeSkills"] as const) {
        if (patch[key] !== undefined && linked.has(key === "excludeSkills" ? "skills" : key)) {
            delete patch[key];
            skipped.push(key === "excludeSkills" ? "skills" : key);
        }
    }

    return [...new Set(skipped)];
}

/** Which keys a Save would write through a link; the Save re-checks this on the file it replaces. */
export function linkedPatchKeys(patch: TemplatePatch, linked: readonly string[]) {
    return linked.filter(
        (key) =>
            (LOCAL_KEYS.includes(key as (typeof LOCAL_KEYS)[number]) &&
                patch.replaceLocal === true) ||
            ((key === "mcp" || key === "system") && patch[key] !== undefined) ||
            (key === "skills" && (patch.skills !== undefined || patch.excludeSkills !== undefined)),
    );
}

function listDiff(before: readonly string[], after: readonly string[]) {
    return {
        added: after.filter((item) => !before.includes(item)).sort(),
        removed: before.filter((item) => !after.includes(item)).sort(),
    };
}

export function projectionDiff(before: Projection, after: Projection) {
    return {
        local: listDiff(before.local, after.local),
        mcp: listDiff(before.mcp, after.mcp),
        live: listDiff(before.live, after.live),
        system: SYSTEM_KEYS.filter(
            (key) => key !== "chatSearch" && before.system[key] !== after.system[key],
        ).map((key) => ({ key, from: before.system[key], to: after.system[key] })),
    };
}

export function hasChanges(diff: ReturnType<typeof projectionDiff>) {
    return (
        diff.system.length > 0 ||
        [diff.local, diff.mcp, diff.live].some(
            ({ added, removed }) => added.length + removed.length > 0,
        )
    );
}

export type CandidateMode = "reset" | "add" | "delta";

/** One candidate patch (Reset/Replace, Add, or this edit's delta) and its diff against what the bot has now. */
export function templateCandidate(
    recipe: TemplateRecipe,
    mode: CandidateMode,
    inputs: CandidateInputs,
    previous?: TemplateRecipe,
) {
    const reset = resetPatch(recipe, inputs);
    const before = inputs.project(inputs.current);
    const conflicts: string[] = [];
    let patch: TemplatePatch;

    if (mode === "delta") {
        const delta = deltaPatch(previous ?? recipe, recipe, inputs.current);

        patch = delta.patch;
        conflicts.push(...delta.conflicts);
        const after = inputs.project(applyPatch(inputs.current, patch));
        const kept = delta.removedTools.filter((name) => after.local.includes(name));

        if (kept.length > 0) {
            conflicts.push(`${kept.join(", ")} stays: this bot's own groups or defaults grant it.`);
        }
    } else {
        patch = mode === "reset" ? { ...reset.patch } : addPatch(reset.patch, inputs);
    }

    inputs.protect?.(patch);
    const linked = dropLinked(patch, inputs.linked);

    if (mode === "delta" && linked.length > 0) {
        conflicts.push(`Linked fields (${linked.join(", ")}) are shared with another agent file.`);
    }

    const next = applyPatch(inputs.current, patch);
    const after = inputs.project(next);

    return {
        patch,
        diff: projectionDiff(before, after),
        /** Stored entries, independent of the live catalog: an MCP outage still shows what a Save writes. */
        stored: {
            mcp: listDiff(inputs.current.mcp ?? [], next.mcp ?? []),
            excludeTools: listDiff(inputs.current.excludeTools ?? [], next.excludeTools ?? []),
        },
        conflicts,
        skipped: { ...reset.skipped, linked },
        grows: after.live,
        before,
        after,
    };
}

/** F5: a Save also projects onto the original chat, which may have its own narrower policy. */
export function originalSessionNotice(
    original: Projection,
    before: Projection,
    after: Projection,
    patch: TemplatePatch,
) {
    // A label-only or empty patch does not project onto the original chat.
    const gains = projectionDiff(original, Object.keys(patch).length > 0 ? after : original);

    return {
        differs: hasChanges(projectionDiff(original, before)),
        added: {
            local: gains.local.added,
            mcp: gains.mcp.added,
            live: gains.live.added,
            system: gains.system.filter(({ to }) => to === true).map(({ key }) => key),
        },
    };
}

function usesDefaultTools(recipe: TemplateRecipe | undefined) {
    return recipe?.tools === null && recipe.allTools !== true;
}

/** The editor's preview: what changes in the recipe itself. */
export function recipeChanges(before: TemplateRecipe | undefined, after: TemplateRecipe) {
    return {
        created: before === undefined,
        allTools: { from: before?.allTools === true, to: after.allTools === true },
        defaultTools: { from: usesDefaultTools(before), to: usesDefaultTools(after) },
        tools: listDiff(before?.tools ?? [], after.tools ?? []),
        toolGroups: listDiff(before?.toolGroups ?? [], after.toolGroups),
        excludeTools: listDiff(before?.excludeTools ?? [], after.excludeTools),
        mcp: listDiff(before?.mcp ?? [], after.mcp),
        skills: listDiff(before?.skills ?? [], after.skills ?? []),
        excludeSkills: listDiff(before?.excludeSkills ?? [], after.excludeSkills ?? []),
        system: SYSTEM_KEYS.filter(
            (key) => key !== "chatSearch" && before?.system[key] !== after.system[key],
        ).map((key) => ({ key, from: before?.system[key], to: after.system[key] })),
    };
}

export function templateSummary(id: string, recipe: TemplateRecipe) {
    return {
        id,
        label: recipe.label ?? id,
        description: recipe.description,
        recipe,
        grows: liveExpressions(
            recipe.tools === null ? undefined : { tools: recipe.tools },
            recipe.mcp,
            false,
            recipe.allTools,
        ),
    };
}

type TemplatesApp = Pick<NadiApp, "home" | "toolPolicies">;

/** `POST /api/tool-templates/seed`: create starter templates only when none exist. */
export async function seedTemplates(app: TemplatesApp) {
    let created = false;

    try {
        ({ created } = seedStarterTemplates(app.home));
    } catch {
        throw new HttpError(
            409,
            "Could not create starter templates at ~/.agents/nadi/tool-templates.yaml.",
        );
    }

    const current = readTemplates(app.home);

    if (current.legacy === true) {
        throw new HttpError(
            409,
            "Legacy tool templates already exist in ~/.agents/noid/tool-templates.yaml; move or copy it to ~/.agents/nadi/tool-templates.yaml.",
        );
    }

    if (current.file.state === "invalid") {
        throw new HttpError(409, current.file.reason);
    }

    if (!created && current.file.state !== "ok") {
        throw new HttpError(
            409,
            "Could not create starter templates at ~/.agents/nadi/tool-templates.yaml.",
        );
    }

    if (created) {
        await app.toolPolicies.syncTemplates();
    }

    return listTemplates(app);
}

/** `GET /api/tool-templates`. */
export async function listTemplates(app: TemplatesApp) {
    const { revision, file, legacy, templates } = readTemplates(app.home);
    const bots = await app.toolPolicies.templateBots(templates);

    return {
        revision,
        file,
        legacy: legacy === true,
        templates: [...templates].map(([id, recipe]) => ({
            ...templateSummary(id, recipe),
            bots: bots.get(id) ?? [],
        })),
    };
}

/** `POST /api/tool-templates/preview`: writes nothing; linked bots' access does not change. */
export async function previewTemplate(app: TemplatesApp, body: Record<string, unknown>) {
    const id = groupId(body.id);
    const { recipe, errors, notices } = parseRecipe(body.recipe);

    if (recipe === undefined) {
        return { id, errors, notices };
    }

    const bots = await app.toolPolicies.templateBots(new Map([[id, recipe]]));
    const { saved, ...impact } = await app.toolPolicies.templateImpact(id, recipe);

    return {
        id,
        recipe,
        errors: [],
        notices,
        ...impact,
        changes: recipeChanges(saved, recipe),
        grows: templateSummary(id, recipe).grows,
        bots: bots.get(id) ?? [],
    };
}

/**
 * `PUT` (recipe, optional `bots` to apply it to) or `DELETE` (no recipe) `/api/tool-templates/:id`, by file
 * revision. `outcomes` reports each checked bot: applied, stale or failed; the writes are not one transaction.
 */
export async function saveTemplate(
    app: TemplatesApp,
    user: User,
    id: string,
    body: Record<string, unknown>,
    remove: boolean,
) {
    let recipe: TemplateRecipe | null = null;
    const { file } = readTemplates(app.home);

    // The rollout seeds the file; the app never creates it.
    if (file.state !== "ok") {
        throw new HttpError(409, file.reason);
    }

    if (!remove) {
        const parsed = parseRecipe(body.recipe);

        if (parsed.recipe === undefined) {
            throw new HttpError(
                400,
                parsed.errors.map(({ field, message }) => `${field}: ${message}`).join(" "),
            );
        }

        recipe = parsed.recipe;
    }

    const outcomes = await app.toolPolicies.saveRecipe(user, groupId(id), body, recipe);

    return { ...(await listTemplates(app)), outcomes };
}
