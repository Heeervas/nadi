/**
 * Validated, generous-by-default tool, MCP, and skill selection for `bot_create`, plus `cloneFrom`,
 * inline approval gating (`autoApproveBotCreate`), and optional `classify` preview.
 *
 * - Enforces unscoped owner authority and canonical Host placement before any filesystem/skill probe.
 * - Expands built-in/custom groups and MCP subgroups once through live inventories and persists ONLY
 *   exact validated local tool names and exact `server:tool` MCP grants (so preview and saved grants match 1:1).
 * - Starts from a generous basic pack (`assistant` template or built-in basic groups) when `toolTemplate`
 *   and `cloneFrom` are omitted, and unions explicit `tools` / `mcp` on top.
 * - Read-only MCPs pass directly; write/side-effect MCPs, privileged templates/capabilities (`allTools`,
 *   `botSettings`, `sessionTools`, `desktop`), or explicit `confirm: true` require owner approval via an
 *   inline card unless overridden by Experimental `autoApproveBotCreate` (`"standard"` or `"full"`).
 *   `antigravity` and `background` run processes on Host and ask in every mode.
 * - Rejects blank template IDs, unknown templates/cloneFrom, unavailable recipe tools, disallowed tools,
 *   unknown MCP entries, and unverified skills loudly with zero silent fallback.
 * - `classify` in preview mode is strictly optional: degrades cleanly when unconfigured, refused, or incomplete.
 */
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import type { NadiApp } from "../../app.ts";
import type { BotCreateApprovalMode, User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { isMcpDeny, parseMcpEntries, toolMatcher } from "../mcp/grants.ts";
import { mcpSubgroupsForListing, type McpSubgroup } from "../mcp/subgroups.ts";
import { FOLDER_LIMITS, usableFolders } from "../skills/skill-folders.ts";
import { requireOwner } from "./owner.ts";
import {
    inlineSkillQuestion,
    neverRecommended,
    RECOMMEND_LIMITS,
    scoreCandidatesParallel,
    YES_NO_SKILLS,
    type ClassifyCandidate,
} from "./recommend.ts";
import { withSkillListing, type BotProfile } from "./bots.ts";
import { SYSTEM, type BotSystemCapabilities, type ToolSelection } from "../tools/policy-types.ts";
import {
    parseTemplatesSource,
    STARTER_TEMPLATES_YAML,
    readTemplates,
    type TemplateRecipe,
} from "../tools/tool-templates.ts";

export const BASIC_PACK_GROUPS = [
    "core-coding",
    "research-web",
    "delivery",
    "nadi-memory-tools",
    "nadi-tool-helpers",
    "reminders",
    "media",
    "nadi-chat-tools",
    "nadi-scheduling-tools",
] as const;

/** Picked by name beside the groups: team workers (quick helpers and linked sessions). */
export const BASIC_PACK_TOOLS = ["team"] as const;

/** The basic pack: its groups (or every default tool when none is installed), plus `team` when installed. */
function basicPackTools(
    groupMembers: ReadonlyMap<string, readonly string[]>,
    defaultEligibleTools: readonly string[],
    templateTools: ReadonlySet<string>,
): Set<string> {
    const picked = new Set(
        BASIC_PACK_GROUPS.flatMap((groupId) => [...(groupMembers.get(groupId) ?? [])]),
    );
    const base = picked.size === 0 ? new Set(defaultEligibleTools) : picked;

    for (const name of BASIC_PACK_TOOLS.filter((each) => templateTools.has(each))) {
        base.add(name);
    }

    return base;
}

const BASIC_PACK_SYSTEM: Partial<BotSystemCapabilities> = {
    mail: true,
    chatSearch: true,
    botSettings: false,
    sessionTools: false,
    desktop: false,
    sessionHistory: true,
    sessionHistoryPi: false,
};

/** Never suggested, but the owner may list them in a template: only the owner writes templates. */
const TEMPLATE_GRANTS = ["antigravity", "background", "classify", "skill_sort_dry_run", "team"];

/** They run processes on Host: only a Host bot gets them, and creating one with them asks the owner. */
export const HOST_ONLY_TOOLS: ReadonlySet<string> = new Set(["antigravity", "background"]);

export const PRIVILEGED_SYSTEM = [
    "intercomDirect",
    "botSettings",
    "sessionTools",
    "desktop",
] as const;
export type PrivilegedSystemKey = (typeof PRIVILEGED_SYSTEM)[number];

export type BotCreateSelectionInput = {
    name?: string;
    role: string;
    instructions?: string;
    kind?: "computer" | "host";
    folder?: string;
    cloneFrom?: string;
    toolTemplate?: string;
    tools?: string[];
    mcp?: string[];
    skills?: string[];
    confirm?: boolean;
};

export type ResolvedBotCreateSelection = {
    kind: "computer" | "host";
    folder?: string;
    clonedFrom?: string;
    selection: ToolSelection;
    /** Safe fallback selection stripping write MCPs and privileged capabilities (for `[Create read-only]` card choice). */
    readOnlySelection?: ToolSelection;
    templateTag: string;
    /** Template entries this bot cannot have: they no longer exist, or they only work on Host. */
    templateSkipped: string[];
    allTools: boolean;
    effectiveTools: string[];
    effectiveSystem: (keyof BotSystemCapabilities)[];
    privilegedSystem: PrivilegedSystemKey[];
    effectiveMcpRead: string[];
    effectiveMcpWrite: string[];
    effectiveSkills: string[] | "all" | { exclude: string[] };
    needsApproval: boolean;
    approvalMode: BotCreateApprovalMode;
    approvalReasons: string[];
    availableTemplates: { id: string; label: string; description: string; privileged: boolean }[];
    availableTools: string[];
    availableMcp: {
        id: string;
        label: string;
        viaHub: boolean;
        readCount: number;
        writeCount: number;
    }[];
    availableSkills?: { name: string; description: string }[];
};

export type BotCreatePreview = ResolvedBotCreateSelection & {
    classify:
        | {
              status: "answered";
              model: string;
              recommendedTemplates: string[];
              recommendedTools: string[];
              recommendedMcp: string[];
              recommendedSkills: string[];
          }
        | { status: "not-configured" }
        | { status: "degraded"; reason: string };
};

export function isPrivilegedRecipe(recipe: TemplateRecipe): boolean {
    return recipe.allTools === true || PRIVILEGED_SYSTEM.some((key) => recipe.system[key] === true);
}

function cleanList(values: readonly string[] | undefined, field: string): string[] | undefined {
    if (values === undefined) {
        return undefined;
    }

    const seen = new Set<string>();
    const out: string[] = [];

    for (const raw of values) {
        const item = raw.trim();

        if (item === "") {
            throw new HttpError(400, `${field} cannot contain empty entries.`);
        }

        if (!seen.has(item)) {
            seen.add(item);
            out.push(item);
        }
    }

    return out;
}

/** Resolve the exact directory to probe for skills, enforcing canonical Host placement before any filesystem access. */
function targetSkillCwd(
    app: NadiApp,
    kind: "computer" | "host",
    folder: string | undefined,
    nameOrRole: string,
): string {
    if (kind === "host") {
        return folder === undefined
            ? app.bots.checkHostFolder(app.defaultCwd)
            : app.bots.checkHostFolder(folder);
    }

    return app.bots.plannedComputerCwd(nameOrRole || "bot");
}

export async function discoverSkills(
    app: NadiApp,
    kind: "computer" | "host",
    probeCwd: string,
    botFolders: readonly string[] = [],
): Promise<{ name: string; description: string }[] | undefined> {
    const places = app.skillFolderPlaces();
    const extra = {
        bot: usableFolders([...botFolders], places, FOLDER_LIMITS.bot),
        global: usableFolders(app.config.skillFolders.folders, places, FOLDER_LIMITS.global),
    };
    const synthetic: BotProfile = {
        id: "preview",
        name: "preview",
        role: "",
        color: "slate",
        kind,
    };

    try {
        return await withSkillListing(app, synthetic, probeCwd, extra, async ({ skills }) => {
            const seen = new Map<string, string>();

            for (const skill of skills) {
                if (!seen.has(skill.name)) {
                    seen.set(skill.name, (skill.description ?? "").slice(0, 200));
                }
            }

            return [...seen.entries()]
                .sort(([a], [b]) => a.localeCompare(b, "en"))
                .map(([name, description]) => ({ name, description }));
        });
    } catch {
        return undefined;
    }
}

function applyToolDefaults(
    tools: Set<string>,
    eligible: ReadonlySet<string>,
    exclusions: readonly string[],
) {
    if (eligible.has(CODEMODE_TOOL_NAME)) {
        tools.add(CODEMODE_TOOL_NAME);
    }

    for (const excluded of exclusions) {
        tools.delete(excluded);
    }
}

function expandRecipe(
    recipe: TemplateRecipe,
    strict: boolean,
    eligibleTools: ReadonlySet<string>,
    defaultEligibleTools: readonly string[],
    groupMembers: ReadonlyMap<string, string[]>,
): { tools: Set<string>; system: Partial<BotSystemCapabilities>; allTools: boolean } {
    const tools = new Set<string>();

    if (recipe.allTools === true || recipe.tools === null) {
        for (const name of defaultEligibleTools) {
            tools.add(name);
        }
    }

    for (const groupId of recipe.toolGroups) {
        const members = groupMembers.get(groupId);

        if (members === undefined) {
            if (strict) {
                throw new HttpError(
                    400,
                    `Template references unknown or unavailable tool group "${groupId}".`,
                );
            }

            continue;
        }

        for (const name of members) {
            tools.add(name);
        }
    }

    for (const name of recipe.tools ?? []) {
        if (!eligibleTools.has(name)) {
            if (strict) {
                throw new HttpError(
                    400,
                    `Template references unavailable or disallowed tool "${name}".`,
                );
            }

            continue;
        }

        tools.add(name);
    }

    return {
        tools,
        allTools: recipe.allTools === true,
        system: recipe.system,
    };
}

export async function discoverMcpSubgroups(app: NadiApp): Promise<McpSubgroup[]> {
    if (!app.mcp.isEnabled()) {
        return [];
    }

    return mcpSubgroupsForListing(await app.mcp.list());
}

/**
 * Resolve MCP grant specs into exact validated `server:tool` keys split by read vs write access.
 * - `allowSubgroupShorthand`: true for direct `input.mcp` (`notes:read`, `mcphub/memory:full`),
 *   false for native stored grants from `cloneFrom` / `toolTemplate` (so `other-server:read` never escalates).
 * - Exact `server:tool` keys always win over `:read`/`:full` subgroup shorthand.
 * - Pre-compiles one matcher per native spec instead of recompiling per tool.
 */
export function resolveMcpGrants(
    specs: readonly string[],
    subgroups: readonly McpSubgroup[],
    strict: boolean,
    allowSubgroupShorthand: boolean,
): { read: string[]; write: string[]; all: string[] } {
    if (specs.length === 0) {
        return { read: [], write: [], all: [] };
    }

    const toolByKey = new Map<string, { server: string; name: string; access: "read" | "write" }>();

    for (const group of subgroups) {
        for (const tool of group.tools) {
            toolByKey.set(tool.key, { server: tool.server, name: tool.name, access: tool.access });
        }
    }

    const findSubgroup = (ref: string, suffix: string): McpSubgroup | undefined => {
        const lower = ref.toLowerCase();
        const byId = subgroups.find((group) => group.id.toLowerCase() === lower);

        if (byId !== undefined) {
            return byId;
        }

        const matches = subgroups.filter((group) => group.label.toLowerCase() === lower);

        if (matches.length > 1 && strict) {
            const choices = matches.map((group) => group.id + suffix).join(", ");

            throw new HttpError(400, `Ambiguous MCP subgroup "${ref}". Use one of: ${choices}.`);
        }

        return matches.length === 1 ? matches[0] : undefined;
    };

    const granted = new Set<string>();
    const denies: string[] = [];
    const availableSummary =
        subgroups
            .map((g) => `${g.id} (${g.readTools.length}r/${g.writeTools.length}w)`)
            .join(", ") || "(none)";

    for (const raw of specs) {
        if (isMcpDeny(raw)) {
            denies.push(raw);
            continue;
        }

        // Exact `server:tool` match always takes precedence over `:read`/`:full` subgroup shorthands.
        if (toolByKey.has(raw)) {
            granted.add(raw);
            continue;
        }

        if (allowSubgroupShorthand) {
            const suffixMatch = /^(.*):(read|full)$/i.exec(raw);
            const subgroupRef = suffixMatch ? suffixMatch[1]! : raw;
            const subgroupMode = suffixMatch
                ? (suffixMatch[2]!.toLowerCase() as "read" | "full")
                : "full";
            const matchedGroup = findSubgroup(subgroupRef, raw.slice(subgroupRef.length));

            if (matchedGroup !== undefined) {
                const keys =
                    subgroupMode === "read"
                        ? matchedGroup.readTools
                        : matchedGroup.tools.map((tool) => tool.key);

                if (keys.length === 0 && strict) {
                    throw new HttpError(
                        400,
                        `MCP subgroup "${raw}" has no matching ${subgroupMode} tools. Available MCP subgroups: ${availableSummary}.`,
                    );
                }

                for (const key of keys) {
                    granted.add(key);
                }

                continue;
            }
        }

        // Native grant syntax (`server`, `server:tool-glob`, `server:exact`), compiled once per spec.
        let parsed: string[];

        try {
            parsed = parseMcpEntries([raw]);
        } catch {
            if (strict) {
                throw new HttpError(
                    400,
                    `Unknown MCP entry "${raw}". Available MCP subgroups: ${availableSummary}.`,
                );
            }

            continue;
        }

        const [specServer, specGlob] = parsed[0]!.split(":");
        const matchTool = specGlob === undefined ? undefined : toolMatcher(specGlob);
        let matchedAny = false;

        for (const [key, meta] of toolByKey) {
            if (meta.server === specServer && (matchTool === undefined || matchTool(meta.name))) {
                granted.add(key);
                matchedAny = true;
            }
        }

        if (!matchedAny && strict) {
            throw new HttpError(
                400,
                `MCP grant "${raw}" matched no discovered tools. Available MCP subgroups: ${availableSummary}.`,
            );
        }
    }

    for (const deny of denies) {
        granted.delete(deny.slice(1));
    }

    const all = [...granted].sort();
    const read = all.filter((key) => toolByKey.get(key)?.access === "read");
    const write = all.filter((key) => toolByKey.get(key)?.access !== "read");

    return { read, write, all };
}

function creationTemplates(home: string, requested?: string) {
    const templatesFile = readTemplates(home);

    if (requested?.trim() === "assistant" && !templatesFile.templates.has("assistant")) {
        const assistant = parseTemplatesSource(STARTER_TEMPLATES_YAML).get("assistant");

        if (assistant && !isPrivilegedRecipe(assistant)) {
            templatesFile.templates.set("assistant", assistant);
        }
    }

    const availableTemplates = [...templatesFile.templates.entries()]
        .sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([id, recipe]) => ({
            id,
            label: recipe.label ?? id,
            description: recipe.description,
            privileged: isPrivilegedRecipe(recipe),
        }));

    return { templatesFile, availableTemplates };
}

/**
 * Resolve and strictly validate `cloneFrom`, `toolTemplate`, explicit `tools`, `mcp`, and `skills`
 * for `bot_create`. Persists only exact validated local tool names and exact `server:tool` MCP grants
 * so preview and saved grants match 1:1.
 */
export async function resolveBotCreateSelection(
    app: NadiApp,
    user: User,
    input: BotCreateSelectionInput,
): Promise<ResolvedBotCreateSelection> {
    requireOwner(user, "Only the owner makes bots.");

    if (user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner makes bots.");
    }

    // 1. Optional cloneFrom lookup.
    let cloned:
        | {
              name: string;
              kind: "computer" | "host";
              folder?: string;
              usesDefaults: boolean;
              tools: string[];
              system: BotSystemCapabilities;
              mcp: string[];
              skills?: string[];
              excludeSkills?: string[];
          }
        | undefined;

    if (input.cloneFrom !== undefined) {
        const needle = input.cloneFrom.trim();

        if (needle === "") {
            throw new HttpError(400, "cloneFrom cannot be blank.");
        }

        const bots = app.bots.list();
        const found = bots.find(
            ({ bot }) => bot.id === needle || bot.name.toLowerCase() === needle.toLowerCase(),
        );

        if (found === undefined) {
            const names = bots.map(({ bot }) => bot.name).join(", ") || "(none)";

            throw new HttpError(400, `Unknown cloneFrom bot "${needle}". Active bots: ${names}.`);
        }

        const snap = await app.toolPolicies.cloneSnapshot(user, found.conversationId);
        const sourceKind: "computer" | "host" = snap.bot.kind === "host" ? "host" : "computer";

        cloned = {
            name: snap.bot.name,
            kind: sourceKind,
            ...(sourceKind === "host"
                ? { folder: snap.bot.workspacePath ?? app.cwdOf(found.conversationId) }
                : {}),
            usesDefaults: snap.usesDefaults,
            tools: snap.tools,
            system: snap.system,
            mcp: snap.mcp,
            ...(snap.skills === undefined ? {} : { skills: snap.skills }),
            ...(snap.excludeSkills === undefined ? {} : { excludeSkills: snap.excludeSkills }),
        };
    }

    const kind: "computer" | "host" = input.kind ?? cloned?.kind ?? "computer";
    const folder = kind === "host" ? (input.folder ?? cloned?.folder) : undefined;
    const probeCwd = targetSkillCwd(
        app,
        kind,
        folder,
        input.name?.trim() || input.role.trim() || "bot",
    );

    const inventory = app.toolPolicies.localToolInventory();
    const eligibleTools = new Set(
        inventory.installedLocal.map((item) => item.name).filter((name) => !neverRecommended(name)),
    );
    const defaultEligibleTools = inventory.installedLocal
        .filter((item) => !item.optIn && !neverRecommended(item.name))
        .map((item) => item.name);
    const installed = new Set(
        inventory.installedLocal
            .map((item) => item.name)
            .filter((name) => kind === "host" || !HOST_ONLY_TOOLS.has(name)),
    );
    const templateTools = new Set([
        ...eligibleTools,
        ...TEMPLATE_GRANTS.filter((name) => installed.has(name)),
    ]);

    const groupMembers = new Map<string, string[]>(
        inventory.groups.map((group) => [
            group.id,
            group.tools
                .filter((tool) => tool.available && eligibleTools.has(tool.name))
                .map((tool) => tool.name),
        ]),
    );

    const { templatesFile, availableTemplates } = creationTemplates(app.home, input.toolTemplate);
    const mcpSubgroups = await discoverMcpSubgroups(app);

    let excludedTools: readonly string[] = [];
    let templateTag: string;
    let effectiveSet: Set<string>;
    let baseSystem: Partial<BotSystemCapabilities>;
    let hasAllTools = false;
    let clonedMcpSpecs: string[] = [];
    let recipeMcpSpecs: string[] = [];
    let templateSkipped: string[] = [];
    let recipeSkills: string[] | undefined;
    let recipeExcludeSkills: string[] | undefined;

    if (input.toolTemplate !== undefined) {
        const requestedTemplate = input.toolTemplate.trim();

        if (requestedTemplate === "") {
            throw new HttpError(400, "toolTemplate cannot be blank; omit it for the basic pack.");
        }

        if (templatesFile.file.state === "invalid") {
            throw new HttpError(
                400,
                `Cannot resolve toolTemplate "${requestedTemplate}": ${templatesFile.file.reason}`,
            );
        }

        const recipe = templatesFile.templates.get(requestedTemplate);

        if (recipe === undefined) {
            const ids = availableTemplates.map((item) => item.id).join(", ") || "(none)";

            throw new HttpError(
                400,
                `Unknown toolTemplate "${requestedTemplate}". Available templates: ${ids}.`,
            );
        }

        excludedTools = recipe.excludeTools;
        const usable = (name: string) =>
            installed.has(name) && (name !== "image" || templateTools.has(name));

        templateSkipped = [
            ...(recipe.tools ?? []).filter((name) => !usable(name)),
            ...recipe.mcp.filter(
                (spec) =>
                    !isMcpDeny(spec) &&
                    resolveMcpGrants([spec], mcpSubgroups, false, false).all.length === 0,
            ),
        ];
        const expanded = expandRecipe(
            { ...recipe, tools: recipe.tools?.filter(usable) ?? null },
            true,
            templateTools,
            defaultEligibleTools,
            groupMembers,
        );

        templateTag = cloned
            ? `${requestedTemplate} (cloned MCP/skills from ${cloned.name})`
            : requestedTemplate;
        effectiveSet = expanded.tools;
        baseSystem = expanded.system;
        hasAllTools = expanded.allTools;
        clonedMcpSpecs = [...(cloned?.mcp ?? [])];
        recipeMcpSpecs = [...recipe.mcp];
        recipeSkills = recipe.skills ? [...recipe.skills] : undefined;
        recipeExcludeSkills = recipe.excludeSkills ? [...recipe.excludeSkills] : undefined;
    } else if (cloned !== undefined) {
        templateTag = `clone:${cloned.name}`;
        effectiveSet = new Set(cloned.tools.filter((name) => eligibleTools.has(name)));
        hasAllTools = cloned.usesDefaults;

        if (hasAllTools && effectiveSet.size === 0) {
            for (const name of defaultEligibleTools) {
                effectiveSet.add(name);
            }
        }

        baseSystem = cloned.system;
        clonedMcpSpecs = [...cloned.mcp];
    } else {
        const assistant = templatesFile.templates.get("assistant");

        if (assistant !== undefined && !isPrivilegedRecipe(assistant)) {
            const expanded = expandRecipe(
                assistant,
                false,
                templateTools,
                defaultEligibleTools,
                groupMembers,
            );

            excludedTools = assistant.excludeTools;
            templateTag = "assistant";
            effectiveSet = expanded.tools;
            baseSystem = expanded.system;
            recipeMcpSpecs = [...assistant.mcp];
        } else {
            templateTag = "basic-pack";
            effectiveSet = basicPackTools(groupMembers, defaultEligibleTools, templateTools);
            baseSystem = { ...BASIC_PACK_SYSTEM };
        }
    }

    applyToolDefaults(effectiveSet, eligibleTools, excludedTools);

    // Desktop capability applies only to Computer bots (`resolveToolProjection` suppresses it on Host).
    if (kind === "host") {
        baseSystem = { ...baseSystem, desktop: false };
    }

    const extraTools = cleanList(input.tools, "tools");

    if (extraTools !== undefined) {
        const invalid = extraTools.filter((name) => !eligibleTools.has(name));

        if (invalid.length > 0) {
            throw new HttpError(
                400,
                `Invalid or disallowed tools for bot_create: ${invalid.join(", ")}. Eligible tools: ${[...eligibleTools].sort().join(", ")}.`,
            );
        }

        for (const name of extraTools) {
            effectiveSet.add(name);
        }
    }

    // Resolve cloned MCPs (non-strict), template MCPs (non-strict, skips are reported), and explicit MCPs (strict).
    const clonedMcp = resolveMcpGrants(clonedMcpSpecs, mcpSubgroups, false, false);
    const recipeMcp = resolveMcpGrants(recipeMcpSpecs, mcpSubgroups, false, false);
    const extraMcpSpecs = cleanList(input.mcp, "mcp") ?? [];
    const extraMcp = resolveMcpGrants(extraMcpSpecs, mcpSubgroups, true, true);
    const mergedMcpRead = [
        ...new Set([...clonedMcp.read, ...recipeMcp.read, ...extraMcp.read]),
    ].sort();
    const mergedMcpWrite = [
        ...new Set([...clonedMcp.write, ...recipeMcp.write, ...extraMcp.write]),
    ].sort();
    const mergedMcpAll = [...new Set([...mergedMcpRead, ...mergedMcpWrite])].sort();

    // Respect explicit denies in extraMcpSpecs over inherited grants.
    const extraDenies = new Set(extraMcpSpecs.filter(isMcpDeny).map((entry) => entry.slice(1)));
    const effectiveMcpRead = mergedMcpRead.filter((key) => !extraDenies.has(key));
    const effectiveMcpWrite = mergedMcpWrite.filter((key) => !extraDenies.has(key));
    const effectiveMcpAll = mergedMcpAll.filter((key) => !extraDenies.has(key));

    const effectiveTools = [...effectiveSet].sort();
    const defaultEligibleSet = new Set(defaultEligibleTools);
    // `defaultTools: true` cannot express opt-in tools; pin explicit `tools` if any opt-in tool is requested.
    const hasOptInTool = effectiveTools.some((name) => !defaultEligibleSet.has(name));
    const persistDefaultTools = hasAllTools && !hasOptInTool;
    const defaultExcludeTools = persistDefaultTools
        ? defaultEligibleTools.filter((name) => !effectiveSet.has(name))
        : [];
    const capabilityKeys = Object.keys(SYSTEM) as (keyof BotSystemCapabilities)[];
    const effectiveSystem = capabilityKeys.filter((key) => baseSystem[key] === true);

    const privilegedSystem = PRIVILEGED_SYSTEM.filter((key) => baseSystem[key] === true);
    const requestedSkills =
        input.skills !== undefined
            ? cleanList(input.skills, "skills")
            : (recipeSkills ?? cloned?.skills);
    const inheritedExcludeSkills =
        requestedSkills === undefined ? (recipeExcludeSkills ?? cloned?.excludeSkills) : undefined;
    const availableSkills = await discoverSkills(app, kind, probeCwd);

    if (requestedSkills !== undefined) {
        if (availableSkills === undefined) {
            throw new HttpError(
                503,
                "Cannot verify requested skills because the skill catalog is unavailable right now.",
            );
        }

        const known = new Set(availableSkills.map((item) => item.name));
        const unknown = requestedSkills.filter((name) => !known.has(name));

        if (unknown.length > 0) {
            throw new HttpError(
                400,
                `Unknown skills: ${unknown.join(", ")}. Only globally provisionable skills are available. For profile-local skill folders use request_capability with kind "skill-source". Available skills: ${availableSkills.map((item) => item.name).join(", ") || "(none)"}.`,
            );
        }
    }

    const skillSelectionFields =
        requestedSkills !== undefined
            ? { skills: requestedSkills }
            : inheritedExcludeSkills !== undefined
              ? { excludeSkills: inheritedExcludeSkills }
              : {};

    // Persist ONLY exact validated local tool names (or defaultTools + exact exclusions) and exact MCP keys.
    const selection: ToolSelection = {
        ...(persistDefaultTools
            ? {
                  defaultTools: true as const,
                  ...(defaultExcludeTools.length > 0 ? { excludeTools: defaultExcludeTools } : {}),
              }
            : { tools: effectiveTools }),
        system: baseSystem,
        ...(effectiveMcpAll.length > 0 ? { mcp: effectiveMcpAll } : {}),
        ...skillSelectionFields,
    };

    const hostTools = effectiveTools.filter((name) => HOST_ONLY_TOOLS.has(name));
    const isElevated = persistDefaultTools || privilegedSystem.length > 0 || hostTools.length > 0;
    const hasWriteMcp = effectiveMcpWrite.length > 0;
    const approvalMode = app.config.autoApproveBotCreate;
    const approvalReasons: string[] = [];

    if (hasWriteMcp) {
        approvalReasons.push(
            `Write/side-effect MCP tools (${effectiveMcpWrite.length}): ${effectiveMcpWrite.slice(0, 6).join(", ")}${effectiveMcpWrite.length > 6 ? "…" : ""}`,
        );
    }

    if (persistDefaultTools) {
        approvalReasons.push("Full/default-all tools mode (allTools)");
    }

    if (privilegedSystem.length > 0) {
        approvalReasons.push(`Privileged system capabilities: ${privilegedSystem.join(", ")}`);
    }

    if (hostTools.length > 0) {
        approvalReasons.push(`Runs processes on Host: ${hostTools.join(", ")}`);
    }

    if (input.confirm === true) {
        approvalReasons.push("Explicit confirmation requested");
    }

    // Host tools ask in every mode, "full" included (owner decision, 2026-12-08).
    const needsApproval =
        input.confirm === true ||
        hostTools.length > 0 ||
        (approvalMode !== "full" && isElevated) ||
        (approvalMode === "off" && hasWriteMcp);

    const readOnlySelection: ToolSelection | undefined =
        isElevated || hasWriteMcp
            ? {
                  tools: effectiveTools.filter((name) => !HOST_ONLY_TOOLS.has(name)),
                  system: {
                      mail: baseSystem.mail === true,
                      chatSearch: baseSystem.chatSearch === true,
                      botSettings: false,
                      sessionTools: false,
                      desktop: false,
                  },
                  ...(effectiveMcpRead.length > 0 ? { mcp: effectiveMcpRead } : {}),
                  ...skillSelectionFields,
              }
            : undefined;

    return {
        kind,
        ...(folder === undefined ? {} : { folder }),
        ...(cloned === undefined ? {} : { clonedFrom: cloned.name }),
        selection,
        ...(readOnlySelection === undefined ? {} : { readOnlySelection }),
        templateTag,
        templateSkipped,
        allTools: persistDefaultTools,
        effectiveTools,
        effectiveSystem,
        privilegedSystem,
        effectiveMcpRead,
        effectiveMcpWrite,
        effectiveSkills:
            requestedSkills !== undefined
                ? requestedSkills
                : inheritedExcludeSkills !== undefined
                  ? { exclude: inheritedExcludeSkills }
                  : "all",
        needsApproval,
        approvalMode,
        approvalReasons,
        availableTemplates,
        availableTools: [...eligibleTools].sort(),
        availableMcp: mcpSubgroups.map((g) => ({
            id: g.id,
            label: g.label,
            viaHub: g.viaHub,
            readCount: g.readTools.length,
            writeCount: g.writeTools.length,
        })),
        ...(availableSkills === undefined ? {} : { availableSkills }),
    };
}

/**
 * Preview verified candidates for `bot_create` without provisioning a bot.
 * Reuses `recommend.ts`'s parallel-batched classifier (chunks of 50 in parallel, zero 50-item truncation)
 * over ALL templates, skills, and MCP subgroups; strictly optional when `classifyModel` is absent.
 */
export async function previewBotCreate(
    app: NadiApp,
    user: User,
    input: BotCreateSelectionInput,
    signal?: AbortSignal,
): Promise<BotCreatePreview> {
    const resolved = await resolveBotCreateSelection(app, user, input);
    const model = app.config.functionModels.classifyModel;

    if (model === undefined || model.trim() === "") {
        return { ...resolved, classify: { status: "not-configured" } };
    }

    try {
        const subject = {
            name: (input.name ?? "").trim(),
            description: input.role.trim(),
            kind: resolved.kind,
            instructions: (input.instructions ?? "").trim().slice(0, 2_000),
        };
        const templateCandidates: ClassifyCandidate[] = resolved.availableTemplates
            .filter((t) => !t.privileged)
            .map((tpl) => ({
                id: tpl.id,
                state: { label: tpl.label, description: tpl.description },
            }));
        const skillCandidates: ClassifyCandidate[] = (resolved.availableSkills ?? []).map((s) => ({
            id: s.name,
            state: { description: s.description },
        }));
        const mcpCandidates: ClassifyCandidate[] = resolved.availableMcp.map((g) => ({
            id: g.id,
            state: {
                label: g.label,
                viaHub: g.viaHub,
                readTools: g.readCount,
                writeTools: g.writeCount,
            },
        }));

        const skillDescriptions = new Map(
            (resolved.availableSkills ?? []).map((s) => [s.name, s.description]),
        );
        const opts = { concurrency: RECOMMEND_LIMITS.parallelChunks, signal };
        const [tplScores, skillScores, mcpScores] = await Promise.all([
            scoreCandidatesParallel(
                app,
                model,
                subject,
                "templates",
                templateCandidates,
                (id) =>
                    `Is tool template "${id}" a strong fit for this bot? Prefer generous capability (lax over restrictive) over starvation.`,
                opts,
            ),
            scoreCandidatesParallel(
                app,
                model,
                subject,
                "skills",
                skillCandidates,
                (id) => inlineSkillQuestion(id, skillDescriptions.get(id) ?? ""),
                { ...opts, criteria: YES_NO_SKILLS },
            ),
            scoreCandidatesParallel(
                app,
                model,
                subject,
                "mcpSubgroups",
                mcpCandidates,
                (id) =>
                    `Would this bot benefit from the MCP subgroup "${id}" in its normal work? Prefer including relevant read-capable MCPs (lax over restrictive).`,
                opts,
            ),
        ]);

        for (const res of [tplScores, skillScores, mcpScores]) {
            if (!(res instanceof Map)) {
                return {
                    ...resolved,
                    classify: {
                        status: "degraded",
                        reason:
                            res === "refused" ? "incomplete or refused classifier answers" : res,
                    },
                };
            }
        }

        const pickFrom = (scores: Map<string, number>, bar: number, cap: number) =>
            [...scores.entries()]
                .filter(([, p]) => p >= bar)
                .sort(([left, a], [right, b]) => b - a || left.localeCompare(right, "en"))
                .slice(0, cap)
                .map(([id]) => id);

        return {
            ...resolved,
            classify: {
                status: "answered",
                model,
                recommendedTemplates: pickFrom(
                    tplScores as Map<string, number>,
                    RECOMMEND_LIMITS.bar,
                    4,
                ),
                recommendedTools: resolved.effectiveTools,
                recommendedMcp: pickFrom(
                    mcpScores as Map<string, number>,
                    RECOMMEND_LIMITS.bar,
                    12,
                ),
                recommendedSkills: pickFrom(
                    skillScores as Map<string, number>,
                    RECOMMEND_LIMITS.skillsBar,
                    40,
                ),
            },
        };
    } catch (error) {
        return {
            ...resolved,
            classify: {
                status: "degraded",
                reason: error instanceof Error ? error.message : String(error),
            },
        };
    }
}

export function formatSelectionSummary(resolved: ResolvedBotCreateSelection): string {
    const toolsText = resolved.allTools
        ? `all default working tools (${resolved.effectiveTools.length} installed)`
        : resolved.effectiveTools.length > 0
          ? resolved.effectiveTools.join(", ")
          : "(none)";
    const sysText =
        resolved.effectiveSystem.length > 0 ? resolved.effectiveSystem.join(", ") : "(none)";
    const mcpParts: string[] = [];

    if (resolved.effectiveMcpRead.length > 0) {
        mcpParts.push(
            `read (${resolved.effectiveMcpRead.length}): ${resolved.effectiveMcpRead.join(", ")}`,
        );
    }

    if (resolved.effectiveMcpWrite.length > 0) {
        mcpParts.push(
            `write (${resolved.effectiveMcpWrite.length}): ${resolved.effectiveMcpWrite.join(", ")}`,
        );
    }

    const skillsText =
        resolved.effectiveSkills === "all"
            ? "all available"
            : Array.isArray(resolved.effectiveSkills)
              ? resolved.effectiveSkills.length > 0
                  ? resolved.effectiveSkills.join(", ")
                  : "(none)"
              : `all except: ${resolved.effectiveSkills.exclude.join(", ") || "(none)"}`;

    return [
        `Template base: ${resolved.templateTag}`,
        ...(resolved.templateSkipped.length > 0
            ? [
                  `Skipped from the template (unavailable or ineligible): ${resolved.templateSkipped.join(", ")}`,
              ]
            : []),
        `Effective tools (${resolved.effectiveTools.length}): ${toolsText}`,
        `MCP tools: ${mcpParts.length > 0 ? mcpParts.join(" | ") : "(none)"}`,
        `System capabilities: ${sysText}`,
        `Effective skills: ${skillsText}`,
    ].join("\n");
}
