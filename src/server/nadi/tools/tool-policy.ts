/** A bot's file and owner tool choices, projected into Pi Durable and checked again at tool dispatch. */
import {
    BOT_TRIAL_ISOLATION,
    SAFE_TRIAL_TOOLS,
    TOOL_EXTENSION_MAP,
} from "../../extensions/nadi-evals/trial-policy.ts";
import {
    PROGRAM_EXTENSION,
    programAccess,
    programReader,
    checkRead,
    automatedWake,
    programTools,
} from "../../triggers/program-access.ts";
import { inheritTrialBudget } from "../../extensions/nadi-evals/trial-worker.ts";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
    AgentDoc,
    defineExtension,
    GenerationTask,
    hook,
    LiveDoc,
    wrapTool,
    ToolTask,
    type CommitPublication,
    type HookApi,
    type ToolExecutionApi,
    type ToolRegistration,
    type Agent,
    type AgentState,
    type ConversationId,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import type { NadiApp } from "../../app.ts";
import {
    BotPoliciesDoc,
    type SessionMeta,
    SessionsDoc,
    SubagentsDoc,
    TurnGrantsDoc,
    type TurnGrantState,
    McpCatalogDoc,
    McpServersDoc,
    WorkGrantsDoc,
    type WorkGrantState,
} from "../../storage/docs.ts";
import { CAPABILITY_REQUEST_TOOL, type ResolvedCapabilityGrant } from "./capability-request.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import { BUILT_IN_TOOLS } from "../../extension-runtime/reload.ts";
import type { User } from "../../runtime/config.ts";
import type { BotProfile } from "../bots/bots.ts";
import { DelegationsDoc } from "../bots/coordination/delegations.ts";
import { forkDelegates, ownerOf, ownerProfileStart, requireOwner } from "../bots/owner.ts";
import {
    type AgentFile,
    agentFilePolicy,
    agentFileFolder,
    agentTemplateBinding,
    agentFrontmatter,
    checkAgentFileFolder,
    parseDelegates,
} from "../agent-files/agent-files.ts";
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync } from "node:fs";
import { dirname, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
    agentFileRevision,
    checkAgentFilePermissions,
    compareAndReplaceAgentFile,
    previewAgentFileEdit,
    editAgentFile,
    NADI_SAVE,
    readAgentFileForEdit,
    type FilePatch,
} from "../agent-files/agent-file-edit.ts";
import {
    botExtensionCatalogue,
    EXPLICIT_ONLY_TOOLS,
    generatedGroups,
    groupCatalogue,
    groupId,
    isPluginSelector,
    localRecommendations,
    localRows,
    MAX_EXPANDED_TOOLS,
    parseGroupList,
    parseLocalTools,
    parseToolsField,
    renameSavedGroups,
    snapshotGroups,
    usesGroups,
    type LocalToolSelection,
    type ToolProvenance,
} from "./tool-groups.ts";
import {
    computerBotSlug,
    freshProfileCwd,
    noticeComputerFallback,
} from "../bots/bot-workspaces.ts";
import { namedWorker } from "../bots/coordination/worker-context.ts";
import {
    delegateCovers,
    NO_WORKER_MCP,
    permits,
    profileExclusions,
    TEAM_TOOL,
    WORKER_COMPOSITION,
    workerAllows,
    workerMcp,
    workerMcpSelection,
} from "./worker-policy.ts";
import {
    COMPUTER_MAINTENANCE_EXTENSION,
    COMPUTER_MAINTENANCE_TOOL,
} from "../computer/computer-maintenance.ts";
import { SESSION_TOOLS_EXTENSION } from "../../sessions/runs/session-tools.ts";
import { isLocalToolName } from "../../runtime/selection-list.ts";
import { fitsSkillList, skillCategoryRoots, type SkillList } from "../skills/skills.ts";
import { folderCovered } from "../skills/skill-folders.ts";
import {
    intersectSkills,
    parseSkillsField,
    requestedSkills,
    skillSelection,
    skillSettingsView,
    type SkillFields,
} from "../skills/skill-policy.ts";
import { deniesMcpTool, matchMcpGrants, parseMcpEntries } from "../mcp/grants.ts";
import { createMcpToolName } from "@earendil-works/pi-mcp";
import {
    detachBinding,
    followRecipes,
    inheritedSelection,
    linkedPatchKeys,
    liveExpressions,
    originalSessionNotice,
    projectionDiff,
    readTemplates,
    readTemplateMode,
    templateCandidate,
    writeTemplate,
    type CandidateMode,
    type Projection,
    type TemplatePatch,
    type TemplateBinding,
    type TemplateRecipe,
} from "./tool-templates.ts";
import {
    DELEGATION_TOOLS,
    SESSION_DISPATCH_TOOLS,
    MAIN_TOOLS,
    allSystemOff,
    parseSystemField,
    SYSTEM,
    type BotSystemCapabilities,
    type BotToolPolicy,
    type NamedToolSelection,
    type ToolSelection,
} from "./policy-types.ts";
import { mayStillDelegate } from "../bots/coordination/delegations.ts";
import { isLinkedWorker, workIsLive, workOpen, type WorkKey } from "./origin-escalation.ts";
import { CHAT_SEARCH_EXTENSION, CHAT_SEARCH_TOOL } from "../context/chat-search.ts";
import { SAMSKARA_TOOL_NAMES } from "../context/samskara-tools.ts";
import { decideCapability, isPrivateOwnerChat } from "./turn-origin.ts";
import type { McpManager } from "../mcp/manager.ts";
import { MCP_FILE } from "../mcp/config.ts";
import { accessClassifierForServer, mcpSubgroupsForListing } from "../mcp/subgroups.ts";
import { mcpExtensionName, mcpToolName } from "../mcp/tools.ts";
import {
    functionModelsForBot,
    type VisionMode,
    VISION_EXTENSION,
    VISION_TOOL,
} from "../function-models/function-models.ts";

export function hasDelegates(list: ToolSelection["delegates"]) {
    return list === "all" || (list?.length ?? 0) > 0;
}

/** Unified stored `delegates` policy: file bots use `file.delegates`; UI non-file bots use `override.delegates`. */
export function storedDelegates(
    bot: BotProfile | undefined,
    policy: BotToolPolicy | undefined,
): ToolSelection["delegates"] {
    if (bot === undefined || bot.main === true) {
        return undefined;
    }

    return bot.file === undefined ? policy?.override?.delegates : policy?.file?.delegates;
}

const IMAGE_EXTENSION = "noid-image";

const botExtensions = new Set([
    PROGRAM_EXTENSION,
    IMAGE_EXTENSION,
    "noid-bot-mail",
    "noid-overseer",
    "noid-delegations",
    "noid-bot-settings",
    "noid-sessions",
    "noid-desktop",
    COMPUTER_MAINTENANCE_EXTENSION,
    "noid-evals",
    "noid-evals-trial",
    BOT_TRIAL_ISOLATION,
]);
const OPT_IN_LOCAL_TOOLS: ReadonlySet<string> = new Set([
    "image",
    "background",
    "antigravity",
    "samsk_context",
    "samsk_search",
    "samsk_get",
    "samsk_health",
    "samsk_add",
    "samsk_update",
]);
const capabilities = Object.keys(SYSTEM) as (keyof typeof SYSTEM)[];
const systemTools = new Set(Object.values(SYSTEM).flat());
const isWorkingTool = (name: string) => !systemTools.has(name) && !mcpToolName(name);

/** A tool a system capability (Bot mail, Session tools, …) brings: never a tool pick, so Recommend never adds one. */
export function isSystemTool(name: string): boolean {
    return systemTools.has(name);
}

const permissionLabels: Record<keyof typeof SYSTEM, string> = {
    mail: "Bot mail",
    intercomDirect: "Direct intercom",
    chatSearch: "Chat search",
    botSettings: "Bot settings",
    sessionTools: "Session tools",
    sessionHistory: "Session history",
    sessionHistoryPi: "Other Pi sessions",
    desktop: "Desktop",
};

const permissionRecommendations = () =>
    capabilities
        .filter((key) => key !== "chatSearch")
        .map((key) => ({
            id: `permission:${key}`,
            kind: "permission" as const,
            label: permissionLabels[key],
            description: "Toggle this permission separately from local tools.",
            members: [
                {
                    type: "system" as const,
                    key,
                    tools: SYSTEM[key].filter((name) => !MAIN_TOOLS.includes(name)),
                },
            ],
            source: { type: "system-policy" as const },
        }));

const context = BACKGROUND_CONTEXT;

const GUARD = "noid-tool-policy";

export { GUARD as TOOL_POLICY_GUARD };

// The Host-only pilot gives no arbitrary local/drop-in tool a new Host execution path.
const hostTools: ReadonlySet<string> = new Set([
    "read",
    "find",
    "grep",
    "ls",
    "transcribe",
    "artifact",
    "write",
    "edit",
    "bash",
    "background",
    "antigravity",
    "session_start",
    "subagent",
    "write_dotenv",
    "set_env",
]);
const unchangedHostTools = new Set([
    "image", // Paid requests use the same grant and spend checks on Host and Computer.
    "browser",
    "codemode",
    "tool_search",
    "schedule",
    "routine",
    // After the main bot moves to Host, routines, bot mail and delegations can invoke gate under
    // isPrivateOwnerAutomationTurn; gate does not require a separate Host development grant.
    "gate",
    "webhook",
    "memory",
    "team",
    "ask",
    "request_secret",
    "list_secrets",
    "report_feedback",
    "classify",
    "skill_sort_dry_run",
    "eval_list",
    "eval_get",
    "eval_draft",
    "eval_run",
    "eval_report",
    "external_history_search",
    "external_history_read",
    "samsk_context",
    "samsk_search",
    "samsk_get",
    "samsk_health",
    "samsk_add",
    "samsk_update",
    "watch_pr",
    "session_title",
    CAPABILITY_REQUEST_TOOL,
]);
/** A subagent of a bot's chat keeps `request_capability` when its caller and its spawn's list both have it. */
const botWorker = (worker: boolean | undefined, origin: { bot?: unknown } | undefined) =>
    worker === true && origin?.bot !== undefined;
const EVAL_CHILD_OMIT_TOOLS = ["subagent", "eval_mcp", CAPABILITY_REQUEST_TOOL];
const MINIMAL_EXTENSIONS = new Set([
    "coding-tools",
    "pocket-subagents",
    "pocket-codemode",
    "noid-codemode-budget",
    "noid-vision",
    "noid-classify",
    "noid-evals-trial",
]);

function evalChildExtensions(
    selection: AgentState["extensions"],
    omit: readonly string[],
    bot: boolean,
) {
    if (!Array.isArray(selection)) {
        return [];
    }

    const names = selection.filter((name) => !omit.includes(name));

    if (!bot) {
        return names;
    }

    const paired = names.includes("pocket-codemode") && names.includes("noid-codemode-budget");

    return names.filter(
        (name) =>
            MINIMAL_EXTENSIONS.has(name) &&
            (paired || (name !== "pocket-codemode" && name !== "noid-codemode-budget")),
    );
}

const HOST_OWNER_REQUIRED =
    "Host development requires an eligible private owner turn and a live Host development grant.";

function hostMaintenanceTool(name: string, bot?: BotProfile): boolean {
    return name === COMPUTER_MAINTENANCE_TOOL && bot?.main === true && bot.kind === "host";
}

export function isBotOnlyExtension(name: string): boolean {
    return botExtensions.has(name) || mcpExtensionName(name);
}

function validateStoredList(value: unknown, parse: (value: unknown) => string[]): void {
    if (value === undefined) {
        return;
    }

    if (!Array.isArray(value)) {
        throw new Error("Stored selections must be arrays");
    }

    parse(value);
}

function isNonArrayObject(value: unknown): value is object {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validFreshFlags(policy: BotToolPolicy): boolean {
    return (
        (policy.independentSystem === undefined || policy.independentSystem === true) &&
        (policy.fileSettings === undefined || typeof policy.fileSettings === "boolean") &&
        (policy.reloadedFromFile === undefined || policy.reloadedFromFile === true) &&
        policy.followLocalFile === undefined
    );
}

/** A fresh chat stores exactly one frozen selection, even if it uses the default working tools. */
export function isFreshToolPolicy(value: unknown): boolean {
    if (!isNonArrayObject(value)) {
        return false;
    }

    const policy = value as BotToolPolicy;
    const { file, override } = policy;
    const selection = override ?? file;

    if (!validFreshFlags(policy)) {
        return false;
    }

    if ((file === undefined) === (override === undefined) || !isNonArrayObject(selection)) {
        return false;
    }

    try {
        if (usesGroups(selection) || policy.projectedTools !== undefined) {
            return false;
        }

        if (selection.defaultTools !== undefined && selection.defaultTools !== true) {
            return false;
        }

        if (selection.defaultTools === true) {
            if (selection.tools !== undefined || selection.toolGroups !== undefined) {
                return false;
            }

            validateStoredList(selection.excludeTools, (list) =>
                parseToolsField(list, "excludeTools"),
            );
        } else {
            validateStoredList(selection.tools, validateFrozenTools);
        }

        validateStoredList(selection.skills, parseSkillsField);
        validateStoredList(selection.excludeSkills, parseSkillsField);
        validateStoredList(selection.preloadSkills, parseSkillsField);
        validateStoredList(selection.mcp, parseMcpEntries);
        validateStoredList(selection.codemodeTools, parseToolsField);

        return parseSystemField(selection.system).botSettings === false;
    } catch {
        return false;
    }
}

function validateFrozenTools(value: unknown) {
    if (
        !Array.isArray(value) ||
        value.length > MAX_EXPANDED_TOOLS ||
        !value.every(isLocalToolName)
    ) {
        throw new Error("Invalid frozen tools");
    }

    return value;
}

function localSource(policy: BotToolPolicy) {
    return policy.override !== undefined && !policy.followLocalFile ? "override" : "file";
}

function localSelection(policy: BotToolPolicy): LocalToolSelection | undefined {
    return localSource(policy) === "override" ? policy.override : policy.file;
}

function concreteTools(policy: BotToolPolicy): string[] | undefined {
    const selected = localSelection(policy);

    // A raw group selection must never turn into defaults on a dispatch/read path.
    return usesGroups(selected) ? (policy.projectedTools ?? []) : selected?.tools;
}

function autoVision(
    app: NadiApp,
    bot: BotProfile,
    policy: BotToolPolicy,
    tools: AgentState["tools"],
) {
    return (
        visionEligible(policy, tools) && functionModelsForBot(app, bot).visionMode === "on-demand"
    );
}

function visionEligible(policy: BotToolPolicy, tools: AgentState["tools"]) {
    return (
        permits(tools, "read") &&
        !localSelection(policy)?.excludeTools?.includes(VISION_TOOL) &&
        !policy.localOrigins?.some(([name, via]) => name === VISION_TOOL && via === "excluded")
    );
}

function withoutBotExtensions(
    selection: AgentState["extensions"],
    omit: readonly string[],
): AgentState["extensions"] {
    const keep = (name: string) => !isBotOnlyExtension(name) && !omit.includes(name);

    if (Array.isArray(selection)) {
        return [...new Set([GUARD, ...selection.filter(keep)])];
    }

    return {
        add: selection?.add?.filter(keep) ?? [],
        remove: [
            ...new Set([...(selection?.remove ?? []).filter((name) => name !== GUARD), ...omit]),
        ],
    };
}

function cloneSelection<T extends AgentState["extensions"] | AgentState["modelTools"]>(
    selection: T,
): T {
    return selection === undefined ? selection : (copyJson(selection) as T);
}

function selectTools(state: AgentState, names: string[], enabled: boolean) {
    const selection = state.tools;
    const except = (current: string[]) => current.filter((name) => !names.includes(name));

    if (Array.isArray(selection)) {
        state.tools = [...except(selection), ...(enabled ? names : [])];
    } else {
        state.tools = { remove: [...except(selection?.remove ?? []), ...(enabled ? [] : names)] };
    }
}

function addBotExtension(state: AgentState, name: string) {
    const extensions = state.extensions;

    if (Array.isArray(extensions)) {
        if (!extensions.includes(name)) {
            state.extensions = [...extensions, name];
        }
    } else if (!extensions?.add?.includes(name) && !extensions?.remove?.includes(name)) {
        state.extensions = { ...extensions, add: [...(extensions?.add ?? []), name] };
    }
}

/** Older all-except tool lists do not know to exclude a newly installed paid tool. */
function projectImageExtension(state: AgentState) {
    if (Array.isArray(state.tools) && state.tools.includes("image")) {
        addBotExtension(state, IMAGE_EXTENSION);
    }
}

function projectDelegationTools(state: AgentState, enabled: boolean) {
    if (enabled) {
        addBotExtension(state, "noid-delegations");
    }

    if (DELEGATION_TOOLS.some((name) => permits(state.tools, name) !== enabled)) {
        selectTools(state, DELEGATION_TOOLS, enabled);
    }
}

function saveDelegates(file: ToolSelection | undefined, delegates: ToolSelection["delegates"]) {
    if (file === undefined) {
        return;
    }

    if (delegates === undefined) {
        delete file.delegates;
    } else {
        file.delegates = delegates;
    }
}

function systemSelection(names: string[], main: boolean) {
    return names.filter((name) => main || !MAIN_TOOLS.includes(name));
}

function availableCapability(group: keyof typeof SYSTEM, bot: BotProfile, derived: boolean) {
    return !derived && (group !== "desktop" || bot.kind === "computer");
}

function capabilityOf(policy: BotToolPolicy | undefined, group: keyof typeof SYSTEM) {
    return policy?.override?.system?.[group] ?? policy?.file?.system?.[group];
}

const SESSION_READ = "session_read";

/**
 * Whether a chat lacks the reader: its grant, its extension, or a place in an exact model tool list. A removal from
 * direct tools is Codemode placement (`projectCodemode`): permitted but not exposed, which startup leaves alone.
 */
function lacksHistory(state: AgentState | undefined) {
    return (
        state !== undefined &&
        (!permits(state.tools, SESSION_READ) ||
            !selectsExtension(state, SESSION_TOOLS_EXTENSION) ||
            (Array.isArray(state.modelTools) && !state.modelTools.includes(SESSION_READ)))
    );
}

/** Whether the chat's policy (a fork's: its bot's) keeps `session_read` for Codemode. */
function keptForCodemode(app: NadiApp, id: ConversationId, policies: Policies | undefined) {
    const meta = app.sessionCatalogue()[String(id)];
    const origin = app.bots.toolOrigin(id);
    const stored = meta && policies && storedDeclarationPolicy(meta, String(id), policies);
    const policy = stored ?? (origin && policyFor(origin, policies));

    return codemodeOf(policy)?.includes(SESSION_READ) === true;
}

/** Grant the reader; a direct tool unless the chat keeps it for Codemode, or already does. */
function exposeHistory(app: NadiApp, state: AgentState, codemodeOnly: boolean) {
    selectTools(state, [SESSION_READ], true);

    if (!Array.isArray(state.extensions) && state.extensions?.remove !== undefined) {
        state.extensions.remove = state.extensions.remove.filter(
            (name) => name !== SESSION_TOOLS_EXTENSION,
        );
    }

    addBotExtension(state, SESSION_TOOLS_EXTENSION);

    if (Array.isArray(state.modelTools)) {
        if (!state.modelTools.includes(SESSION_READ)) {
            state.modelTools.push(SESSION_READ);
        }
    } else if (codemodeOnly) {
        updateModelRemovals(state, [], localCodemodeRemovals(app, state, [SESSION_READ]));
    }
}

/** The policy with Session history off (when `off`): what session_read's old modes were admitted under. */
function historyOff(policy: BotToolPolicy, off: boolean): BotToolPolicy {
    if (!off) {
        return policy;
    }

    const where = policy.override === undefined ? "file" : "override";
    const selection = policy[where] ?? {};

    return {
        ...policy,
        [where]: { ...selection, system: { ...selection.system, sessionHistory: false } },
    };
}

function historyDefault(group: keyof typeof SYSTEM, policy: BotToolPolicy, sessionTools: boolean) {
    // Key by key, as `capabilityOf`: an override that sets one key keeps the file's others.
    if (allSystemOff({ ...policy.file?.system, ...policy.override?.system })) {
        return false;
    }

    return group === "sessionHistory" ? true : sessionTools;
}

function capabilitySelection(
    group: keyof typeof SYSTEM,
    bot: BotProfile,
    policy: BotToolPolicy,
    legacy: boolean,
    tools?: string[],
    delegation = false,
) {
    const choice = capabilityOf(policy, group);
    const legacyFile = legacy && policy.override === undefined;
    const history = group === "sessionHistory" || group === "sessionHistoryPi";
    // What Session tools resolve to by the same rules below; the history keys follow it.
    const sessionTools =
        capabilityOf(policy, "sessionTools") ?? (!legacy || (legacyFile && tools === undefined));
    const enabled: boolean =
        choice ??
        (history
            ? historyDefault(group, policy, sessionTools)
            : group !== "intercomDirect" &&
              (!legacy || (legacyFile && (group === "mail" || tools === undefined))));
    const names = systemSelection(SYSTEM[group], bot.main === true).filter(
        (name) => delegation || !DELEGATION_TOOLS.includes(name),
    );

    return {
        enabled,
        names: enabled
            ? names
            : names.filter((name) => choice !== false && legacyFile && tools?.includes(name)),
    };
}

function mailCapability(bot: BotProfile, policy: BotToolPolicy, fresh: boolean) {
    const legacy = fresh && policy.independentSystem !== true;

    return capabilitySelection("mail", bot, policy, legacy, concreteTools(policy)).enabled;
}

const OPT_IN_AUTOMATION_TOOLS = ["gate", "routine", "webhook"] as const;

function defaultOptIns(main: boolean) {
    return main ? OPT_IN_LOCAL_TOOLS : [...OPT_IN_AUTOMATION_TOOLS, ...OPT_IN_LOCAL_TOOLS];
}

function templateToolName(name: string) {
    // Owner-facing Evals tools are in installedLocal; the trial's MCP bridge never is a pick.
    return isLocalToolName(name) && name !== "eval_mcp" && name !== COMPUTER_MAINTENANCE_TOOL;
}

function allTemplateTools(installed: ReadonlySet<string>) {
    return [...installed].filter(templateToolName).sort();
}

function resolveToolProjection(
    bot: BotProfile,
    policy: BotToolPolicy,
    derived = false,
    legacyFresh = false,
    delegation = false,
) {
    const tools = concreteTools(policy);
    const working = tools?.filter(isWorkingTool);
    const system = {} as BotSystemCapabilities;
    const on: string[] = [];
    const legacy = legacyFresh && policy.independentSystem !== true;

    for (const group of capabilities) {
        system[group] = false;

        if (availableCapability(group, bot, derived)) {
            const { enabled, names } = capabilitySelection(
                group,
                bot,
                policy,
                legacy,
                tools,
                delegation,
            );

            system[group] = enabled;
            on.push(...names);
        }
    }

    const selectedLocal = localSelection(policy);
    const defaultExcluded =
        selectedLocal?.defaultTools === true
            ? (selectedLocal.excludeTools ?? []).filter(isWorkingTool)
            : [];
    const filter =
        working === undefined
            ? {
                  remove: [
                      ...new Set([
                          ...[...systemTools].filter((name) => !on.includes(name)),
                          ...defaultOptIns(bot.main === true),
                          ...defaultExcluded,
                      ]),
                  ],
              }
            : [...working, ...on];

    return { working, system, filter };
}

const mcpOf = (policy: BotToolPolicy | undefined) => policy?.override?.mcp ?? policy?.file?.mcp;
const codemodeOf = (policy: BotToolPolicy | undefined) =>
    policy?.override?.codemodeTools ?? policy?.file?.codemodeTools;
const notMcpTool = (name: string) => !mcpToolName(name);
const notMcpExtension = (name: string) => !mcpExtensionName(name);

type McpListing = Awaited<ReturnType<McpManager["list"]>>;

/** Only the retained current generation's selectable names; hub servers split into flat virtual subgroups. */
function mcpRecommendations(enabled: boolean, listing: McpListing) {
    if (!enabled) {
        return [];
    }

    return mcpSubgroupsForListing(listing).map((group) => ({
        id: `mcp:${group.id}`,
        kind: "mcp" as const,
        label: group.label,
        description: group.viaHub
            ? `MCP subgroup via ${group.server}.`
            : "Discovered tools on this MCP server.",
        ...(group.viaHub ? { viaHub: group.server } : {}),
        ...(group.glob === undefined ? {} : { glob: group.glob }),
        members: group.tools.map(({ server: srv, name, exposure, access }) => ({
            type: "mcp" as const,
            server: srv,
            name,
            exposure,
            access,
        })),
        source: {
            type: "mcp-server" as const,
            server: group.server,
            status: "discovered" as const,
        },
    }));
}

function mcpPickerGrants(grants: string[], catalogue: ReturnType<typeof mcpRecommendations>) {
    const inherited = grants.filter((grant) => !grant.includes(":") || grant.includes("*"));
    const exact = new Set(grants);
    const mcpExactGrants: string[] = [];
    const mcpInherited: { server: string; name: string; grants: string[] }[] = [];

    for (const {
        members,
        source: { server },
    } of catalogue) {
        const patterns = inherited.filter((grant) => matchMcpGrants([grant], server));

        for (const { name } of members) {
            if (exact.has(`${server}:${name}`)) {
                mcpExactGrants.push(`${server}:${name}`);
            }

            const covering = patterns.filter((grant) => matchMcpGrants([grant], server, name));

            if (covering.length > 0) {
                mcpInherited.push({ server, name, grants: covering });
            }
        }
    }

    return { mcpExactGrants, mcpInherited };
}

type GrantRecord = Pick<
    TurnGrantState,
    "tools" | "mcp" | "skills" | "addedAgentTools" | "addedAgentExtensions"
>;

const addOnce = (list: string[], name: string) => {
    if (!list.includes(name)) {
        list.push(name);
    }
};

/** A chat's tools without those its task grant added (`addGrantTool`): what it derives never inherits a task grant. */
function withoutGrantTools(
    tools: AgentState["tools"],
    added: readonly string[],
): AgentState["tools"] {
    if (added.length === 0) {
        return tools;
    }

    if (Array.isArray(tools)) {
        return tools.filter((name) => !added.includes(name));
    }

    return { remove: [...new Set([...(tools?.remove ?? []), ...added])] };
}

/** Select a granted tool in the chat, remembering it was added so the grant's end takes it away again. */
function addGrantTool(state: AgentState, record: GrantRecord, name: string) {
    if (!permits(state.tools, name)) {
        selectTools(state, [name], true);
        addOnce(record.addedAgentTools, name);
    }
}

function addGrantExtension(state: AgentState, record: GrantRecord, name: string) {
    if (selectsExtension(state, name)) {
        return;
    }

    if (Array.isArray(state.extensions)) {
        state.extensions = [...state.extensions, name];
    } else {
        const remove = state.extensions?.remove?.filter((each) => each !== name);

        state.extensions = {
            ...state.extensions,
            add: [...new Set([...(state.extensions?.add ?? []), name])],
            ...(remove === undefined ? {} : { remove }),
        };
    }

    addOnce(record.addedAgentExtensions, name);
}

/** Record a temporary (turn or work) grant and make it usable in the chat now. */
function addGrant(
    app: NadiApp,
    state: AgentState,
    record: GrantRecord,
    grant: ResolvedCapabilityGrant,
) {
    if (grant.kind === "skill") {
        addOnce(record.skills, grant.skillName);

        return;
    }

    if (grant.kind === "mcp") {
        const { granted, extensions } = app.mcp.selectionAll([grant.grants]);

        record.mcp = [...new Set([...record.mcp, ...grant.grants])];
        extensions.forEach((name) => addGrantExtension(state, record, name));
        granted.forEach((name) => addGrantTool(state, record, name));

        return;
    }

    if (grant.kind === "system") {
        addGrantExtension(state, record, SYSTEM_EXTENSIONS[grant.systemKey]);
    }

    for (const name of grant.kind === "tool" ? [grant.toolName] : grant.agentToolNames) {
        addOnce(record.tools, name);
        addGrantTool(state, record, name);
    }
}

/** Reproject only MCP state; /reload can call this after applying the new local tool list. */
export async function syncBotMcpAgentState(
    tx: Tx,
    id: ConversationId,
    policy: BotToolPolicy,
    mcp: McpManager,
) {
    const grants = mcpOf(policy);

    await syncBotMcpGrantSets(tx, id, grants === undefined ? [] : [grants], mcp);
}

async function syncBotMcpGrantSets(
    tx: Tx,
    id: ConversationId,
    grantSets: readonly string[][],
    mcp: McpManager,
) {
    projectMcpSelection(await tx.doc(AgentDoc, id), mcp.selectionAll(grantSets));
}

/** Put exactly these MCP tools (and their servers' extensions) in a chat's selection, keeping its other tools. */
function projectMcpSelection(
    state: AgentState,
    { granted, denied, extensions }: { granted: string[]; denied: string[]; extensions: string[] },
) {
    const selected = state.extensions;

    if (Array.isArray(selected)) {
        state.extensions = [...selected.filter(notMcpExtension), ...extensions];
    } else if (selected !== undefined || extensions.length > 0) {
        state.extensions = {
            ...selected,
            add: [...(selected?.add ?? []).filter(notMcpExtension), ...extensions],
            ...(selected?.remove === undefined
                ? {}
                : { remove: selected.remove.filter(notMcpExtension) }),
        };
    }

    if (Array.isArray(state.tools)) {
        state.tools = [...state.tools.filter(notMcpTool), ...granted];
    } else if (state.tools !== undefined || denied.length > 0) {
        state.tools = { remove: [...(state.tools?.remove ?? []).filter(notMcpTool), ...denied] };
    }

    pruneModelTools(state, granted);
}

function pruneModelTools(state: AgentState, granted: string[]) {
    const keepMcp = (name: string) => notMcpTool(name) || granted.includes(name);
    const allowed = (name: string) => permits(state.tools, name) && keepMcp(name);

    if (Array.isArray(state.modelTools)) {
        state.modelTools = state.modelTools.filter(allowed);
    } else if (state.modelTools !== undefined) {
        const { add, remove } = state.modelTools;

        state.modelTools = {
            ...(add === undefined ? {} : { add: add.filter(allowed) }),
            ...(remove === undefined ? {} : { remove: remove.filter(keepMcp) }),
        };
    }
}

function selectsExtension(state: AgentState, name: string) {
    const selection = state.extensions;

    if (Array.isArray(selection)) {
        return selection.includes(name);
    }

    return (
        !selection?.remove?.includes(name) &&
        (!isBotOnlyExtension(name) || selection?.add?.includes(name) === true)
    );
}

function updateModelRemovals(state: AgentState, clear: readonly string[], hide: readonly string[]) {
    const current = state.modelTools;

    if (Array.isArray(current)) {
        return; // Never replace an exact model tool list with a broader filter.
    }

    const remove = [
        ...new Set([
            ...(current?.remove ?? []).filter(
                (name) => exposureControl(name) || !clear.includes(name),
            ),
            ...hide,
        ]),
    ];

    if (remove.length > 0) {
        state.modelTools = { ...current, remove };
    } else if (current?.remove !== undefined) {
        delete current.remove;

        if (current.add === undefined) {
            delete state.modelTools;
        }
    }
}

function needsChatSearch(state: AgentState, deferred: boolean) {
    return (
        !selectsExtension(state, CHAT_SEARCH_EXTENSION) ||
        !permits(state.tools, CHAT_SEARCH_TOOL) ||
        !permitsModel(state.modelTools, CHAT_SEARCH_TOOL) ||
        (deferred &&
            !Array.isArray(state.modelTools) &&
            !state.modelTools?.add?.includes(CHAT_SEARCH_TOOL))
    );
}

function withChatSearch(tools: AgentState["tools"]) {
    if (permits(tools, CHAT_SEARCH_TOOL)) {
        return tools;
    }

    return Array.isArray(tools)
        ? [...tools, CHAT_SEARCH_TOOL]
        : { remove: (tools?.remove ?? []).filter((name) => name !== CHAT_SEARCH_TOOL) };
}

function projectChatSearch(app: NadiApp, state: AgentState) {
    if (!selectsExtension(state, CHAT_SEARCH_EXTENSION)) {
        if (!Array.isArray(state.extensions) && state.extensions?.remove !== undefined) {
            state.extensions.remove = state.extensions.remove.filter(
                (name) => name !== CHAT_SEARCH_EXTENSION,
            );
        }

        addBotExtension(state, CHAT_SEARCH_EXTENSION);
    }

    state.tools = withChatSearch(state.tools);

    if (Array.isArray(state.modelTools)) {
        if (!state.modelTools.includes(CHAT_SEARCH_TOOL)) {
            state.modelTools.push(CHAT_SEARCH_TOOL);
        }
    } else {
        updateModelRemovals(state, [CHAT_SEARCH_TOOL], []);

        // A legacy global deferral still applies to trials; live recall is always loaded.
        if (
            app.config.deferredTools.includes(CHAT_SEARCH_TOOL) &&
            !state.modelTools?.add?.includes(CHAT_SEARCH_TOOL)
        ) {
            state.modelTools = {
                ...state.modelTools,
                add: [...(state.modelTools?.add ?? []), CHAT_SEARCH_TOOL],
            };
        }
    }
}

function exposureControl(name: string) {
    return name === CODEMODE_TOOL_NAME || name === TOOL_SEARCH_TOOL_NAME;
}

function localCodemodeRemovals(app: NadiApp, state: AgentState, names: readonly string[]) {
    if (names.length === 0 || !app.loader.enabled("codemode.ts")) {
        return [];
    }

    const selected = app
        .registeredTools()
        .filter(({ extension }) => selectsExtension(state, extension.name));
    const tools = new Map(selected.map((entry) => [entry.tool.name, entry]));
    const codemode = tools.get(CODEMODE_TOOL_NAME);

    if (
        codemode?.extension.name !== "pocket-codemode" ||
        !permits(state.tools, CODEMODE_TOOL_NAME)
    ) {
        return [];
    }

    const search = tools.get(TOOL_SEARCH_TOOL_NAME)?.extension;
    const global = new Set(search?.wraps?.flatMap((wrap) => ("tool" in wrap ? [wrap.tool] : [])));

    if (codemode.tool.deferred === true || global.has(CODEMODE_TOOL_NAME)) {
        return [];
    }

    return names.filter((name) => {
        const tool = tools.get(name)?.tool;

        return (
            tool !== undefined &&
            !exposureControl(name) &&
            !global.has(name) &&
            permits(state.tools, name) &&
            tool.deferred !== true &&
            (tool.callers === undefined ||
                (tool.callers.includes("model") && tool.callers.includes("tools")))
        );
    });
}

function permitsModel(filter: AgentState["modelTools"], name: string) {
    return Array.isArray(filter) ? filter.includes(name) : !filter?.remove?.includes(name);
}

function syncToolSearchExtension(state: AgentState) {
    const canSearch =
        permits(state.tools, TOOL_SEARCH_TOOL_NAME) &&
        permitsModel(state.modelTools, TOOL_SEARCH_TOOL_NAME);
    const canCodemode =
        permits(state.tools, CODEMODE_TOOL_NAME) &&
        permitsModel(state.modelTools, CODEMODE_TOOL_NAME);
    const needed = canSearch || canCodemode;
    const extensions = state.extensions;

    if (Array.isArray(extensions)) {
        if (!needed) {
            state.extensions = extensions.filter((name) => name !== "pocket-tool-search");
        }

        return;
    }

    const currentRemove = extensions?.remove ?? [];
    const nextRemove = needed
        ? currentRemove.filter((name) => name !== "pocket-tool-search")
        : [...new Set([...currentRemove, "pocket-tool-search"])];

    if (nextRemove.length > 0) {
        state.extensions = { ...extensions, remove: nextRemove };
    } else if (extensions?.remove !== undefined) {
        const next = { ...extensions };

        delete next.remove;
        state.extensions = Object.keys(next).length === 0 ? undefined : next;
    }
}

function projectCodemode(
    app: NadiApp,
    state: AgentState,
    policy: BotToolPolicy,
    previous = policy,
) {
    const names = (codemodeOf(policy) ?? []).filter((name) => name !== CHAT_SEARCH_TOOL);

    projectChatSearch(app, state);
    updateModelRemovals(state, codemodeOf(previous) ?? [], []);

    const modelTools = state.modelTools;

    if (Array.isArray(modelTools) || modelTools?.remove?.includes(CODEMODE_TOOL_NAME)) {
        syncToolSearchExtension(state);

        return;
    }

    updateModelRemovals(state, [], localCodemodeRemovals(app, state, names));
    syncToolSearchExtension(state);
}

function freshSettingsAllowed(frozen?: BotToolPolicy, live?: BotToolPolicy): boolean {
    return (
        frozen?.fileSettings !== false &&
        (live?.override?.system?.botSettings ?? live?.file?.system?.botSettings) !== false
    );
}

function forkSettingsAllowed(
    bot: BotProfile,
    saved: BotToolPolicy,
    live: BotToolPolicy | undefined,
): boolean {
    return (
        bot.main !== true &&
        bot.file !== undefined &&
        capabilityOf(saved, "botSettings") !== false &&
        freshSettingsAllowed(saved, live)
    );
}

function intersectTools(filters: AgentState["tools"][]): NonNullable<AgentState["tools"]> {
    const exact = filters.find(Array.isArray);

    if (exact !== undefined) {
        return exact.filter(
            (name) =>
                !systemTools.has(name) &&
                !name.startsWith("mcp__") &&
                filters.every((filter) => permits(filter, name)),
        );
    }

    return {
        remove: [
            ...new Set(
                filters.flatMap((filter) => (Array.isArray(filter) ? [] : (filter?.remove ?? []))),
            ),
        ],
    };
}

type Policies = import("../../storage/docs.ts").BotPolicies;
type NamedChild = NonNullable<Policies["namedChildren"]>[string];
/** A named worker's caller and target bot as they stand now. */
type NamedLive = { source: ConversationId; bot: BotProfile; policy: BotToolPolicy };

function selectedToolNames(selection: AgentState["tools"]) {
    return Array.isArray(selection) ? selection : selection?.remove;
}

function renameIntercomList(names: string[] | null | undefined) {
    if (names?.includes("bot_message")) {
        const renamed = names.map((name) => (name === "bot_message" ? "bot_intercom" : name));

        names.splice(0, names.length, ...new Set(renamed));
    }
}

function agentIntercomLists({ tools, modelTools }: AgentState) {
    const modelLists = Array.isArray(modelTools)
        ? [modelTools]
        : [modelTools?.add, modelTools?.remove];

    return [selectedToolNames(tools), ...modelLists];
}

function renameIntercomPolicies(policies: Policies, sessions: Record<string, SessionMeta>) {
    const frozen = Object.values(sessions).flatMap(({ profileSession }) =>
        profileSession === undefined ? [] : [profileSession.tools],
    );

    for (const group of [
        Object.values(policies.bots),
        Object.values(policies.sessionFile ?? {}),
        frozen,
    ]) {
        for (const policy of group) {
            for (const selection of [policy.file, policy.override, policy.templateOverrides]) {
                renameIntercomList(selection?.tools);
                renameIntercomList(selection?.excludeTools);
            }

            renameIntercomList(policy.file?.codemodeTools);
            renameIntercomList(policy.override?.codemodeTools);
            renameIntercomList(policy.projectedTools);
        }
    }

    for (const selection of Object.values(policies.derivedTools ?? {})) {
        renameIntercomList(selectedToolNames(selection));
    }

    for (const child of Object.values(policies.namedChildren ?? {})) {
        renameIntercomList(selectedToolNames(child.tools));
    }
}

function policyFor(
    origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
    policies: Policies | undefined,
): BotToolPolicy {
    const local = policies?.sessionFile?.[String(origin.groupAnchor ?? origin.id)];
    const saved = origin.bot === undefined ? undefined : policies?.bots[origin.bot.id];

    return origin.fresh?.tools ?? local ?? saved ?? {};
}

/** Stored policy for declaration maintenance that must also support legacy and non-root chats. */
function storedDeclarationPolicy(meta: SessionMeta, key: string, policies: Policies) {
    return (
        meta.profileSession?.tools ??
        policies.sessionFile?.[key] ??
        (meta.bot === undefined ? undefined : policies.bots[meta.bot.id])
    );
}

function liveFreshGrants(bot: BotProfile, live: BotToolPolicy, frozen: BotToolPolicy) {
    const policy = freezePolicy(bot, live);
    const layer = policy[localSource(policy)]!;
    const codemodeTools = codemodeOf(frozen);

    // Exposure choices stay with the chat; only the permission to use those tools follows.
    if (codemodeTools === undefined) {
        delete layer.codemodeTools;
    } else {
        layer.codemodeTools = codemodeTools;
    }

    return {
        ...policy,
        templateProjection: live.templateProjection,
        unresolvedTemplate: live.unresolvedTemplate,
    };
}

function fileSkills(
    origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
    policies: Policies | undefined,
) {
    const policy = policyFor(origin, policies);

    return origin.fresh === undefined ? policySkills(policy) : (policy.override ?? policy.file);
}

function skillList(app: NadiApp, id: ConversationId, policies: Policies | undefined) {
    const named = policies?.namedChildren?.[String(id)];

    if (named !== undefined) {
        return skillSelection(named);
    }

    const origin = app.bots.toolOrigin(id);
    const ceiling = policies?.derivedSkills?.[String(id)];
    const base =
        origin === undefined
            ? undefined
            : origin.bot === undefined
              ? []
              : skillSelection(fileSkills(origin, policies));

    return intersectSkills(base, ceiling);
}

/** A marked fork uses the bot policy rather than the derived-session ceiling. */
function isFullBotChat(app: NadiApp, id: ConversationId, origin: ConversationId) {
    return id === origin || app.sessionMeta(id)?.forkedFrom?.ownerBot !== undefined;
}

function preloads(app: NadiApp, id: ConversationId, policies: Policies | undefined) {
    const named = policies?.namedChildren?.[String(id)];

    if (named !== undefined) {
        return named.preloadSkills ?? [];
    }

    const origin = app.bots.toolOrigin(id);

    if (origin?.bot === undefined) {
        return [];
    }

    const file = fileSkills(origin, policies);
    const names = file?.preloadSkills ?? [];
    const ceiling = policies?.derivedPreloadSkills?.[String(id)] ?? [];

    return id === origin.id ? names : names.filter((name) => ceiling.includes(name));
}

function policySkills({ file, override }: BotToolPolicy): SkillFields | undefined {
    return override?.preloadSkills !== undefined ? override : file;
}

function frozenSkills(file: SkillFields | undefined): SkillFields {
    return {
        ...(file?.skills === undefined ? {} : { skills: [...file.skills] }),
        ...(file?.excludeSkills === undefined ? {} : { excludeSkills: [...file.excludeSkills] }),
        ...(file?.preloadSkills === undefined ? {} : { preloadSkills: [...file.preloadSkills] }),
    };
}

function intersectedNamedSkills(
    parentSkills: SkillList,
    targetFile: SkillFields | undefined,
): SkillFields {
    const selected = intersectSkills(parentSkills, skillSelection(targetFile));
    const preload = (targetFile?.preloadSkills ?? []).filter((name) =>
        fitsSkillList([name], selected),
    );

    return {
        ...(selected === undefined
            ? {}
            : "exclude" in selected
              ? { excludeSkills: [...selected.exclude] }
              : { skills: [...selected] }),
        ...(preload.length === 0 ? {} : { preloadSkills: preload }),
    };
}

function freezePolicy(bot: BotProfile, policy: BotToolPolicy): BotToolPolicy {
    const { file, override } = policy;
    const selected = concreteTools(policy);
    const selectedLocal = localSelection(policy);
    const defaultExclusions =
        selected === undefined &&
        selectedLocal?.defaultTools === true &&
        selectedLocal.excludeTools?.length
            ? [...selectedLocal.excludeTools]
            : undefined;
    const mcp = mcpOf(policy);
    const codemodeTools = codemodeOf(policy);
    const localOrigins =
        policy.localOrigins ??
        explicitOrigins(selected) ??
        defaultExclusions?.filter(isWorkingTool).map((name) => [name, "excluded"] as const);
    const delegates = storedDelegates(bot, policy);
    const tools: ToolSelection = {
        ...(selected === undefined
            ? defaultExclusions === undefined
                ? {}
                : { defaultTools: true as const, excludeTools: defaultExclusions }
            : { tools: [...selected] }),
        ...(mcp === undefined ? {} : { mcp: [...mcp] }),
        ...(codemodeTools === undefined ? {} : { codemodeTools: [...codemodeTools] }),
        system: { ...file?.system, ...override?.system, botSettings: false },
        ...frozenSkills(policySkills(policy)),
        ...(delegates === undefined ? {} : { delegates }),
    };

    return {
        [localSource(policy)]: tools,
        ...(localOrigins === undefined ? {} : { localOrigins }),
        independentSystem: true,
        fileSettings:
            file !== undefined &&
            bot.file !== undefined &&
            freshSettingsAllowed(undefined, { file, override }),
    };
}

function explicitOrigins(tools?: string[]): BotToolPolicy["localOrigins"] {
    return tools?.filter(isWorkingTool).map((name) => [name, "explicit"]);
}

type PolicyChange = {
    file?: ToolSelection;
    /** null is the legacy “reset all settings” action. */
    override?: ToolSelection | null;
    /** undefined keeps local settings; null follows the file; {} explicitly selects defaults. */
    local?: LocalToolSelection | null;
    fileLocal?: LocalToolSelection;
    /** A template apply: only the fields it wrote, read from the saved file, onto each layer's own file. */
    fileFields?: AppliedFields;
    skills?: SkillFields;
};

type AppliedKeys = {
    local?: true;
    keys?: readonly ("mcp" | "codemodeTools")[];
    system?: Partial<BotSystemCapabilities>;
};
type AppliedFields = AppliedKeys & { from: ToolSelection };

function replaceLocal(selection: ToolSelection = {}, local?: LocalToolSelection): ToolSelection {
    const {
        tools: _tools,
        toolGroups: _groups,
        excludeTools: _exclude,
        defaultTools: _defaultTools,
        ...other
    } = selection;

    return { ...other, ...local };
}

function fileLocalOf({ tools, toolGroups, excludeTools, defaultTools }: ToolSelection) {
    return {
        ...(tools === undefined ? {} : { tools }),
        ...(toolGroups === undefined ? {} : { toolGroups }),
        ...(excludeTools === undefined ? {} : { excludeTools }),
        ...(defaultTools === undefined ? {} : { defaultTools }),
    };
}

/** The chat keeps its other file settings (skills, preloads, unrelated drift in the file). */
function withAppliedFields(selection: ToolSelection = {}, fields: AppliedFields): ToolSelection {
    const { from } = fields;
    const next =
        fields.local === true ? replaceLocal(selection, fileLocalOf(from)) : { ...selection };

    for (const key of fields.keys ?? []) {
        const value = from[key];

        if (value === undefined) {
            delete next[key];
        } else {
            next[key] = value;
        }
    }

    if (fields.system !== undefined) {
        next.system = { ...selection.system, ...fields.system };
    }

    return next;
}

function appliedKeys(local: LocalToolSelection | undefined, override: ExposureSettings) {
    const keys = (["mcp", "codemodeTools"] as const).filter((key) => override[key] !== undefined);

    return {
        ...(local === undefined ? {} : { local: true as const }),
        keys,
        ...(override.system === undefined ? {} : { system: override.system }),
    };
}

function mergeOverride(previous: BotToolPolicy, change: PolicyChange) {
    if (change.override === null) {
        return undefined;
    }

    const patch = change.override;
    const current = previous.override;
    const next = { ...current, ...patch };

    if (change.skills !== undefined) {
        delete next.skills;
        delete next.excludeSkills;
        Object.assign(next, change.skills);
    }

    if (patch?.system !== undefined) {
        next.system = { ...current?.system, ...patch.system };
    }

    const local = change.local === undefined ? next : replaceLocal(next, change.local ?? undefined);

    return Object.keys(local).length > 0 ||
        (change.local === undefined && current !== undefined) ||
        change.local != null
        ? local
        : undefined;
}

function nextPolicy(previous: BotToolPolicy, change: PolicyChange): BotToolPolicy {
    const { file: priorFile, override: _override, followLocalFile: _follows, ...rest } = previous;
    const base = change.file ?? priorFile;
    const withLocal = change.fileLocal === undefined ? base : replaceLocal(base, change.fileLocal);
    const file =
        change.fileFields === undefined
            ? withLocal
            : withAppliedFields(withLocal, change.fileFields);
    const override = mergeOverride(previous, change);
    const follows =
        change.local === null || (change.local === undefined && localSource(previous) === "file");
    const next: BotToolPolicy = {
        ...rest,
        ...(file === undefined ? {} : { file }),
        ...(override === undefined ? {} : { override }),
        ...(override !== undefined && follows ? { followLocalFile: true } : {}),
    };

    if (change.local !== undefined || change.override === null) {
        delete next.reloadedFromFile;
    }

    return next;
}

type ToolSave = {
    followFile?: unknown;
    revision?: unknown;
    expectedOverride?: unknown;
    skills?: unknown;
    model?: unknown;
    thinking?: unknown;
    localSource?: unknown;
    replaceLocal?: unknown;
    tools?: unknown;
    toolGroups?: unknown;
    snapshotToolGroups?: unknown;
    excludeTools?: unknown;
    system?: unknown;
    mcp?: unknown;
    codemodeTools?: unknown;
    delegates?: unknown;
    template?: unknown;
    /** Edit bot → Apply template: never write through a linked shared key; project only the applied fields. */
    fromTemplate?: unknown;
    /** the bot's extra skill folders, saved in its agent file. Left out: unchanged; `[]` clears. */
    skillFolders?: unknown;
};

/** A template Save carries only the label and the previewed patch, never a recipe. */
const TEMPLATE_SAVE_FIELDS = new Set([
    "template",
    "revision",
    "replaceLocal",
    "tools",
    "toolGroups",
    "excludeTools",
    "mcp",
    "system",
]);

type FileBinding = TemplateBinding & { invalidTemplateBinding?: true };
type ReadBinding = { binding: FileBinding; revision?: string; file?: ToolSelection };
type Recipes = ReadonlyMap<string, TemplateRecipe>;
type BindingTarget = {
    path: string;
    file: NonNullable<ReturnType<typeof editableFile>>;
    policy: ReturnType<typeof agentFilePolicy>;
};
type BindingPlan = {
    binding: TemplateBinding;
    revision: string;
    previous: BotToolPolicy;
    next: BotToolPolicy;
    target?: BindingTarget;
    saved: BotToolPolicy;
};

function fileOwnsTemplate(bot: BotProfile) {
    // Other saved settings can create an override; they must never switch binding authority.
    return bot.file !== undefined && bot.fileClaimReleased !== true;
}

function unavailableBinding(projected?: BotToolPolicy["templateProjection"]): FileBinding {
    if (!projected) {
        return {};
    }

    return {
        template: typeof projected === "string" ? projected : undefined,
        templateMode: "follow",
        invalidTemplateBinding: true,
    };
}

function withoutTemplateFields(selection?: ToolSelection): ToolSelection {
    const {
        tools: _tools,
        toolGroups: _groups,
        excludeTools: _exclude,
        defaultTools: _defaultTools,
        mcp: _mcp,
        system: _system,
        ...other
    } = selection ?? {};

    return other;
}

/** The template can replace grants, not an already-open session's skills, preloads or other settings. */
function keepOriginalSettings(projection: BotToolPolicy, original: BotToolPolicy): BotToolPolicy {
    const next = { ...projection };
    const controlled = [
        "tools",
        "toolGroups",
        "excludeTools",
        "defaultTools",
        "mcp",
        "system",
    ] as const;

    for (const layer of ["file", "override"] as const) {
        const projected = projection[layer];
        const prior = original[layer];

        if (projected !== undefined || prior !== undefined) {
            next[layer] = {
                ...withoutTemplateFields(prior),
                ...Object.fromEntries(
                    controlled.flatMap((key) => {
                        const value = projected?.[key];

                        return value === undefined ? [] : [[key, value]];
                    }),
                ),
            };
        }
    }

    if (projection.templateProjection && next.override !== undefined) {
        next.followLocalFile = true;
    }

    if (original.reloadedFromFile) {
        next.reloadedFromFile = true;
    }

    return next;
}

function preserveOmTemplateTools(bot: BotProfile, base: BotToolPolicy, file: ToolSelection) {
    // Om's bot mail, delegation and explicitly selected Computer maintenance are outside recipe control.
    const mail = capabilityOf(base, "mail");

    file.system = { ...file.system };
    delete file.system.mail;

    if (mail !== undefined) {
        file.system.mail = mail;
    }

    const name = COMPUTER_MAINTENANCE_TOOL;
    const prior = localSelection(base);
    const selected =
        prior?.defaultTools === true
            ? !prior.excludeTools?.includes(name)
            : (prior?.tools?.includes(name) ?? !usesGroups(prior));

    if (
        hostMaintenanceTool(name, bot) &&
        selected &&
        !prior?.excludeTools?.includes(name) &&
        (file.tools !== undefined || file.defaultTools === true)
    ) {
        if (file.tools !== undefined) {
            file.tools = [...new Set([...file.tools, name])];
        }

        if (file.excludeTools !== undefined) {
            file.excludeTools = file.excludeTools.filter((tool) => tool !== name);
        }
    }
}

/** A template patch never takes Om's bot mail or a Computer maintenance grant it already has. */
function protectOmTools(patch: TemplatePatch, current: ToolSelection) {
    if (patch.system !== undefined) {
        delete patch.system.mail;
    }

    const name = COMPUTER_MAINTENANCE_TOOL;

    if (
        Array.isArray(patch.tools) &&
        current.tools?.includes(name) &&
        !patch.tools.includes(name)
    ) {
        patch.tools = [...patch.tools, name];
    }
}

function withoutBinding(policy: BotToolPolicy): BotToolPolicy {
    const { template: _id, templateMode: _mode, templateOverrides: _overrides, ...rest } = policy;

    return rest;
}

function revisionOf(...parts: unknown[]) {
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

type ApplyPick = { conversationId: ConversationId; revision: string; mode: "delta" | "replace" };

/** `bots` in a template Save: the checked bots, each with its previewed revision and mode. */
function parseApplyPicks(value: unknown): ApplyPick[] {
    if (value === undefined) {
        return [];
    }

    const valid =
        Array.isArray(value) &&
        value.every(
            (pick) =>
                typeof pick === "object" &&
                pick !== null &&
                Number.isSafeInteger(pick.conversationId) &&
                typeof pick.revision === "string" &&
                (pick.mode === "delta" || pick.mode === "replace"),
        );

    if (!valid) {
        throw new HttpError(400, "bots must list {conversationId, revision, mode} entries.");
    }

    const ids = new Set(value.map(({ conversationId }) => conversationId));

    if (ids.size !== value.length) {
        throw new HttpError(400, "List each bot once.");
    }

    return value.map(({ conversationId, revision, mode }) => ({ conversationId, revision, mode }));
}

/** The ordinary Save body for a template/kit patch: tool, MCP, system and optional kit skills, never placement. */
function applyRequest(
    patch: TemplatePatch,
    fileRevision?: string,
    preloadSkills: readonly string[] = [],
): ToolSave {
    const request: ToolSave = fileRevision === undefined ? {} : { revision: fileRevision };

    if (patch.replaceLocal === true) {
        request.replaceLocal = true;

        if (patch.tools === null && (patch.toolGroups ?? null) === null) {
            request.tools = null;
        } else if (patch.tools !== null) {
            request.tools = patch.tools;
        }

        if (patch.toolGroups) {
            request.toolGroups = patch.toolGroups;
        }

        if (patch.excludeTools) {
            request.excludeTools = patch.excludeTools;
        }
    }

    if (patch.mcp !== undefined) {
        request.mcp = patch.mcp;
    }

    if (patch.system !== undefined && Object.keys(patch.system).length > 0) {
        request.system = patch.system;
    }

    if (patch.skills !== undefined) {
        request.skills = {
            mode: "allow",
            skills: [...new Set([...patch.skills, ...preloadSkills])],
            preloadSkills: [...preloadSkills],
        };
    } else if (patch.excludeSkills !== undefined) {
        const deny = patch.excludeSkills.filter((name) => !preloadSkills.includes(name));

        request.skills = {
            mode: "deny",
            excludeSkills: deny,
            preloadSkills: [...preloadSkills],
        };
    }

    return request;
}

type TemplateInputs = {
    policies: Policies | undefined;
    installed: Set<string>;
    retained: { server: string; name: string }[];
};

type ExposureSettings = Pick<ToolSelection, "system" | "mcp" | "codemodeTools" | "delegates">;

function toolPatch({ system, mcp, codemodeTools, delegates }: ToolSave): ExposureSettings {
    return {
        ...(system === undefined ? {} : { system: parseSystemField(system) }),
        ...(mcp === undefined ? {} : { mcp: parseMcpEntries(mcp) }),
        ...(codemodeTools === undefined
            ? {}
            : { codemodeTools: parseToolsField(codemodeTools, "codemodeTools") }),
        ...(delegates === undefined
            ? {}
            : { delegates: delegates === null ? [] : parseDelegates(delegates) }),
    };
}

function localPatch({ tools, toolGroups, excludeTools }: ToolSave): LocalToolSelection | undefined {
    if (tools === undefined && toolGroups === undefined && excludeTools === undefined) {
        return undefined;
    }

    return parseLocalTools({
        ...(tools === undefined ? {} : { tools }),
        ...(toolGroups == null ? {} : { toolGroups }),
        ...(excludeTools == null ? {} : { excludeTools }),
    });
}

function hasTemplateControlledSave(request: ToolSave) {
    return [
        "replaceLocal",
        "tools",
        "toolGroups",
        "excludeTools",
        "snapshotToolGroups",
        "mcp",
        "system",
    ].some((key) => Object.hasOwn(request, key));
}

function hasModelPatch({ model, thinking }: ToolSave) {
    return model !== undefined || thinking !== undefined;
}

function localFilePatch(local?: LocalToolSelection): FilePatch {
    return local === undefined
        ? {}
        : {
              tools: local.tools ?? null,
              toolGroups: local.toolGroups ?? null,
              excludeTools: local.excludeTools ?? null,
          };
}

function skillFilePatch(skills?: SkillFields): FilePatch {
    return skills === undefined
        ? {}
        : {
              skills: skills.skills ?? null,
              excludeSkills: skills.excludeSkills ?? null,
              preloadSkills: skills.preloadSkills ?? null,
          };
}

function fileSaveConflict(error: unknown) {
    return new HttpError(409, `Could not save the bound agent file. ${describe(error)}`);
}

function permitsFileWrite(path: string, mode: number) {
    if (process.platform !== "win32" && (mode & 0o222) === 0) {
        return false;
    }

    try {
        accessSync(path, constants.W_OK);
        accessSync(dirname(path), constants.W_OK | constants.X_OK);

        return true;
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (
            code === "EACCES" ||
            code === "EROFS" ||
            (process.platform === "win32" && code === "EPERM")
        ) {
            return false;
        }

        throw error;
    }
}

function editableFile(file?: AgentFile) {
    if (file === undefined) {
        return undefined;
    }

    try {
        const snapshot = readAgentFileForEdit(file.path);

        if (!permitsFileWrite(file.path, snapshot.mode)) {
            return undefined;
        }

        const guard = checkAgentFilePermissions(file.path);

        return { ...snapshot, guard };
    } catch (error) {
        throw fileSaveConflict(error);
    }
}

function settingsSource(policy: BotToolPolicy, main?: boolean): "file" | "nadi" {
    return main === true || policy.override !== undefined || policy.file === undefined
        ? "nadi"
        : "file";
}

function overrideRevision(bot: BotProfile, policy: BotToolPolicy): string | undefined {
    if (policy.override !== undefined) {
        return createHash("sha256")
            .update(JSON.stringify([bot.id, bot.file, policy.override, policy.followLocalFile]))
            .digest("hex");
    }
}

/** Only configurable fields, never a chat's installed tool projection or private instructions. */
export function filePolicySettings(selection: ToolSelection): ToolSelection {
    const { delegates: _delegates, ...fields } = selection;

    return fields;
}

function migrationView(
    bot: BotProfile,
    current: BotToolPolicy & { live?: AgentFile },
    revision: string,
) {
    const expectedOverride = overrideRevision(bot, current);

    if (expectedOverride === undefined || current.live === undefined) {
        return undefined;
    }

    const { system: fileSystem } = current.file ?? {};
    const { system: savedSystem } = current.override ?? {};
    const mcp = mcpOf(current);
    const codemodeTools = codemodeOf(current);

    return {
        path: current.live.path,
        revision,
        expectedOverride,
        policy: {
            ...localFilePatch(localSelection(current) ?? {}),
            ...skillFilePatch(policySkills(current) ?? {}),
            mcp: mcp ?? null,
            codemodeTools: codemodeTools ?? null,
            system:
                fileSystem === undefined && savedSystem === undefined
                    ? null
                    : { ...fileSystem, ...savedSystem },
        } satisfies FilePatch,
    };
}

export function requireUnscopedToolOwner(user: User) {
    const why = "Only the unscoped owner can manage tool selections.";

    requireOwner(user, why);

    if (user.sessions !== undefined) {
        throw new HttpError(403, why);
    }
}

// The old sheet only edits explicit, non-excluded picks. Groups never appear as checked grants.
function legacyLocalTools(selection: LocalToolSelection | undefined): string[] | undefined {
    if (
        selection?.defaultTools === true ||
        (selection?.tools === undefined && !usesGroups(selection))
    ) {
        return undefined;
    }

    return (selection?.tools ?? []).filter(
        (name) => isWorkingTool(name) && !selection?.excludeTools?.includes(name),
    );
}

function sameNames(a: string[] | undefined, b: string[] | undefined): boolean {
    return (
        a === b ||
        (a !== undefined &&
            b !== undefined &&
            a.length === b.length &&
            a.every((name) => b.includes(name)))
    );
}

function isLocalReplacement(request: ToolSave): boolean {
    return (
        request.localSource === "override" ||
        request.replaceLocal === true ||
        request.toolGroups !== undefined ||
        request.excludeTools !== undefined
    );
}

function namedProfilePolicy(saved: BotToolPolicy, file: ToolSelection): BotToolPolicy {
    if (localSource(saved) === "override") {
        return saved;
    }

    if (!usesGroups(file)) {
        // Removing group fields does not turn a saved group ceiling into dynamic defaults.
        return file.tools === undefined && usesGroups(saved.file) ? saved : { ...saved, file };
    }

    // Reuse only the matching saved projection. An edited group selector needs a new profile projection,
    // not a live expansion during child allocation and not the original chat's /reload exception.
    const prior = saved.file;
    const matches =
        sameNames(file.tools, prior?.tools) &&
        sameNames(file.toolGroups, prior?.toolGroups) &&
        sameNames(file.excludeTools, prior?.excludeTools);

    return { ...saved, file, projectedTools: matches ? saved.projectedTools : [] };
}

type ToolSchema = Pick<Agent["tools"][number], "name" | "description" | "parameters">;

function toolSummary(agent: Agent, allowed: (name: string) => boolean, hidden: ToolSchema[]) {
    const direct = new Set(agent.tools.map(({ name }) => name).filter(allowed));
    const waiting = new Set(agent.deferred.map(({ name }) => name).filter(allowed));
    const canSearch = direct.has(TOOL_SEARCH_TOOL_NAME);
    const canScript = direct.has(CODEMODE_TOOL_NAME);
    const deferred = canSearch ? agent.deferred.filter(({ name }) => waiting.has(name)) : [];
    const codemode = canScript
        ? agent.callable.filter(
              ({ name }) =>
                  allowed(name) && !direct.has(name) && (!canSearch || !waiting.has(name)),
          )
        : [];
    const estimatedSavedTokens = [...deferred, ...codemode, ...hidden].reduce(
        (sum, { name, description, parameters }) =>
            sum + Math.ceil(JSON.stringify({ name, description, parameters }).length / 4),
        0,
    );

    return {
        direct,
        waiting: new Set(deferred.map(({ name }) => name)),
        scripted: new Set(codemode.map(({ name }) => name)),
        summary: {
            direct: direct.size,
            codemode: codemode.length,
            deferred: deferred.length,
            hidden: hidden.length,
            estimatedSavedTokens,
        },
    };
}

function diagnosticExposure(
    tool: string,
    { direct, waiting, scripted }: ReturnType<typeof toolSummary>,
) {
    if (direct.has(tool)) {
        return "direct";
    }

    if (waiting.has(tool)) {
        return "tool_search";
    }

    return scripted.has(tool) ? "codemode" : "unavailable";
}

type DiagnosticAction =
    | { kind: "extensions" | "bot_tools" | "bot_mcp" | "new_chat" }
    | { kind: "template"; id: string };

type DiagnosticBlocker = {
    code: string;
    reason: string;
    action?: DiagnosticAction;
};

type DiagnosisInput = {
    known: boolean;
    off?: string;
    excluded: boolean;
    granted: boolean;
    placement: boolean;
    decision: ReturnType<typeof decideCapability>;
};

// Keep the old single verdict for clients that do not read blockers yet.
function toolDiagnosis(tool: string, input: DiagnosisInput) {
    const { exposure, turnChecked, turnGuarded } = input.decision;
    const result = (code: string, reason: string, nextStep: string | null) => ({
        tool,
        code,
        reason,
        nextStep,
        exposure,
        turnChecked,
    });

    if (!input.known) {
        return result("unknown", "Tool name not recognized.", "Search for the exact tool name.");
    }

    if (input.off !== undefined) {
        return result(
            "extension_off",
            `Extension ${input.off} is off.`,
            "Enable it in Settings → Extensions.",
        );
    }

    if (input.excluded) {
        return result(
            "excluded",
            "Explicitly excluded on this bot.",
            "Review exclusions in the bot’s tool settings.",
        );
    }

    if (!input.granted) {
        return result(
            "not_granted",
            "Not granted to this bot or its active template.",
            "Review the bot’s tool grants.",
        );
    }

    if (!input.placement) {
        return result(
            "placement",
            "Blocked by a Host/Computer placement restriction.",
            "Use a bot on a supported placement.",
        );
    }

    if (exposure === "tool_search" || exposure === "codemode") {
        const via = exposure === "tool_search" ? "tool_search" : "Codemode";

        return result("deferred", `Available via ${via}.`, `Use ${via} in this chat.`);
    }

    if (exposure !== "direct") {
        return result(
            "not_exposed",
            "Granted but not exposed in this chat.",
            "Check the tool’s exposure and session settings.",
        );
    }

    if (turnGuarded) {
        return result("direct_turn_unchecked", "Direct; turn eligibility not checked.", null);
    }

    return result("available", "Direct / callable.", null);
}

function diagnosticExclusion(policy: BotToolPolicy, tool: string) {
    return (
        localSelection(policy)?.excludeTools?.includes(tool) === true ||
        policy.localOrigins?.some(([name, via]) => name === tool && via === "excluded") === true
    );
}

type DiagnosticSource = {
    policy: BotToolPolicy;
    binding: FileBinding;
    label?: string;
    hasFile: boolean;
};

function diagnosticGrantOverridden(tool: string, excluded: boolean, binding: FileBinding) {
    const overrides = binding.templateOverrides;

    if (excluded) {
        return mcpToolName(tool)
            ? overrides?.mcp !== undefined
            : overrides?.excludeTools !== undefined;
    }

    if (mcpToolName(tool)) {
        return overrides?.mcp !== undefined;
    }

    // session_read belongs to Session tools and Session history.
    const owning = capabilities.filter((key) => SYSTEM[key].includes(tool));

    if (owning.length > 0) {
        return owning.some((key) => overrides?.capabilities?.[key] !== undefined);
    }

    return overrides?.tools !== undefined || overrides?.toolGroups !== undefined;
}

function diagnosticGrantBlocker(
    tool: string,
    excluded: boolean,
    source: DiagnosticSource,
): DiagnosticBlocker {
    const { policy, binding, label, hasFile } = source;
    const code = excluded ? "excluded" : "not_granted";
    const botTools: DiagnosticAction = { kind: mcpToolName(tool) ? "bot_mcp" : "bot_tools" };
    const overridden = diagnosticGrantOverridden(tool, excluded, binding);
    const id = policy.templateProjection;

    if (policy.unresolvedTemplate === true) {
        return {
            code,
            reason: `The “${label ?? "selected"}” template this bot follows isn’t available.`,
        };
    }

    if (typeof id === "string" && !overridden) {
        const reason = excluded
            ? `Excluded by the “${label}” template.`
            : `The “${label}” template this bot follows doesn’t grant this tool.`;

        return { code, reason, action: { kind: "template", id } };
    }

    if (excluded) {
        const where =
            hasFile && !overridden && localSource(policy) === "file"
                ? "its agent file"
                : "a bot override";

        return { code, reason: `Excluded in ${where}.`, action: botTools };
    }

    const reason =
        binding.template && binding.templateMode !== "follow"
            ? `“${label}” is for comparison only. This bot does not follow it.`
            : "This bot has its own tool list, and this tool isn’t on it.";

    return { code, reason, action: botTools };
}

function diagnosticGrant(
    tool: string,
    input: DiagnosisInput,
    off: string | undefined,
    older: boolean,
    source: DiagnosticSource,
) {
    if (older || (input.granted && !input.excluded)) {
        return;
    }

    const excluded = input.excluded || diagnosticExclusion(source.policy, tool);

    // Don't ask for a second grant when an explicit pick or Everything installed is waiting on its extension.
    if (off !== undefined && !excluded && localSelection(source.policy)?.tools?.includes(tool)) {
        return;
    }

    if (
        off !== undefined &&
        !excluded &&
        source.policy.allToolsProjection &&
        templateToolName(tool)
    ) {
        return;
    }

    return diagnosticGrantBlocker(tool, excluded, source);
}

function diagnosticFreshGrants(policy: BotToolPolicy, filter: AgentState["tools"]) {
    return (tool: string, mcp?: { server: string; name: string }) => {
        if (mcp !== undefined) {
            return matchMcpGrants(mcpOf(policy), mcp.server, mcp.name);
        }

        if (!isWorkingTool(tool) || diagnosticExclusion(policy, tool)) {
            return false;
        }

        return permits(filter, tool);
    };
}

const hostOnlyDiagnosticTools = new Set(["antigravity", "background"]);

function diagnosticPlacement(tool: string, bot: BotProfile, onHost: boolean, pilotAllows: boolean) {
    if (tool === "desktop" && bot.kind === "host") {
        return "Desktop only works on a Computer bot.";
    }

    if (tool === COMPUTER_MAINTENANCE_TOOL && !pilotAllows) {
        return "Computer maintenance only runs in Om’s original chat on Host.";
    }

    if (!onHost && hostOnlyDiagnosticTools.has(tool)) {
        return "This tool only works on Host. Use a Host bot.";
    }

    if (!pilotAllows) {
        return "This tool isn’t supported by Om on Host. Try a Computer bot.";
    }
}

function diagnosticBlockers({
    off,
    grant,
    placement,
    older,
    frozen,
    notExposed,
}: {
    off?: string;
    grant?: DiagnosticBlocker;
    placement?: string;
    older: boolean;
    frozen: boolean;
    notExposed: boolean;
}): DiagnosticBlocker[] {
    const blockers: DiagnosticBlocker[] = [];

    if (off !== undefined) {
        blockers.push({
            code: "extension_off",
            reason: `Extension ${off} is off.`,
            action: { kind: "extensions" },
        });
    }

    if (grant !== undefined) {
        blockers.push(grant);
    }

    if (placement !== undefined) {
        blockers.push({ code: "placement", reason: placement });
    }

    // A frozen chat will not pick up a grant made now either.
    if (older || (frozen && grant !== undefined)) {
        blockers.push({
            code: "older_chat",
            reason: older
                ? "This chat kept older permissions. A new chat gets the bot’s current grants."
                : "This chat keeps its permissions. After the change above, start a new chat.",
            action: { kind: "new_chat" },
        });
    }

    if (blockers.length === 0 && notExposed) {
        return [
            {
                code: "not_exposed",
                reason: "The bot has permission, but this chat isn’t set up to use the tool.",
            },
        ];
    }

    return blockers;
}

/** A save's skill fields, held to the preload limit in force. */
function requestedSkillsFor(app: NadiApp, value: unknown) {
    return value === undefined
        ? undefined
        : requestedSkills(value, app.config.limit("skillPreloadCount"));
}

function diagnosticTurnNote(tool: string, guarded: boolean) {
    if (tool === "antigravity") {
        return "Runs on Host from private owner turns or verified delegation. In Groups, a launch needs the owner to tap its card.";
    }

    if (tool === COMPUTER_MAINTENANCE_TOOL) {
        return "Only runs when you message the bot directly in a private chat.";
    }

    if (guarded) {
        return "This tool checks who started the turn. Try asking directly in a private chat.";
    }
}

function chatToolRows(
    origins: BotToolPolicy["localOrigins"],
    selected: AgentState["tools"],
    agent: Agent,
    exposure: ReturnType<typeof toolSummary>,
    hidden: ToolSchema[],
) {
    const labels = new Map(origins);
    const names = new Set([
        ...(Array.isArray(selected) ? selected : []),
        ...agent.tools.map(({ name }) => name),
        ...agent.callable.map(({ name }) => name),
        ...agent.deferred.map(({ name }) => name),
        ...hidden.map(({ name }) => name),
        ...labels.keys(),
    ]);
    const { direct, waiting, scripted } = exposure;

    const status = (name: string) => {
        if (direct.has(name)) {
            return "direct";
        }

        if (waiting.has(name)) {
            return "deferred";
        }

        return scripted.has(name) ? "codemode" : "unavailable";
    };

    const fallback = Array.isArray(selected) ? "frozen selection" : "default working tools";

    return [...names].sort().map((name) => ({
        name,
        state: status(name),
        provenance: labels.get(name) ?? fallback,
    }));
}

const SYSTEM_EXTENSIONS: Readonly<Record<keyof BotSystemCapabilities, string>> = {
    mail: "noid-bot-mail",
    intercomDirect: "noid-bot-mail",
    chatSearch: "noid-chat-search",
    botSettings: "noid-bot-settings",
    sessionHistory: "noid-sessions",
    sessionHistoryPi: "noid-sessions",
    sessionTools: "noid-sessions",
    desktop: "noid-desktop",
};

export class ToolPolicies {
    readonly #app: NadiApp;
    readonly #activeTurnGrantIds = new Set<ConversationId>();
    readonly #permanentLocks = new Map<string, Promise<void>>();
    readonly #turnToolsMemo: TurnToolsMemoCache;

    constructor(app: NadiApp) {
        this.#app = app;
        this.#turnToolsMemo = new TurnToolsMemoCache(app);
    }

    /** A room may correct only work it can still commission. Recheck inside the effect transaction. */
    async roomIntercomDelegates(tx: Tx, id: ConversationId, sender: string) {
        const origin = this.#app.bots.toolOrigin(id);

        if (
            origin?.bot?.id !== sender ||
            origin.bot.fileGone ||
            origin.id !== id ||
            !origin.groupAnchor
        ) {
            return undefined;
        }

        const policies = await tx.doc(BotPoliciesDoc);
        const { tools } = await tx.doc(AgentDoc, id);
        const { bot } = origin;
        const current = this.#currentPolicy(origin, policies);

        if (
            !permits(tools, "bot_intercom") ||
            !permits(tools, "bot_delegate") ||
            !mailCapability(bot, current, false)
        ) {
            return undefined;
        }

        return this.#app.bots.delegatesOf(bot, storedDelegates(bot, policies.bots[bot.id]));
    }

    async directIntercomAllowed(tx: Tx, id: ConversationId) {
        const origin = this.#app.bots.toolOrigin(id);

        if (origin?.forkAnchor !== undefined) {
            const policy = this.#liveChatPolicy(origin, await tx.doc(BotPoliciesDoc));

            return (
                this.#app.ownerForkAllowsTool(id, "bot_intercom") &&
                capabilityOf(policy, "intercomDirect") === true &&
                capabilityOf(policy, "mail") !== false
            );
        }

        if (!origin?.bot || origin.forked || origin.id !== id) {
            return false;
        }

        const policies = await tx.doc(BotPoliciesDoc);
        const anchor = (origin.fresh?.anchor ?? origin.id) as ConversationId;
        const live = this.#liveBotGrants(anchor, origin.bot, policies);

        return (
            capabilityOf(live, "intercomDirect") === true &&
            capabilityOf(this.#currentPolicy(origin, policies), "intercomDirect") === true &&
            (!origin.fresh || capabilityOf(origin.fresh.tools, "intercomDirect") === true)
        );
    }

    async ownerForkMailAllowed(tx: Tx, id: ConversationId) {
        const origin = this.#app.bots.toolOrigin(id);
        const policy =
            origin?.forkAnchor === undefined
                ? undefined
                : this.#liveChatPolicy(origin, await tx.doc(BotPoliciesDoc));

        return policy !== undefined && capabilityOf(policy, "mail") !== false;
    }

    hasActiveTurnGrant(id: ConversationId): boolean {
        return this.#activeTurnGrantIds.has(id);
    }

    isHostPilotAllowed(id: ConversationId, name: string): boolean {
        return this.#hostPilotAllows(id, name);
    }

    /** On startup: keep this turn's grant if its turn still runs, and drop a work grant whose work ended meanwhile. */
    async reconcileRecoveredGrants(
        id: ConversationId,
        liveTurnKey: string | undefined,
        snap: TurnGrantState | undefined,
    ): Promise<void> {
        await this.clearStaleWorkGrant(id);

        if (snap?.turnKey === undefined) {
            return;
        }

        if (liveTurnKey !== undefined && snap.turnKey === liveTurnKey) {
            this.#activeTurnGrantIds.add(id);

            return;
        }

        await this.clearStaleTurnGrant(id, liveTurnKey);
    }

    async #activeTurnGrant(id: ConversationId, ctx: Context): Promise<TurnGrantState | undefined> {
        if (this.#app.parentOf(id) !== undefined) {
            return undefined;
        }

        const [live, turn] = await Promise.all([
            this.#app.harness.snapshot(LiveDoc, id, ctx),
            this.#app.harness.snapshot(TurnGrantsDoc, id, ctx),
        ]);
        const liveKey = live?.run?.inputs[0] === undefined ? undefined : String(live.run.inputs[0]);

        if (turn?.turnKey === undefined || liveKey === undefined || turn.turnKey !== liveKey) {
            return undefined;
        }

        return turn;
    }

    #turnGrantAllows(grant: TurnGrantState | undefined, name: string): boolean {
        if (grant === undefined || name === "image") {
            return false;
        }

        if (grant.tools.includes(name)) {
            return true;
        }

        return grant.mcp.length > 0 && mcpToolName(name) && this.#app.mcp.allows(grant.mcp, name);
    }

    async #revertTurnGrantInTx(
        id: ConversationId,
        turn: TurnGrantState,
        state: AgentState,
        policies: Policies | undefined,
    ): Promise<void> {
        const addedTools = [...turn.addedAgentTools];
        const addedExts = [...turn.addedAgentExtensions];

        turn.turnKey = undefined;
        turn.tools = [];
        turn.mcp = [];
        turn.skills = [];
        turn.addedAgentTools = [];
        turn.addedAgentExtensions = [];

        if (addedTools.length === 0 && addedExts.length === 0) {
            return;
        }

        // Preserve any tool/extension that the bot's permanent policy now allows (e.g. Group room permanent grants or mid-turn Settings edits).
        const permanentAllows = await this.#normalTools(id, context, policies, false);
        const toRemoveTools = addedTools.filter((name) => !permanentAllows(name));

        if (toRemoveTools.length > 0) {
            selectTools(state, toRemoveTools, false);

            if (Array.isArray(state.modelTools)) {
                state.modelTools = state.modelTools.filter((n) => !toRemoveTools.includes(n));
            } else if (state.modelTools?.add !== undefined) {
                state.modelTools = {
                    ...state.modelTools,
                    add: state.modelTools.add.filter((n) => !toRemoveTools.includes(n)),
                };
            }
        }

        if (addedExts.length > 0) {
            const origin = this.#app.bots.toolOrigin(id);
            const liveGrants =
                origin?.bot === undefined
                    ? []
                    : (mcpOf(this.#currentPolicy(origin, policies)) ?? []);
            const neededMcpExts = new Set(
                liveGrants.length > 0 ? this.#app.mcp.selectionAll([liveGrants]).extensions : [],
            );
            const neededSystemExts = new Set<string>();

            for (const [key, extName] of Object.entries(SYSTEM_EXTENSIONS)) {
                const sysTools = SYSTEM[key as keyof BotSystemCapabilities];

                if (sysTools.some((t) => permanentAllows(t))) {
                    neededSystemExts.add(extName);
                }
            }

            const toRemoveExts = addedExts.filter(
                (ext) => !neededMcpExts.has(ext) && !neededSystemExts.has(ext),
            );

            if (toRemoveExts.length > 0) {
                if (Array.isArray(state.extensions)) {
                    state.extensions = state.extensions.filter((e) => !toRemoveExts.includes(e));
                } else if (state.extensions !== undefined && state.extensions.add !== undefined) {
                    state.extensions = {
                        ...state.extensions,
                        add: state.extensions.add.filter((e) => !toRemoveExts.includes(e)),
                    };
                }
            }
        }
    }

    async applyTurnGrant(
        id: ConversationId,
        turnKey: string,
        grant: ResolvedCapabilityGrant,
    ): Promise<void> {
        const app = this.#app;

        await app.harness.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, id);
            const liveKey =
                live.run?.inputs[0] === undefined ? undefined : String(live.run.inputs[0]);

            if (liveKey !== turnKey) {
                return;
            }

            const turn = await tx.doc(TurnGrantsDoc, id);
            const state = await tx.doc(AgentDoc, id);

            if (turn.turnKey !== undefined && turn.turnKey !== turnKey) {
                const policies = await tx.doc(BotPoliciesDoc);

                await this.#revertTurnGrantInTx(id, turn, state, policies);
            }

            turn.turnKey = turnKey;
            addGrant(app, state, turn, grant);
        }, context);

        this.#activeTurnGrantIds.add(id);
    }

    async clearStaleTurnGrant(id: ConversationId, currentTurnKey?: string): Promise<void> {
        const snap = await this.#app.harness.snapshot(TurnGrantsDoc, id, context);

        if (snap?.turnKey === undefined) {
            this.#activeTurnGrantIds.delete(id);

            return;
        }

        if (currentTurnKey !== undefined && snap.turnKey === currentTurnKey) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, id);
            const liveKey =
                live.run?.inputs[0] === undefined ? undefined : String(live.run.inputs[0]);
            const activeKey = currentTurnKey ?? liveKey;
            const turn = await tx.doc(TurnGrantsDoc, id);

            if (turn.turnKey === undefined || turn.turnKey === activeKey) {
                return;
            }

            const state = await tx.doc(AgentDoc, id);
            const policies = await tx.doc(BotPoliciesDoc);

            await this.#revertTurnGrantInTx(id, turn, state, policies);
        }, context);

        this.#activeTurnGrantIds.delete(id);
        this.#turnToolsMemo.invalidate(id);
    }

    /** What no temporary or work grant may give this chat (`#grantCeiling`): asked before any card is shown. */
    async excludedFromGrants(id: ConversationId, names: readonly string[]): Promise<string[]> {
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);

        return names.filter(this.#grantCeiling(id, policies));
    }

    /**
     * "For this task": a grant bound to one work in this chat (`WorkGrantsDoc`), never to the chat itself. Admitted only
     * while that work is what the chat's live run does (`workIsLive`), in the same transaction; false otherwise.
     */
    async applyWorkGrant(
        id: ConversationId,
        work: WorkKey,
        grant: ResolvedCapabilityGrant,
        { beneficiary, mcpPins }: { beneficiary?: string; mcpPins?: Record<string, string> } = {},
    ): Promise<boolean> {
        const app = this.#app;
        const admitted = await app.harness.commit(async (tx) => {
            if (!(await workIsLive(app, tx, id, work))) {
                return false;
            }

            const record = await tx.doc(WorkGrantsDoc, id);
            const state = await tx.doc(AgentDoc, id);

            if (record.work !== undefined && !isDeepStrictEqual(record.work, work)) {
                await this.#revertWorkGrantInTx(id, record, state, await tx.doc(BotPoliciesDoc));
            }

            record.work = work;

            if (beneficiary === undefined) {
                delete record.beneficiary;
            } else {
                record.beneficiary = beneficiary;
            }

            if (mcpPins !== undefined) {
                record.mcpPins = { ...record.mcpPins, ...mcpPins };
            }

            addGrant(app, state, record, grant);

            return true;
        }, context);

        this.#turnToolsMemo.invalidate(id);

        return admitted;
    }

    /** Clear a work grant whose work ended, was stopped or released: at each request and on startup. */
    async clearStaleWorkGrant(id: ConversationId): Promise<void> {
        const app = this.#app;
        const record = await app.harness.snapshot(WorkGrantsDoc, id, context);
        const work = record?.work;

        // A subagent's parent link is known only once its parent was read: until then, each call checks it.
        if (
            work === undefined ||
            (work.kind === "worker" && app.parentOf(id) === undefined && !isLinkedWorker(app, id))
        ) {
            return;
        }

        const cleared = await app.harness.commit(async (tx) => {
            const live = await tx.doc(WorkGrantsDoc, id);

            if (!isDeepStrictEqual(live.work, work) || (await workOpen(app, tx, id, work))) {
                return false;
            }

            const policies = await tx.doc(BotPoliciesDoc);

            await this.#revertWorkGrantInTx(id, live, await tx.doc(AgentDoc, id), policies);

            return true;
        }, context);

        if (cleared) {
            this.#turnToolsMemo.invalidate(id);
        }
    }

    async #revertWorkGrantInTx(
        id: ConversationId,
        record: WorkGrantState,
        state: AgentState,
        policies: Policies,
    ) {
        await this.#revertTurnGrantInTx(id, record, state, policies);
        delete record.turnKey;
        delete record.work;
        delete record.beneficiary;
        delete record.mcpPins;
    }

    /**
     * The chat's work grant while that work is what its live run does now (a brief, a result back to it, a worker's
     * message), still open. Its MCP entries count only at the generation, digest and access they were approved at.
     */
    async #activeWorkGrant(id: ConversationId, ctx: Context): Promise<WorkGrantState | undefined> {
        const app = this.#app;
        const record = await app.harness.snapshot(WorkGrantsDoc, id, ctx);
        const work = record?.work;

        if (
            work === undefined ||
            !(await app.harness.commit((tx) => workIsLive(app, tx, id, work), ctx))
        ) {
            return undefined;
        }

        if (record!.mcp.length === 0) {
            return record;
        }

        const pins = await this.mcpPins(record!.mcp, ctx);

        return {
            ...record!,
            mcp: record!.mcp.filter(
                (entry) => pins[entry] !== undefined && pins[entry] === record!.mcpPins?.[entry],
            ),
        };
    }

    /**
     * Each `server:tool` entry's binding now: its server generation, catalog digest, read or write class, approval
     * gate and destructive hint. An entry that resolves to no one tool has none, so it pins nothing.
     */
    async mcpPins(entries: readonly string[], ctx: Context): Promise<Record<string, string>> {
        const harness = this.#app.harness;
        const [settings, catalog] = await Promise.all([
            harness.snapshot(McpServersDoc, ctx),
            harness.snapshot(McpCatalogDoc, ctx),
        ]);
        const pins: Record<string, string> = {};

        for (const entry of entries) {
            const [server, tool, ...rest] = entry.split(":");
            const binding = settings?.servers.find((each) => each.enabled && each.name === server);
            const listed = catalog?.entries.find((each) => each.generation === binding?.generation);
            const row =
                rest.length === 0 && listed?.discovery.state === "discovered"
                    ? listed.tools?.find((each) => each.name === tool)
                    : undefined;

            if (binding !== undefined && row !== undefined) {
                pins[entry] = JSON.stringify([
                    binding.generation,
                    row.digest,
                    accessClassifierForServer(binding)(row),
                    binding.requireApproval === true,
                    row.destructiveHint === true,
                ]);
            }
        }

        return pins;
    }

    async grantPermanentCapability(
        user: User,
        anchorId: ConversationId,
        chatId: ConversationId,
        bot: BotProfile,
        grant: ResolvedCapabilityGrant,
        turnKey?: string,
    ): Promise<void> {
        await this.#oneSaveAtATime(bot.id, () =>
            this.#grantPermanentCapabilityLocked(user, anchorId, chatId, bot, grant, turnKey),
        );
    }

    /** Serialize concurrent permanent saves for the same bot so file CAS / policy snapshots never race. */
    async #oneSaveAtATime(botId: string, save: () => Promise<void>): Promise<void> {
        const prior = this.#permanentLocks.get(botId) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
            release = resolve;
        });

        this.#permanentLocks.set(botId, next);
        await prior.catch(() => {});

        try {
            await save();
        } finally {
            release();

            if (this.#permanentLocks.get(botId) === next) {
                this.#permanentLocks.delete(botId);
            }
        }
    }

    /** True when `bot` stores skill folders in an editable agent file (not Om, not file-less, not Nadi-override). */
    async canEditSkillFolders(anchorId: ConversationId, bot: BotProfile): Promise<boolean> {
        if (bot.main === true || bot.file === undefined || bot.fileClaimReleased === true) {
            return false;
        }

        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const current = this.#profilePolicy(bot, policies?.bots[bot.id] ?? {});

        if (current.override !== undefined) {
            return false;
        }

        return editableFile(current.live ?? this.#boundFile(anchorId, bot)) !== undefined;
    }

    #mergeSkillFolders(
        anchorId: ConversationId,
        folders: readonly string[],
        incoming: readonly string[],
    ): string[] | undefined {
        if (incoming.length === 0) {
            return undefined;
        }

        const project = this.#app.onHost(anchorId)
            ? skillCategoryRoots(this.#app.cwdOf(anchorId), this.#app.skillSources())
                  .filter(({ project }) => project === true)
                  .map(({ dir }) => dir)
            : [];
        const defaults = [...this.#app.defaultSkillDirs(), ...project];
        const places = this.#app.skillFolderPlaces();
        const home = this.#app.home;
        const next = [...folders];

        for (const folder of incoming) {
            if (!folderCovered(folder, next, places, defaults)) {
                next.push(
                    folder === home || folder.startsWith(home + sep)
                        ? `~${folder.slice(home.length)}`
                        : folder,
                );
            }
        }

        return next.length > folders.length ? next : undefined;
    }

    /**
     * Give a file bot skills from one or more folders (`folder` joins its skill folders atomically) and, if it lists
     * the skills it may use, add their names; a bot that may use all or all-but-some gets them from the folder alone.
     * Owner-only effects: callers are the owner's trust card and Om's bot_update.
     */
    async addSkills(
        user: User,
        anchorId: ConversationId,
        bot: BotProfile,
        names: readonly string[],
        folder?: string | readonly string[],
    ): Promise<void> {
        const incoming = folder === undefined ? [] : typeof folder === "string" ? [folder] : folder;

        await this.#saveSkillChange(user, anchorId, bot, (view, folders) => {
            const save: ToolSave = {};
            const nextFolders = this.#mergeSkillFolders(anchorId, folders, incoming);

            if (nextFolders !== undefined) {
                save.skillFolders = nextFolders;
            }

            if (view.mode === "allow") {
                save.skills = {
                    mode: "allow",
                    skills: [...new Set([...(view.skills ?? []), ...names])],
                    preloadSkills: [...view.preloadSkills],
                };
            } else if (view.mode === "deny") {
                const rest = view.excludeSkills.filter((name) => !names.includes(name));

                save.skills =
                    rest.length === 0
                        ? { mode: "all", preloadSkills: [...view.preloadSkills] }
                        : {
                              mode: "deny",
                              excludeSkills: rest,
                              preloadSkills: [...view.preloadSkills],
                          };
            }

            return save;
        });
    }

    /** Take skills from a file bot: off its allow-list, or onto its exclusions, never freezing "all" into a list. */
    async removeSkills(
        user: User,
        anchorId: ConversationId,
        bot: BotProfile,
        names: readonly string[],
    ): Promise<void> {
        await this.#saveSkillChange(user, anchorId, bot, (view) => ({
            skills:
                view.mode === "allow"
                    ? {
                          mode: "allow",
                          skills: (view.skills ?? []).filter((name) => !names.includes(name)),
                          preloadSkills: view.preloadSkills.filter((name) => !names.includes(name)),
                      }
                    : {
                          mode: "deny",
                          excludeSkills: [...new Set([...(view.excludeSkills ?? []), ...names])],
                          preloadSkills: view.preloadSkills.filter((name) => !names.includes(name)),
                      },
        }));
    }

    async #saveSkillChange(
        user: User,
        anchorId: ConversationId,
        bot: BotProfile,
        change: (
            view: ReturnType<typeof skillSettingsView>,
            folders: readonly string[],
        ) => ToolSave,
    ): Promise<void> {
        if (bot.main === true || bot.file === undefined || bot.fileClaimReleased === true) {
            throw new HttpError(
                409,
                `${bot.name} has no editable agent file: give it skills in Edit bot → Skills.`,
            );
        }

        await this.#oneSaveAtATime(bot.id, async () => {
            const defaults = await this.#resolvedDefaults(user, anchorId);
            const revision =
                defaults.profileDefaults.source === "file"
                    ? defaults.profileDefaults.file?.revision
                    : undefined;
            const view = skillSettingsView((await this.skillDefaults(bot)).selected);
            const save = change(view, this.#app.bots.boundAgentFile(bot)?.skillFolders ?? []);

            if (save.skills === undefined && save.skillFolders === undefined) {
                return;
            }

            await this.save(user, anchorId, {
                ...(revision === undefined ? {} : { revision }),
                ...save,
            });
        });
    }

    async #grantPermanentCapabilityLocked(
        user: User,
        originId: ConversationId,
        chatId: ConversationId,
        bot: BotProfile,
        grant: ResolvedCapabilityGrant,
        turnKey?: string,
    ): Promise<void> {
        const defaults = await this.#resolvedDefaults(user, originId);
        const fileRev =
            defaults.profileDefaults.source === "file"
                ? defaults.profileDefaults.file?.revision
                : undefined;
        const saveReq: ToolSave = fileRev === undefined ? {} : { revision: fileRev };

        if (grant.kind === "tool") {
            const local = defaults.profileDefaults;
            const excluded = (local.excludeTools ?? []).filter((name) => name !== grant.toolName);
            const isOptIn = new Set(defaultOptIns(bot.main === true)).has(grant.toolName);

            if (local.usesDefaults && !isOptIn) {
                saveReq.replaceLocal = true;
                saveReq.tools = null;

                if (excluded.length > 0) {
                    saveReq.excludeTools = excluded;
                }
            } else {
                const baseTools = local.usesDefaults
                    ? defaults.tools.filter((row) => row.on).map((row) => row.name)
                    : [...(local.tools ?? [])];

                saveReq.replaceLocal = true;
                saveReq.tools = [...new Set([...baseTools, grant.toolName])];

                if (!local.usesDefaults && (local.toolGroups?.length ?? 0) > 0) {
                    saveReq.toolGroups = [...local.toolGroups!];
                }

                if (excluded.length > 0) {
                    saveReq.excludeTools = excluded;
                }
            }
        } else if (grant.kind === "mcp") {
            const existing = [...(mcpOf(defaults.active) ?? [])];
            const deniesToDrop = new Set(grant.grants.map((g) => `!${g}`));
            const cleaned = existing.filter((entry) => !deniesToDrop.has(entry));

            saveReq.mcp = [...new Set([...cleaned, ...grant.grants])];
        } else if (grant.kind === "system") {
            saveReq.system = { [grant.systemKey]: true };
        } else if (grant.kind === "skill") {
            const currentSkills = await this.skillDefaults(bot);
            const view = skillSettingsView(currentSkills.selected);

            if (view.mode === "allow") {
                saveReq.skills = {
                    mode: "allow",
                    skills: [...new Set([...(view.skills ?? []), grant.skillName])],
                    preloadSkills: [...view.preloadSkills],
                };
            } else if (view.mode === "deny") {
                const nextDeny = view.excludeSkills.filter((name) => name !== grant.skillName);

                saveReq.skills =
                    nextDeny.length === 0
                        ? { mode: "all", preloadSkills: [...view.preloadSkills] }
                        : {
                              mode: "deny",
                              excludeSkills: nextDeny,
                              preloadSkills: [...view.preloadSkills],
                          };
            }
        }

        await this.save(user, originId, saveReq);

        // If the request came from a fresh chat or group room rather than the anchor, activate immediately on this turn too.
        if (chatId !== originId && turnKey !== undefined) {
            await this.applyTurnGrant(chatId, turnKey, grant);
        }
    }

    async apply(tx: Tx, id: ConversationId, bot: BotProfile, change: PolicyChange): Promise<void> {
        const doc = await tx.doc(BotPoliciesDoc);
        const { bots, sessionFile } = doc;
        const previous = bots[bot.id] ?? {};
        const next = this.#updatePolicy(previous, change, bot);
        const local = sessionFile?.[String(id)];

        bots[bot.id] = next;

        const followed = this.#resolveKnownFollower(id, bot, next, local);

        if (followed !== undefined) {
            const original = local ?? previous;
            const settings = this.#updatePolicy(original, change, bot);

            return this.#setTemplateProjection(tx, doc, id, bot, followed, original, settings);
        }

        const effective = local === undefined ? next : this.#updatePolicy(local, change, bot);

        if (sessionFile !== undefined && local !== undefined) {
            sessionFile[String(id)] = effective;
        }

        await this.#projectOriginal(tx, id, bot, effective, local ?? previous);
        await this.#syncLiveFresh(tx, doc, id);
    }

    #updatePolicy(previous: BotToolPolicy, change: PolicyChange, bot: BotProfile) {
        const next = nextPolicy(previous, change);
        const fileApplied =
            localSource(next) === "file" &&
            (change.file !== undefined ||
                change.fileLocal !== undefined ||
                change.fileFields?.local === true);

        if (fileApplied || change.local !== undefined || change.override === null) {
            this.#projectLocal(next, bot);
        }

        return next;
    }

    #generatedGroups(installed = this.#installedLocal()) {
        return generatedGroups(this.#app.loader.pluginTools(), installed);
    }

    #localRows(selection: LocalToolSelection | undefined, installed: Set<string>) {
        const app = this.#app;

        return localRows(
            selection,
            groupCatalogue(app.config.toolGroups, app.loader.toolGroups()),
            this.#generatedGroups(installed),
        );
    }

    #installedLocal() {
        return new Set(
            this.#app
                .registeredTools()
                .filter(
                    ({ extension }) =>
                        !isBotOnlyExtension(extension.name) ||
                        extension.name === "noid-evals" ||
                        extension.name === IMAGE_EXTENSION,
                )
                .map(({ tool }) => tool.name)
                .filter(isWorkingTool),
        );
    }

    #pickerTools(bot: BotProfile, policy: BotToolPolicy, installed: Set<string>) {
        const selection = localSelection(policy);
        const checked = legacyLocalTools(selection);
        const excluded = selection?.defaultTools === true ? selection.excludeTools : undefined;
        const optIns = new Set(defaultOptIns(bot.main === true));
        const known = [...new Set([...installed, ...BUILT_IN_TOOLS, ...(checked ?? [])])];

        return known
            .filter(isWorkingTool)
            .sort()
            .map((name) => {
                const isInstalled = installed.has(name);
                const defaultOn = isInstalled && !optIns.has(name);

                return {
                    name,
                    ...(isInstalled ? { defaultOn, templateEligible: templateToolName(name) } : {}),
                    on: checked?.includes(name) ?? (defaultOn && !excluded?.includes(name)),
                    available: isInstalled || hostMaintenanceTool(name, bot),
                };
            });
    }

    #projectLocal(policy: BotToolPolicy, bot?: BotProfile) {
        const selection = localSelection(policy);

        if (!usesGroups(selection)) {
            delete policy.projectedTools;

            if (selection?.defaultTools === true && selection.excludeTools?.length) {
                policy.localOrigins = selection.excludeTools
                    .filter(isWorkingTool)
                    .map((name) => [name, "excluded"] as [string, ToolProvenance]);
            } else {
                delete policy.localOrigins;
            }

            return policy;
        }

        const installed = this.#installedLocal();
        const { rows } = this.#localRows(selection, installed);
        const chosen = [...rows].filter(
            ([name, via]) =>
                via[0] !== "excluded" &&
                (installed.has(name) || (via[0] === "explicit" && hostMaintenanceTool(name, bot))),
        );

        if (chosen.length > MAX_EXPANDED_TOOLS) {
            throw new HttpError(
                409,
                `This bot's groups expand to more than ${MAX_EXPANDED_TOOLS} installed tools.`,
            );
        }

        policy.projectedTools = chosen.map(([name]) => name);
        const excluded = [...rows].filter(
            ([name, via]) => isWorkingTool(name) && via[0] === "excluded",
        );

        policy.localOrigins = [...chosen, ...excluded].map(([name, via]) => [name, via[0]!]);

        return policy;
    }

    /** An agent file's local tools as a bot from it gets them; undefined when the file selects none. */
    fileLocalTools(selection: ToolSelection): string[] | undefined {
        return concreteTools(this.#projectLocal({ file: selection }));
    }

    /** Project a preview file without a bot binding, session, or MCP catalogue. */
    trialProfile(
        file: AgentFile | undefined,
        identity: Pick<BotProfile, "name" | "role" | "id" | "kind">,
        mode?: VisionMode,
    ) {
        const bot: BotProfile = { ...identity, color: "#000000" };
        const base = { file: file?.toolSelection };
        const policy =
            file?.templateMode === "follow"
                ? this.#followedPolicy(
                      bot,
                      base,
                      file,
                      followRecipes(readTemplates(this.#app.home)),
                  )
                : this.#projectLocal(base, bot);
        const { filter } = resolveToolProjection(bot, policy);
        const installed = new Map(
            this.#app.registeredTools().map(({ tool, extension }) => [tool.name, extension.name]),
        );
        const tools = Array.isArray(filter)
            ? [...filter]
            : [...installed.keys()].filter(
                  (name) => notMcpTool(name) && name !== "eval_mcp" && permits(filter, name),
              );

        if (
            mode === "on-demand" &&
            !permits(filter, VISION_TOOL) &&
            visionEligible(policy, filter)
        ) {
            tools.push(VISION_TOOL);
        }

        return {
            tools,
            installed,
            unprojected: policy.file?.tools?.filter((name) => !tools.includes(name)) ?? [],
            mcp: mcpOf(policy) ?? [],
            codemodeTools: codemodeOf(policy) ?? [],
        };
    }

    trialHidden(tools: string[], names: string[], extensions: string[]) {
        return localCodemodeRemovals(this.#app, { tools, extensions }, names);
    }

    async initChatSearch(tx: Tx, id: ConversationId) {
        if (this.#app.config.deferredTools.includes(CHAT_SEARCH_TOOL)) {
            projectChatSearch(this.#app, await tx.doc(AgentDoc, id));
        }
    }

    /** Refresh older stored selections before comparing saved policies with agent files. */
    async restoreToolSelections(agents: ReadonlyMap<ConversationId, AgentState>) {
        const deferred = this.#app.config.deferredTools.includes(CHAT_SEARCH_TOOL);

        await this.#app.harness.commit(async (tx) => {
            const policies = await tx.doc(BotPoliciesDoc);

            renameSavedGroups(policies);
            renameIntercomPolicies(policies, (await tx.doc(SessionsDoc)).items);

            // Recovery already loaded every AgentDoc, including frozen chats that declaration sync skips.
            for (const [id, agent] of agents) {
                if (agentIntercomLists(agent).some((names) => names?.includes("bot_message"))) {
                    const draft = await tx.doc(AgentDoc, id);

                    for (const names of agentIntercomLists(draft)) {
                        renameIntercomList(names);
                    }
                }

                // Unlike catalogue-based sync, this also reaches native task-owned conversations.
                if (needsChatSearch(agent, deferred) && !this.#isEvalSource(id, agent)) {
                    projectChatSearch(this.#app, await tx.doc(AgentDoc, id));
                }
            }
        }, context);
    }

    async resyncDeclarations() {
        await this.#app.harness.commit(async (tx) => {
            await this.#syncLiveFresh(tx, await tx.doc(BotPoliciesDoc));
        }, context);
        await this.resyncCodemode();
        await this.resyncVision();
        await this.reconcileHistoryExposure();
    }

    // Change only the derived vision grant, not the bot's saved selection or other session tools.
    #projectVision(
        state: AgentState,
        bot: BotProfile,
        policy: BotToolPolicy,
        filter: AgentState["tools"],
    ) {
        if (permits(filter, VISION_TOOL)) {
            return false;
        }

        // The registry decides whether the selected name exists; it need not be reprojected on a toggle.
        const enabled = permits(state.tools, "read") && autoVision(this.#app, bot, policy, filter);

        if (permits(state.tools, VISION_TOOL) !== enabled) {
            selectTools(state, [VISION_TOOL], enabled);

            return true;
        }

        return false;
    }

    /** Keep open bot chats in step with the live function setting, even when their tools are frozen. */
    async resyncVision() {
        const app = this.#app;

        await app.harness.commit(async (tx) => {
            const policies = await tx.doc(BotPoliciesDoc);
            const { items } = await tx.doc(SessionsDoc);

            for (const [key, meta] of Object.entries(items)) {
                if (meta.bot === undefined && meta.profileSession === undefined) {
                    continue;
                }

                const id = Number(key) as unknown as ConversationId;
                const origin = app.bots.toolOrigin(id);

                if (origin?.bot === undefined || origin.id !== id) {
                    continue;
                }

                const policy =
                    this.#liveChatPolicy(origin, policies) ?? policyFor(origin, policies);
                const { filter } = resolveToolProjection(
                    origin.bot,
                    policy,
                    false,
                    origin.fresh !== undefined,
                );

                if (!permits(filter, VISION_TOOL)) {
                    const state = await tx.doc(AgentDoc, id);

                    if (this.#projectVision(state, origin.bot, policy, filter)) {
                        projectCodemode(app, state, policy);
                    }
                }
            }
        }, context);
    }

    /** Reconcile the stored declaration filter before work resumes and when either control is toggled. */
    async resyncCodemode() {
        await this.#app.harness.commit(async (tx) => {
            const policies = await tx.doc(BotPoliciesDoc);
            const { items } = await tx.doc(SessionsDoc);

            for (const [key, meta] of Object.entries(items)) {
                const policy = storedDeclarationPolicy(meta, key, policies);

                if (policy !== undefined && codemodeOf(policy)?.length) {
                    const state = await tx.doc(AgentDoc, Number(key) as unknown as ConversationId);

                    projectCodemode(this.#app, state, policy);
                }
            }
        }, context);
    }

    async syncMcpCatalog(tx: Tx) {
        const policies = await tx.doc(BotPoliciesDoc);
        const { items } = await tx.doc(SessionsDoc);

        for (const [key, meta] of Object.entries(items)) {
            const id = Number(key) as unknown as ConversationId;

            const fork = meta.forkedFrom?.ownerBot;

            if (fork !== undefined && !this.#app.ownerForkAllowsTool(id, "mcp")) {
                continue;
            }

            const origin =
                (fork ?? meta.profileSession) ? this.#app.bots.toolOrigin(id) : undefined;
            const live = this.#liveChatPolicy(origin, policies);
            const policy = live ?? storedDeclarationPolicy(meta, key, policies);

            if (policy !== undefined && (live !== undefined || mcpOf(policy)?.length)) {
                await syncBotMcpAgentState(tx, id, policy, this.#app.mcp);
            }
        }
    }

    /** A new root gets its own policy, not a reference to the original chat's mutable settings. */
    async applyFresh(
        tx: Tx,
        id: ConversationId,
        bot: BotProfile,
        file?: ToolSelection,
    ): Promise<BotToolPolicy> {
        const doc = await tx.doc(BotPoliciesDoc);
        const policy = freezePolicy(bot, this.#freshBase(bot, doc, file));
        const state = await tx.doc(AgentDoc, id);

        const delegation = this.#delegationEnabled(bot, policy, doc.bots[bot.id]);
        const { filter } = resolveToolProjection(bot, policy, false, false, delegation);

        state.tools = filter;
        projectImageExtension(state);
        delete state.modelTools;
        this.#projectVision(state, bot, policy, filter);
        const want = [GUARD, SESSION_TOOLS_EXTENSION, "noid-evals"];
        const extensions = state.extensions;

        state.extensions = Array.isArray(extensions)
            ? [...new Set([...extensions, ...want])]
            : {
                  add: [...new Set([...(extensions?.add ?? []), ...want])],
                  remove: (extensions?.remove ?? []).filter((name) => !want.includes(name)),
              };

        if (policy.fileSettings === true) {
            selectTools(state, ["bot_settings"], true);
        }

        if (delegation) {
            addBotExtension(state, "noid-delegations");
        }

        await syncBotMcpAgentState(tx, id, policy, this.#app.mcp);
        projectCodemode(this.#app, state, policy);

        return policy;
    }

    #freshBase(bot: BotProfile, doc: Policies, file?: ToolSelection) {
        const saved = doc.bots[bot.id] ?? {};
        const base = { ...saved, file };
        const origin = this.#app.bots
            .list({ archived: true })
            .find((entry) => entry.bot.id === bot.id);

        if (origin === undefined) {
            return this.#projectLocal(base);
        }

        const anchor = origin.conversationId;
        const previous = doc.sessionFile?.[String(anchor)];

        return this.#resolveFollower(anchor, bot, saved, previous) ?? this.#projectLocal(base);
    }

    async enableFreshSettings(id: ConversationId, bot: BotProfile) {
        const frozen = this.#app.sessionMeta(id)?.profileSession?.tools;

        await this.#app.harness.commit(async (tx) => {
            const live = (await tx.doc(BotPoliciesDoc)).bots[bot.id];

            selectTools(
                await tx.doc(AgentDoc, id),
                ["bot_settings"],
                freshSettingsAllowed(frozen, live),
            );
        }, context);
    }

    #delegationEnabled(
        bot: BotProfile,
        policy: BotToolPolicy,
        saved: BotToolPolicy | undefined,
        fork?: SessionMeta,
    ) {
        const list = this.#app.bots.delegatesOf(bot, storedDelegates(bot, saved));

        return capabilityOf(policy, "mail") !== false && hasDelegates(forkDelegates(list, fork));
    }

    /** Scan and explicit list writes both refresh the original and the existing profile chats. */
    async syncDelegationTools(only?: string) {
        await this.#app.harness.commit(async (tx) => {
            const policies = await tx.doc(BotPoliciesDoc);
            const recipients = new Map<string, ToolSelection["delegates"]>();
            const app = this.#app;

            for (const [key, meta] of Object.entries(app.sessionCatalogue())) {
                const fork = meta.forkedFrom?.ownerBot;

                if (
                    meta.bot === undefined &&
                    meta.profileSession === undefined &&
                    fork === undefined
                ) {
                    continue;
                }

                const id = Number(key) as unknown as ConversationId;
                const origin = app.bots.toolOrigin(id);

                if (origin?.bot === undefined) {
                    continue;
                }

                const { bot } = origin;

                if (
                    (fork !== undefined && !app.ownerForkAllowsTool(id, "bot_delegate")) ||
                    (only === undefined ? bot.file === undefined : bot.id !== only)
                ) {
                    continue;
                }

                const live = policies.bots[bot.id];

                if (!recipients.has(bot.id)) {
                    recipients.set(bot.id, app.bots.delegatesOf(bot, storedDelegates(bot, live)));
                }

                const delegates = recipients.get(bot.id);
                const enabled =
                    capabilityOf(this.#currentPolicy(origin, policies), "mail") !== false &&
                    hasDelegates(forkDelegates(delegates, meta));

                if (meta.bot !== undefined && bot.main !== true) {
                    saveDelegates(live?.file, delegates);
                }

                const state = await tx.doc(AgentDoc, id);

                projectDelegationTools(state, enabled);
            }
        }, context);
    }

    async reloadFile(
        tx: Tx,
        id: ConversationId,
        bot: BotProfile,
        file: ToolSelection,
        fresh: boolean,
    ) {
        const doc = await tx.doc(BotPoliciesDoc);
        const previous =
            (await tx.doc(SessionsDoc)).items[String(id)]?.profileSession?.tools ??
            doc.sessionFile?.[String(id)] ??
            doc.bots[bot.id] ??
            {};
        const filePolicy = this.#reloadBase(id, bot, doc, file);
        const policy = fresh ? freezePolicy(bot, filePolicy) : filePolicy;

        policy.reloadedFromFile = true;
        const state = await tx.doc(AgentDoc, id);

        const delegation = this.#delegationEnabled(bot, policy, doc.bots[bot.id]);
        const { filter } = resolveToolProjection(bot, policy, false, fresh, delegation);

        state.tools = filter;
        projectImageExtension(state);
        this.#projectVision(state, bot, policy, filter);

        if (fresh && freshSettingsAllowed(policy, doc.bots[bot.id])) {
            selectTools(state, ["bot_settings"], true);
        }

        if (delegation) {
            addBotExtension(state, "noid-delegations");
        }

        await syncBotMcpAgentState(tx, id, policy, this.#app.mcp);
        projectCodemode(this.#app, state, policy, previous);

        if (!fresh) {
            doc.sessionFile ??= {};
            doc.sessionFile[String(id)] = policy;
        }

        return policy;
    }

    #reloadBase(id: ConversationId, bot: BotProfile, doc: Policies, file: ToolSelection) {
        const fresh = this.#app.bots.toolOrigin(id)?.fresh;
        const anchor = fresh === undefined ? id : (fresh.anchor as ConversationId);
        const saved = doc.bots[bot.id] ?? {};
        const previous = doc.sessionFile?.[String(anchor)];

        return (
            this.#resolveFollower(anchor, bot, saved, previous) ??
            this.#projectLocal({ file }, fresh === undefined ? bot : undefined)
        );
    }

    async unavailableFile(id: ConversationId, bot: BotProfile): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const { bots, sessionFile } = await tx.doc(BotPoliciesDoc);

            if (sessionFile?.[String(id)] === undefined && bots[bot.id]?.file === undefined) {
                await this.apply(tx, id, bot, { file: { tools: [], skills: [] } });
            }
        }, context);
    }

    async #resolvedDefaults(user: User, id: ConversationId) {
        const bot = this.#ownedBot(user, id);
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const saved = policyFor({ id, bot, forked: false }, policies);
        const raw = this.#profilePolicy(bot, policies?.bots[bot.id] ?? {});
        const binding =
            fileOwnsTemplate(bot) && raw.live === undefined
                ? unavailableBinding(saved.templateProjection)
                : this.#profileBinding(bot, raw);
        const templateFile = readTemplates(this.#app.home);
        const recipes =
            binding.templateMode === "follow"
                ? followRecipes(templateFile)
                : templateFile.templates;
        const defaults =
            binding.templateMode === "follow"
                ? { ...this.#followedPolicy(bot, raw, binding, recipes), live: raw.live }
                : raw;
        const delegation = this.#delegationEnabled(bot, defaults, raw);
        const projection = resolveToolProjection(bot, defaults, false, false, delegation);
        const installed = this.#installedLocal();
        const profileDefaults = this.#profileDefaults(bot, defaults, installed);
        const tools = this.#pickerTools(bot, defaults, installed);
        const active = this.#runtimePolicy({ id, bot, forked: false }, policies);
        const allowedSkills = skillSelection(policySkills(saved));

        return {
            bot,
            policies,
            raw,
            binding,
            recipes,
            defaults,
            projection,
            profileDefaults,
            tools,
            active,
            allowedSkills,
        };
    }

    async view(
        user: User,
        id: ConversationId,
        chatId?: ConversationId,
        template?: { id: string; mode: string | null },
    ) {
        const {
            bot,
            policies,
            raw,
            binding,
            recipes,
            defaults,
            projection: { system, filter },
            profileDefaults,
            tools,
            active,
            allowedSkills,
        } = await this.#resolvedDefaults(user, id);
        const grants = mcpOf(active) ?? [];
        const mcp = await this.#app.mcp.list();
        const mcpEnabled = this.#app.mcp.isEnabled();
        const mcpCatalogue = mcpRecommendations(mcpEnabled, mcp);
        const instructions = await this.#viewInstructions(id, bot, defaults.live);

        return {
            ...(await this.#exposure(id, active, grants)),
            source: profileDefaults.source,
            usesDefaults: profileDefaults.usesDefaults,
            instructions,
            delegation: this.#delegationView(user, id, bot, raw.live, policies),
            tools,
            system,
            fileCapabilities:
                localSource(defaults) === "file"
                    ? (defaults.file?.tools ?? []).filter(
                          (name) =>
                              name !== CHAT_SEARCH_TOOL &&
                              systemTools.has(name) &&
                              permits(filter, name),
                      )
                    : [],
            profileDefaults: {
                ...profileDefaults,
                ...mcpPickerGrants(mcpOf(defaults) ?? [], mcpCatalogue),
                ...this.#templateLabel(binding, recipes, defaults.unresolvedTemplate === true),
            },
            ...(await this.#templatePreview(id, bot, defaults, template, policies, mcp)),
            ...(chatId === undefined ? {} : await this.#chatView(user, chatId, bot, policies)),
            computer: bot.kind === "computer",
            mcp: {
                grants,
                enabled: mcpEnabled,
                ...mcp,
            },
            ...(Array.isArray(allowedSkills)
                ? { skills: await this.#skillStatus(id, allowedSkills) }
                : {}),
        };
    }

    #delegationView(
        user: User,
        id: ConversationId,
        bot: BotProfile,
        file: AgentFile | undefined,
        policies: Policies | undefined,
    ) {
        const app = this.#app;
        const recipients =
            app.bots.delegatesOf(bot, storedDelegates(bot, policies?.bots[bot.id])) ?? [];
        let revision: string | undefined;

        if (!this.#delegationAnchorAvailable(id, bot)) {
            return { recipients, incoming: [], editable: false, revision };
        }

        if (file !== undefined) {
            try {
                revision = this.#editableDelegationFile(id, bot, file)?.revision;
            } catch {
                // A policy can be readable without being writable.
            }
        }

        return {
            recipients,
            incoming: app.bots.delegationSenders(user, bot, policies?.bots ?? {}),
            editable: revision !== undefined || (bot.file === undefined && bot.main !== true),
            revision,
        };
    }

    #editableDelegationFile(id: ConversationId, bot: BotProfile, file: AgentFile) {
        const app = this.#app;
        const { path } = file;

        try {
            if (!app.bots.agentFolders().includes(dirname(path)) || lstatSync(path).nlink !== 1) {
                return undefined;
            }
        } catch (error) {
            throw fileSaveConflict(error);
        }

        checkAgentFileFolder(file, bot.kind, app.cwdOf(id));

        return editableFile(file);
    }

    async #viewInstructions(id: ConversationId, bot: BotProfile, live?: AgentFile) {
        const body = live?.instructions;

        if (body !== undefined && (body !== "" || bot.main !== true)) {
            return body;
        }

        return (await this.#app.agentState(id))?.instructions ?? "";
    }

    async skillDefaults(bot: BotProfile) {
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const current = this.#profilePolicy(bot, policies?.bots[bot.id] ?? {});
        const target =
            bot.main === true || current.override !== undefined
                ? undefined
                : editableFile(current.live);

        const fileKeys = current.live?.fileKeys;

        return {
            selected: policySkills(current),
            mcpGrants: mcpOf(current) ?? [],
            revision: target?.revision,
            notices: current.live?.settingsNotices ?? [],
            fileKeys: fileKeys && { skills: fileKeys.skills },
            fileUnavailable: bot.file !== undefined && current.live === undefined,
            skillFolders: current.live?.skillFolders ?? [],
        };
    }

    #profilePolicy(bot: BotProfile, saved: BotToolPolicy) {
        const live = this.#app.bots.boundAgentFile(bot);

        return { ...saved, file: live?.toolSelection ?? saved.file, live };
    }

    #profileDefaults(
        bot: BotProfile,
        current: BotToolPolicy & { live?: AgentFile },
        installed: Set<string>,
    ) {
        const { live } = current;
        const selection = localSelection(current);
        const { rows, missingGroups } = this.#localRows(selection, installed);
        const { tools, toolGroups, excludeTools, defaultTools } = selection ?? {};
        const usesDefaults =
            defaultTools === true || (tools === undefined && !usesGroups(selection));
        const file = this.#fileRevision(live, bot.main === true);

        return {
            source: file?.readOnly === true ? "nadi" : settingsSource(current),
            migration:
                file?.revision === undefined
                    ? undefined
                    : migrationView(bot, current, file.revision),
            skills: skillSettingsView(policySkills(current)),
            notices: live?.settingsNotices ?? [],
            fileKeys: live?.fileKeys,
            usesDefaults,
            tools,
            toolGroups,
            excludeTools,
            followedPluginGroups: (toolGroups ?? [])
                .filter(isPluginSelector)
                .map((id) => ({ id, mode: "follow" as const })),
            missingGroups,
            rows: [...rows]
                .filter(([name]) => isWorkingTool(name))
                .map(([name, provenance]) => ({
                    name,
                    provenance,
                    available:
                        installed.has(name) ||
                        (provenance[0] === "explicit" && hostMaintenanceTool(name, bot)),
                })),
            system: resolveToolProjection(bot, current).system,
            mcpGrants: mcpOf(current) ?? [],
            codemodeTools: codemodeOf(current) ?? [],
            file,
            fileUnavailable: bot.file !== undefined && live === undefined,
        };
    }

    #fileRevision(
        file?: AgentFile,
        readOnly = false,
    ): (LocalToolSelection & { revision?: string; readOnly?: true }) | undefined {
        if (file === undefined) {
            return undefined;
        }

        if (readOnly) {
            return { ...parseLocalTools(file.toolSelection), readOnly: true };
        }

        try {
            const target = editableFile(file);

            if (target === undefined) {
                return { ...parseLocalTools(file.toolSelection), readOnly: true };
            }

            const { revision, source } = target;

            const { toolSelection } = agentFilePolicy(agentFrontmatter(source).frontmatter);
            const { tools, toolGroups, excludeTools } = toolSelection;

            return { revision, tools, toolGroups, excludeTools };
        } catch {
            return undefined; // The file is usable by existing chats but is not writable through CAS.
        }
    }

    async #chatView(
        user: User,
        id: ConversationId,
        bot: BotProfile,
        policies: Policies | undefined,
    ) {
        const app = this.#app;
        const origin = this.#checkedChat(user, id, bot);
        const policy = this.#currentPolicy(origin, policies);
        const agent = await (await app.conversation(id)).agent(context);
        const state = await app.agentState(id);
        const own = isFullBotChat(app, id, origin.id);
        const grantSets = own ? [mcpOf(policy) ?? []] : [];
        const hidden = await app.mcp.hiddenToolsAll(grantSets);
        const exposure = toolSummary(agent, await this.allows(id, context), hidden);
        const origins = own ? policy.localOrigins : undefined;
        const tools = chatToolRows(origins, state?.tools, agent, exposure, hidden);
        const delegateTool = tools.find(({ name }) => name === "bot_delegate");

        return {
            thisChat: {
                conversationId: id,
                source: settingsSource(policy, bot.main),
                reason:
                    id === origin.id && policy.reloadedFromFile ? "reloaded-agent-file" : undefined,
                usesDefaults: !Array.isArray(state?.tools),
                tools,
                summary: exposure.summary,
            },
            delegationReadiness: {
                delegates:
                    forkDelegates(
                        app.bots.delegatesOf(bot, storedDelegates(bot, policies?.bots[bot.id])),
                        app.sessionMeta(id),
                    ) ?? [],
                mail: own && mailCapability(bot, policy, !!origin.fresh && !origin.forkAnchor),
                botDelegate: delegateTool?.state ?? "unavailable",
            },
        };
    }

    #checkedChat(user: User, id: ConversationId, bot: BotProfile) {
        const app = this.#app;
        const origin = app.bots.toolOrigin(id);

        app.requireSee(user, id);

        if (
            origin?.bot?.id !== bot.id ||
            app.sessionMeta(id) === undefined ||
            app.parentOf(id) !== undefined
        ) {
            throw new HttpError(404, "Not a chat of this bot.");
        }

        return origin;
    }

    /** The original session's local tools now: the `original` side of the template preview's comparison. */
    async originalTools(id: ConversationId, bot: BotProfile): Promise<string[]> {
        const inputs = await this.#templateInputs();

        return this.#project(bot, policyFor({ id, bot, forked: false }, inputs.policies), inputs)
            .local;
    }

    /** Owner-only entry from the existing 1:1 Tools diagnosis. */
    chatCapabilities(user: User, id: ConversationId, chat = id) {
        this.#checkedChat(user, chat, this.#ownedBot(user, id));

        return this.roomCapabilities(chat);
    }

    /** The caller has already checked owner access and resolved the room (or its initial bot profile). */
    async roomCapabilities(id: ConversationId, group = false) {
        const app = this.#app;
        const [agent, allowed] = await Promise.all([
            app.conversation(id).then((conversation) => conversation.agent(context)),
            this.allows(id, context),
        ]);
        const decide = this.#capabilityLookup(id, agent, allowed, group);

        return ROOM_CAPABILITIES.map(([label, tool]) => {
            const decision = decide(tool);
            const off = app.loader.disabledToolModule(tool) !== undefined;
            const blocker = decision.reasons[0];
            const unavailable = decision.exposure === "unavailable";
            const roomIntercom = group && tool === "bot_intercom";
            const turnNote = roomIntercom
                ? "Group: list and send corrections to your own live tasks by receipt only. No direct mail."
                : "Turn eligibility is checked when called.";

            return {
                label: roomIntercom ? "Bot intercom" : label,
                tool,
                status:
                    blocker || off || unavailable ? "Blocked" : exposureLabel(decision.exposure),
                reason:
                    blocker ??
                    (off
                        ? "Extension is off."
                        : unavailable
                          ? "Not exposed in this room."
                          : decision.turnGuarded
                            ? turnNote
                            : undefined),
                action: off ? "extensions" : "bot_tools",
            };
        });
    }

    #capabilityLookup(
        id: ConversationId,
        agent: Agent,
        allowed: (tool: string) => boolean,
        group: boolean,
    ) {
        const app = this.#app;
        const exposure = toolSummary(agent, allowed, []);

        return (tool: string, extra?: Parameters<typeof decideCapability>[0], op?: string) =>
            decideCapability(
                {
                    granted: allowed,
                    placed: (name) => this.#hostPilotAllows(id, name),
                    exposure: (name) => diagnosticExposure(name, exposure),
                    turnGuarded: (name) =>
                        (this.#movedHostOrigin(id) && hostTools.has(name)) ||
                        (app.onHost(id) && name === VISION_TOOL) ||
                        (group && name === "bot_intercom"),
                    blocked: (name) => roomCapabilityBlock(name, app.onHost(id)),
                    ...extra,
                },
                tool,
                op,
            );
    }

    /** Inspect this turn only. No raw MCP catalog or other bot's grants enter the lookup. */
    async inspectToolSearch(
        id: ConversationId,
        taskId: TaskId,
        query: string,
        agent: Agent,
        allowed: (tool: string) => boolean,
        ctx: Context,
    ) {
        const app = this.#app;

        if (app.isEvalConversation(id)) {
            return { canLoad: allowed, notes: () => [] };
        }

        const group = app.sessionMeta(app.rootOf(id))?.groupRoom !== undefined;
        const decide = this.#capabilityLookup(id, agent, allowed, group);
        const origin = app.bots.toolOrigin(id);
        const facts = await app.turnFacts(id, taskId);
        const turnTools = await this.inspectTurnTools(
            id,
            taskId,
            "tool",
            agent.deferred.map(({ name }) => name),
            ctx,
            { allowed },
        );

        const canLoad = (name: string) => {
            if (!turnTools.allowed(name)) {
                return false;
            }

            // Some delegated Antigravity operations remain valid. Don't hide that schema unless all are blocked.
            if (name !== "antigravity") {
                return true;
            }

            return decide(name, { turn: { facts } }, "list").availability !== "denied";
        };

        if (!origin?.bot || !facts?.automation || facts.origin === "external-or-guest") {
            return { canLoad, notes: () => [] };
        }

        const names = searchCapabilityNames(query);
        const policies = await app.harness.snapshot(BotPoliciesDoc, ctx);
        const grants = isFullBotChat(app, id, origin.id)
            ? mcpOf(this.#currentPolicy(origin, policies))
            : undefined;
        const entries = names.flatMap((name) => {
            const tool = name === "camofox" ? "browser" : name;
            const builtin = BUILT_IN_TOOLS.has(tool);
            const excluded = !builtin && app.mcp.excluded(grants, tool);

            if (!excluded && !builtin) {
                return [];
            }

            const decision = decide(tool, {
                turn: { facts },
                ...(excluded ? { blocked: () => "Excluded by this bot’s MCP policy." } : {}),
            });

            return [{ name, tool, decision }];
        });

        return {
            canLoad,
            notes: (missed: boolean) => {
                const owner = ownerOf(app);

                return owner && isPrivateOwnerChat(app, owner, id)
                    ? searchCapabilityNotes(entries, missed)
                    : [];
            },
        };
    }

    /** A catalogue explanation, not a simulated turn or tool call. */
    async diagnose(
        user: User,
        id: ConversationId,
        query: { tool: string | null; q: string | null; picker?: boolean; chat?: ConversationId },
    ) {
        const bot = this.#ownedBot(user, id);
        const chat = query.chat ?? id;
        const origin = this.#checkedChat(user, chat, bot);
        const app = this.#app;
        const policies = await app.harness.snapshot(BotPoliciesDoc, context);
        const [agent, allowed, granted, listing] = await Promise.all([
            app.conversation(chat).then((conversation) => conversation.agent(context)),
            this.allows(chat, context),
            this.#normalTools(chat, context, policies, false),
            app.mcp.list(),
        ]);
        const liveChat = this.#liveChatPolicy(origin, policies);
        const policy = liveChat ?? this.#runtimePolicy(origin, policies);
        const exposure = toolSummary(agent, allowed, []);
        const retained = new Map(
            listing.servers.flatMap(({ name: server, discovery, tools }) =>
                discovery?.state === "discovered"
                    ? (tools ?? []).map(
                          ({ name }) =>
                              [createMcpToolName(server, name), { server, name }] as const,
                      )
                    : [],
            ),
        );
        const known = new Set([
            ...BUILT_IN_TOOLS,
            ...app.registeredTools().map(({ tool }) => tool.name),
            ...retained.keys(),
        ]);
        const report = this.#diagnosticReporter(
            bot,
            id,
            chat,
            origin,
            policy,
            policies,
            liveChat !== undefined,
            {
                exposure,
                granted,
                known,
                retained,
            },
        );

        if (query.tool !== null) {
            return report(query.tool);
        }

        if (query.picker) {
            // Return only placement/runtime blockers, keyed by the raw grant for MCP rows.
            const blockers = [...known].flatMap((name) => {
                const blocker = report(name).blockers.find(({ code }) =>
                    ["extension_off", "placement", "not_exposed"].includes(code),
                );
                const mcp = retained.get(name);
                const grant = mcp ? `${mcp.server}:${mcp.name}` : name;

                return blocker ? [[grant, blocker.reason] as const] : [];
            });

            return { blockers: Object.fromEntries(blockers) };
        }

        const q = query.q?.trim().toLowerCase() ?? "";
        const matches = [...known].filter((name) => name.toLowerCase().includes(q)).sort();

        return { tools: matches.slice(0, 100).map(report), total: matches.length };
    }

    #diagnosticReporter(
        bot: BotProfile,
        id: ConversationId,
        chat: ConversationId,
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        policy: BotToolPolicy,
        policies: Policies | undefined,
        liveChat: boolean,
        catalogue: {
            exposure: ReturnType<typeof toolSummary>;
            granted: (tool: string) => boolean;
            known: Set<string>;
            retained: Map<string, { server: string; name: string }>;
        },
    ) {
        const app = this.#app;
        const own = isFullBotChat(app, chat, origin.id);
        const onHost = app.onHost(chat);
        const isHostBot = bot.kind === "host";
        const movedHost = this.#movedHostOrigin(chat);
        const mcpOff = app.loader.disabledModuleTitle(MCP_FILE);
        const frozen = chat !== id && origin.fresh !== undefined && own && !liveChat;
        const source = this.#diagnosticSource(id, bot, frozen ? undefined : policy, policies);
        const currentGrants = frozen
            ? diagnosticFreshGrants(source.policy, resolveToolProjection(bot, source.policy).filter)
            : () => false;

        return (tool: string) => {
            const mcp = catalogue.retained.get(tool);
            const retainedGrant =
                mcp !== undefined && own && matchMcpGrants(mcpOf(policy), mcp.server, mcp.name);
            const desktopLimited =
                tool === "desktop" && isHostBot && capabilityOf(policy, "desktop") !== false;
            const pilotAllows = this.#hostPilotAllows(chat, tool);
            const input: DiagnosisInput = {
                known: catalogue.known.has(tool),
                off:
                    retainedGrant && mcpOff !== undefined
                        ? mcpOff
                        : app.loader.disabledToolModule(tool),
                excluded:
                    mcp === undefined
                        ? diagnosticExclusion(policy, tool)
                        : deniesMcpTool(mcpOf(policy), mcp.server, mcp.name),
                granted: catalogue.granted(tool) || retainedGrant || desktopLimited,
                placement: !desktopLimited && pilotAllows,
                decision: decideCapability(
                    {
                        granted: catalogue.granted,
                        placed: () => pilotAllows,
                        exposure: (name) => diagnosticExposure(name, catalogue.exposure),
                        turnGuarded: (name) =>
                            (movedHost && hostTools.has(name)) || (onHost && name === VISION_TOOL),
                    },
                    tool,
                ),
            };
            const legacy = toolDiagnosis(tool, input);

            if (!input.known) {
                return { ...legacy, blockers: [] };
            }

            const off = mcp === undefined ? input.off : mcpOff;
            const older = !input.granted && currentGrants(tool, mcp);
            const grant = diagnosticGrant(tool, input, off, older, source);
            const placement = diagnosticPlacement(tool, bot, onHost, pilotAllows);
            const blockers = diagnosticBlockers({
                off,
                grant,
                placement,
                older,
                frozen,
                notExposed: legacy.code === "not_exposed",
            });

            return {
                ...legacy,
                blockers,
                turnNote: diagnosticTurnNote(tool, input.decision.turnGuarded),
                ...(mcp ? { pickerKey: `${mcp.server}:${mcp.name}` } : {}),
            };
        };
    }

    #diagnosticSource(
        id: ConversationId,
        bot: BotProfile,
        policy: BotToolPolicy | undefined,
        policies: Policies | undefined,
    ) {
        const saved = policies?.bots[bot.id] ?? {};
        const { binding } = this.#readTemplateBinding(id, bot, saved, policy?.templateProjection);
        const current =
            policy ??
            this.#freshBase(
                bot,
                policies ?? { bots: {} },
                bot.main ? undefined : this.#app.bots.boundAgentFile(bot)?.toolSelection,
            );
        const template = binding.template;
        const recipe =
            template === undefined
                ? undefined
                : readTemplates(this.#app.home).templates.get(template);

        return {
            policy: current,
            binding,
            label: recipe?.label ?? template,
            hasFile: bot.file !== undefined,
        };
    }

    /** Lightweight local-only tool & group inventory (avoids MCP/reference queries during `bot_create`). */
    localToolInventory() {
        const app = this.#app;
        const catalogue = groupCatalogue(app.config.toolGroups, app.loader.toolGroups());
        const installed = this.#installedLocal();
        const optIns = new Set(defaultOptIns(false));

        return {
            installedLocal: allTemplateTools(installed).map((name) => ({
                name,
                optIn: optIns.has(name),
            })),
            groups: [...catalogue.entries()].map(([id, group]) => ({
                id,
                tools: group.tools.map((name) => ({ name, available: installed.has(name) })),
            })),
        };
    }

    /** Lightweight effective policy snapshot of an existing bot for `bot_create({ cloneFrom })` and UI cloning. */
    async cloneSnapshot(user: User, id: ConversationId) {
        const {
            bot,
            projection: { system },
            profileDefaults,
            tools,
            active,
            allowedSkills,
        } = await this.#resolvedDefaults(user, id);
        const mcp = [...(mcpOf(active) ?? [])];
        const excludeSkills =
            allowedSkills !== undefined &&
            !Array.isArray(allowedSkills) &&
            "exclude" in allowedSkills
                ? [...allowedSkills.exclude]
                : undefined;

        return {
            bot,
            usesDefaults: profileDefaults.usesDefaults,
            tools: tools.filter((row) => row.on).map((row) => row.name),
            system,
            mcp,
            ...(Array.isArray(allowedSkills) ? { skills: [...allowedSkills] } : {}),
            ...(excludeSkills === undefined ? {} : { excludeSkills }),
        };
    }

    async groups(user: User) {
        requireUnscopedToolOwner(user);
        const app = this.#app;
        const [references, mcp] = await Promise.all([this.#groupReferences(), app.mcp.list()]);
        const modules = app.loader.toolGroups();
        const catalogue = groupCatalogue(app.config.toolGroups, modules);
        const installed = this.#installedLocal();
        const ids = new Set([...catalogue.keys(), ...references.keys()]);
        const recommended = [
            ...localRecommendations(catalogue, this.#generatedGroups(installed), installed),
            ...mcpRecommendations(app.mcp.isEnabled(), mcp),
            ...permissionRecommendations(),
        ].sort((a, b) => a.id.localeCompare(b.id, "en"));

        const optIns = new Set(defaultOptIns(false));
        const botExtensions = botExtensionCatalogue(
            app.loader.extensionToolModules(),
            installed,
            isSystemTool,
        );

        return {
            recommended,
            botExtensions,
            installedLocal: allTemplateTools(installed).map((name) => ({
                name,
                optIn: optIns.has(name),
            })),
            explicitOnly: Object.entries(EXPLICIT_ONLY_TOOLS).map(([name, reason]) => ({
                name,
                reason,
            })),
            extensions: modules.map(({ file, status }) => ({ file, status })),
            groups: [...ids].sort().map((id) => {
                const group = catalogue.get(id);

                return {
                    ...group,
                    id,
                    missing: group === undefined,
                    tools: (group?.tools ?? []).map((name) => ({
                        name,
                        available: installed.has(name),
                    })),
                    bots: references.get(id) ?? [],
                };
            }),
        };
    }

    async #groupReferences() {
        const app = this.#app;
        const policies = await app.harness.snapshot(BotPoliciesDoc, context);
        const files = new Map(
            app.bots.agentFiles().map(({ path, toolSelection }) => [path, toolSelection]),
        );
        const references = new Map<
            string,
            {
                conversationId: ConversationId;
                name: string;
                source: "file" | "nadi";
                selected: boolean;
            }[]
        >();

        for (const { conversationId, bot } of app.bots.list({ archived: true })) {
            const saved = policies?.bots[bot.id] ?? {};
            const file =
                bot.file === undefined || bot.fileClaimReleased === true
                    ? saved.file
                    : (files.get(bot.file) ?? saved.file);
            const override = localSource(saved) === "override" ? saved.override : undefined;

            for (const [source, selection] of [
                ["file", file],
                ["override", override],
            ] as const) {
                for (const group of (selection?.toolGroups ?? []).filter(
                    (id) => !isPluginSelector(id),
                )) {
                    const bots = references.get(group) ?? [];

                    bots.push({
                        conversationId,
                        name: bot.name,
                        source: source === "override" ? "nadi" : source,
                        selected: source === localSource(saved),
                    });
                    references.set(group, bots);
                }
            }
        }

        return references;
    }

    async #exposure(id: ConversationId, policy: BotToolPolicy, grants: string[]) {
        const app = this.#app;
        const agent = await (await app.conversation(id)).agent(context);
        const { scripted, summary } = toolSummary(
            agent,
            await this.allows(id, context),
            await app.mcp.hiddenTools(grants),
        );
        const modelTools = (await app.agentState(id))?.modelTools;
        const removed = Array.isArray(modelTools) ? [] : (modelTools?.remove ?? []);
        const configuredCodemodeTools = codemodeOf(policy) ?? [];

        return {
            configuredCodemodeTools,
            codemodeTools: configuredCodemodeTools.filter(
                (name) => removed.includes(name) && scripted.has(name),
            ),
            summary,
        };
    }

    async #skillStatus(id: ConversationId, selected: string[]) {
        const catalogue = await this.#app.skillCatalogue(id).catch(() => undefined);
        const found = new Set(catalogue?.map(({ name }) => name));

        return {
            unavailable: catalogue === undefined,
            names: selected.map((name) => ({ name, found: found.has(name) })),
        };
    }

    /**
     * The typed extra skill folders of the bot a conversation works for, read live from its agent file. A named child's
     * are its target bot's, never its parent's; no bot, no file, or an unreadable file gives none.
     */
    async botSkillFolders(id: ConversationId, ctx: Context): Promise<readonly string[]> {
        const app = this.#app;
        const named = (await app.harness.snapshot(BotPoliciesDoc, ctx))?.namedChildren?.[
            String(id)
        ];
        const bot =
            named === undefined
                ? app.bots.toolOrigin(id)?.bot
                : app.bots.list({ archived: true }).find((each) => each.bot.id === named.bot)?.bot;

        if (
            bot?.file === undefined ||
            named?.callerLocal === true ||
            (named !== undefined && app.onHost(id) !== (bot.kind === "host"))
        ) {
            return [];
        }

        try {
            return app.bots.boundAgentFile(bot)?.skillFolders ?? [];
        } catch {
            return [];
        }
    }

    selectedSkills(id: ConversationId, ctx: Context, kind: "preload"): Promise<readonly string[]>;
    selectedSkills(id: ConversationId, ctx: Context): Promise<SkillList>;
    async selectedSkills(id: ConversationId, ctx: Context, kind?: "preload"): Promise<SkillList> {
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, ctx);

        const base = skillList(this.#app, id, policies);

        if (kind !== "preload") {
            const turn = await this.#activeTurnGrant(id, ctx);

            if (turn === undefined || turn.skills.length === 0 || base === undefined) {
                return base;
            }

            if ("exclude" in base) {
                return { exclude: base.exclude.filter((name) => !turn.skills.includes(name)) };
            }

            return [...new Set([...base, ...turn.skills])];
        }

        const names = preloads(this.#app, id, policies);

        if (!fitsSkillList(names, base)) {
            throw new HttpError(403, "A preload skill is not on this profile's list.");
        }

        return names;
    }

    async save(user: User, id: ConversationId, request: ToolSave) {
        const bot = this.#ownedBot(user, id);

        if (request === null || typeof request !== "object" || Array.isArray(request)) {
            throw new HttpError(400, "Send a bot settings object.");
        }

        if (request.delegates !== undefined) {
            if (bot.file !== undefined) {
                return this.#saveDelegationFile(user, id, bot, request);
            }

            if (bot.main === true || this.#app.sessionMeta(id)?.archived) {
                throw new HttpError(409, "This bot has no editable delegation policy in Nadi.");
            }
        }

        return this.#saveToolRequest(user, id, bot, request);
    }

    async #saveToolRequest(user: User, id: ConversationId, bot: BotProfile, request: ToolSave) {
        if (
            request.skillFolders !== undefined &&
            (request.followFile === true || Object.hasOwn(request, "template"))
        ) {
            throw new HttpError(400, "Send skill folders with the ordinary Save.");
        }

        if (Object.hasOwn(request, "template")) {
            const savedFileRevision = await this.#saveTemplate(id, bot, request);

            return { ...(await this.view(user, id)), savedFileRevision };
        }

        if (request.localSource !== undefined && request.localSource !== "override") {
            throw new HttpError(400, "Save chooses the source from the bot, not localSource.");
        }

        if (request.followFile === true) {
            await this.#resetToFile(id, bot, request);

            return this.view(user, id);
        }

        const savedFileRevision = await this.#saveSettings(user, id, bot, request);

        if (request.delegates !== undefined) {
            await this.syncDelegationTools(bot.id);
        }

        const view = await this.view(user, id);

        return savedFileRevision === undefined ? view : { ...view, savedFileRevision };
    }

    async #saveDelegationFile(user: User, id: ConversationId, bot: BotProfile, request: ToolSave) {
        if (Object.keys(request).some((key) => key !== "delegates" && key !== "revision")) {
            throw new HttpError(400, "Send the agent-file delegation list separately.");
        }

        const delegates = request.delegates === null ? [] : parseDelegates(request.delegates);
        const app = this.#app;
        // The narrow file write shares the admission transaction's serialization boundary.
        const savedFileRevision = await app.harness.commit(async (tx) => {
            const current = await this.#checkDelegationAnchor(tx, user, id, bot);
            const file = this.#boundFile(id, current);
            const target = this.#editableDelegationFile(id, current, file);

            if (
                target === undefined ||
                typeof request.revision !== "string" ||
                request.revision !== target.revision
            ) {
                throw new HttpError(
                    409,
                    "The agent file changed or is not writable. Reload its latest revision before editing.",
                );
            }

            return this.#writeFileSettings(
                id,
                current,
                file.path,
                target,
                request.revision,
                { delegates },
                { checkModel: false },
            );
        }, context);

        await this.syncDelegationTools(bot.id);

        return { ...(await this.view(user, id)), savedFileRevision };
    }

    #resetToFile(id: ConversationId, bot: BotProfile, request: ToolSave) {
        if (
            request.snapshotToolGroups !== undefined ||
            request.skills !== undefined ||
            request.delegates !== undefined ||
            hasModelPatch(request)
        ) {
            throw new HttpError(400, "Send the Follow file reset separately from settings.");
        }

        const { revision, expectedOverride } = request;

        return this.#app.harness.commit(async (tx) => {
            const { bots } = await tx.doc(BotPoliciesDoc);
            const file = bot.file === undefined ? undefined : this.#boundFile(id, bot);

            if (
                this.#readTemplateBinding(id, bot, bots[bot.id] ?? {}).binding.templateMode ===
                "follow"
            ) {
                throw new HttpError(
                    409,
                    "Detach the live tool template before resetting to the agent file.",
                );
            }

            let selection = file?.toolSelection;

            if (expectedOverride !== undefined || revision !== undefined) {
                const target = editableFile(file);

                if (
                    typeof expectedOverride !== "string" ||
                    expectedOverride !== overrideRevision(bot, bots[bot.id] ?? {}) ||
                    target === undefined ||
                    revision !== target.revision
                ) {
                    throw new HttpError(
                        409,
                        "The file or Nadi policy changed since migration preview.",
                    );
                }

                selection = agentFilePolicy(
                    agentFrontmatter(target.source).frontmatter,
                ).toolSelection;
            }

            await this.apply(tx, id, bot, { file: selection, override: null });
        }, context);
    }

    #checkTemplateControlledSave(
        bot: BotProfile,
        current: BotToolPolicy & { live?: AgentFile },
        request: ToolSave,
    ) {
        if (
            this.#profileBinding(bot, current).templateMode === "follow" &&
            hasTemplateControlledSave(request)
        ) {
            throw new HttpError(
                409,
                "This bot still follows a tool template live. Detach it first (keeps its current tools).",
            );
        }
    }

    async #saveSettings(
        user: User,
        id: ConversationId,
        bot: BotProfile,
        request: ToolSave,
        templateApply = request.fromTemplate === true,
    ) {
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const current = this.#profilePolicy(bot, policies?.bots[bot.id] ?? {});

        this.#checkTemplateControlledSave(bot, current, request);

        // Legacy settings stay in Nadi until the operator verifies and migrates the whole policy.
        const savedInApp = bot.main === true || current.override !== undefined;
        const file =
            !savedInApp && bot.file !== undefined && bot.fileClaimReleased !== true
                ? (current.live ?? this.#boundFile(id, bot))
                : undefined;
        const target = editableFile(file);
        const override = toolPatch(request);

        const skills = requestedSkillsFor(this.#app, request.skills);
        const local = this.#localSave(request, current);
        const folders =
            request.skillFolders === undefined
                ? undefined
                : this.#app.checkSkillFolders(request.skillFolders, id);

        let savedFileRevision: string | undefined;

        if (target === undefined) {
            if (request.revision !== undefined || hasModelPatch(request)) {
                throw new HttpError(
                    409,
                    "This bot's settings are saved in Nadi. Reload the bot's settings.",
                );
            }

            if (folders !== undefined) {
                throw new HttpError(409, "Skill folders are kept in a bot's own agent file.");
            }

            await this.#savePolicy(id, bot, { override, local, skills }, user);
        } else {
            // A folder list replaces the whole list, so it must be the one the editor saw.
            if (folders !== undefined && request.revision !== target.revision) {
                throw new HttpError(
                    409,
                    "Reload the bot's settings before changing its skill folders.",
                );
            }

            savedFileRevision = await this.#saveFileSettings(id, bot, request, target, {
                override,
                local,
                skills,
                folders,
                templateApply,
            });
        }

        if (skills !== undefined || folders !== undefined) {
            this.#app.invalidateSkillPickerFor(id);
        }

        return savedFileRevision;
    }

    async #saveFileSettings(
        id: ConversationId,
        bot: BotProfile,
        request: ToolSave,
        target: NonNullable<ReturnType<typeof editableFile>>,
        {
            override,
            local,
            skills,
            folders,
            templateApply,
        }: {
            override: ExposureSettings;
            local?: LocalToolSelection;
            skills?: SkillFields;
            folders?: string[];
            templateApply: boolean;
        },
    ) {
        if (templateApply) {
            const { linkedKeys } = agentFilePolicy(agentFrontmatter(target.source).frontmatter);
            const linked = linkedPatchKeys(
                {
                    ...(local === undefined ? {} : { replaceLocal: true }),
                    mcp: override.mcp,
                    system: override.system,
                },
                linkedKeys,
            );

            // Checked on the file this Save replaces: a template never writes the shared list others read.
            if (linked.length > 0) {
                throw new HttpError(
                    409,
                    `The agent file links ${linked.join(", ")} to a shared list (@), so a template can't change it. Undo the template there, or unlink it in the file.`,
                );
            }
        }

        const file = this.#boundFile(id, bot);
        const model = hasModelPatch(request)
            ? this.#app.bots.modelSavePatch(id, bot, target.source, request)
            : {};
        const patch: FilePatch = {
            ...localFilePatch(local),
            ...override,
            ...skillFilePatch(skills),
            ...model,
            ...(folders === undefined ? {} : { skillFolders: folders.length > 0 ? folders : null }),
        };

        if (override.system !== undefined) {
            patch.system = { ...file.toolSelection.system, ...override.system };
        }

        const savedFileRevision = this.#writeFileSettings(
            id,
            bot,
            file.path,
            target,
            request.revision,
            patch,
            {
                checkModel: hasModelPatch(request),
            },
        );

        // Skills and model defaults alone apply to fresh chats or an explicit /reload.
        if (local !== undefined || Object.keys(override).length > 0) {
            await this.#projectWrittenFile(
                id,
                bot,
                templateApply ? appliedKeys(local, override) : undefined,
            );
        }

        return savedFileRevision;
    }

    #localSave(request: ToolSave, current: BotToolPolicy) {
        const local = localPatch(request);
        const snapshots = request.snapshotToolGroups;
        const empty = Array.isArray(snapshots) && snapshots.length === 0;

        if (snapshots !== undefined && !(empty && local === undefined)) {
            return snapshotGroups(snapshots, local ?? {}, this.#generatedGroups());
        }

        if (isLocalReplacement(request)) {
            if (local === undefined) {
                throw new HttpError(400, "Send a local tool selection to replace the saved tools.");
            }

            return local;
        }

        // Older sheets echoed explicit picks when changing only capabilities or MCP.
        return sameNames(local?.tools, legacyLocalTools(localSelection(current)))
            ? undefined
            : local;
    }

    #writeFileSettings(
        id: ConversationId,
        bot: BotProfile,
        path: string,
        target: NonNullable<ReturnType<typeof editableFile>>,
        revision: unknown,
        patch: FilePatch,
        {
            checkModel,
            explicit = false,
            maskToolLinks = false,
        }: { checkModel: boolean; explicit?: boolean; maskToolLinks?: boolean },
    ) {
        try {
            if (revision !== undefined && revision !== target.revision) {
                throw new Error("Reload its latest revision before editing.");
            }

            const { next, policy } = previewAgentFileEdit(target.source, patch, {
                ...NADI_SAVE,
                explicit,
                maskToolLinks,
            });

            // Other edits in the same Save must not change what the model pair resolves to.
            if (checkModel) {
                this.#app.bots.checkRenderedModel(id, bot, next);
            }

            this.#projectLocal({ file: policy.toolSelection }, bot);

            if (next !== target.source) {
                compareAndReplaceAgentFile(path, target, next, target.guard);
            }

            // A revision read back for the view can already include somebody else's edit.
            return agentFileRevision(next);
        } catch (error) {
            if (error instanceof HttpError && error.status === 409) {
                throw error;
            }

            throw fileSaveConflict(error);
        }
    }

    /** One resolver for live profiles, original sessions, and admission before the fresh-session freeze. */
    #followedPolicy(
        bot: BotProfile,
        base: BotToolPolicy,
        binding: FileBinding,
        recipes: Recipes,
        { strict = false, onError }: { strict?: boolean; onError?(error: unknown): void } = {},
    ) {
        const recipe = binding.template === undefined ? undefined : recipes.get(binding.template);
        const projection = binding.template ?? true;

        if (recipe !== undefined && !binding.invalidTemplateBinding) {
            try {
                const { selection, allTools } = inheritedSelection(
                    recipe,
                    () => allTemplateTools(this.#installedLocal()),
                    binding.templateOverrides,
                );
                const policy = this.#overlayTemplate(bot, base, selection, projection);

                return allTools ? { ...policy, allToolsProjection: true as const } : policy;
            } catch (error) {
                if (strict) {
                    throw error;
                }

                onError?.(error);
            }
        }

        const closed = this.#overlayTemplate(
            bot,
            base,
            {
                tools: [],
                mcp: [],
                system: Object.fromEntries(capabilities.map((key) => [key, false])),
            },
            projection,
        );

        return { ...closed, unresolvedTemplate: true as const };
    }

    #overlayTemplate(
        bot: BotProfile,
        base: BotToolPolicy,
        selection: ToolSelection,
        projection: string | true,
    ) {
        const file = { ...withoutTemplateFields(base.file), ...selection };
        const override = base.override && withoutTemplateFields(base.override);

        if (bot.main === true) {
            preserveOmTemplateTools(bot, base, file);
        }

        return this.#projectLocal(
            {
                file,
                ...(override === undefined ? {} : { override, followLocalFile: true }),
                templateProjection: projection,
            },
            bot,
        );
    }

    #readTemplateBinding(
        id: ConversationId,
        bot: BotProfile,
        saved: BotToolPolicy,
        projected?: BotToolPolicy["templateProjection"],
    ): ReadBinding {
        if (!fileOwnsTemplate(bot)) {
            return { binding: { ...saved, ...readTemplateMode(saved) } };
        }

        try {
            const target = readAgentFileForEdit(bot.file!);
            const { frontmatter } = agentFrontmatter(target.source);
            const binding = agentTemplateBinding(frontmatter);

            if (binding.templateMode !== "follow") {
                return { binding, revision: target.revision };
            }

            try {
                const file = agentFilePolicy(frontmatter);

                checkAgentFileFolder(agentFileFolder(file.fields), bot.kind, this.#app.cwdOf(id));

                return { binding, file: file.toolSelection, revision: target.revision };
            } catch {
                return {
                    binding: { ...binding, invalidTemplateBinding: true as const },
                    revision: target.revision,
                };
            }
        } catch {
            // An unreadable Om binding cannot prove there is no recipe, even before its first projection.
            const binding = unavailableBinding(projected ?? (bot.main === true ? true : undefined));

            return { binding };
        }
    }

    #runtimePolicy(
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        policies: Policies | undefined,
    ) {
        const current = policyFor(origin, policies);
        const { bot } = origin;

        if (origin.fresh !== undefined || bot === undefined) {
            return current;
        }

        const saved = policies?.bots[bot.id] ?? {};

        return (
            this.#resolveKnownFollower(origin.groupAnchor ?? origin.id, bot, saved, current) ??
            (current.templateProjection ? saved : current)
        );
    }

    #liveFreshSource(
        id: ConversationId,
        items: Readonly<Record<string, SessionMeta>>,
        policies?: Policies,
    ) {
        // A fork outlives the chat it came from. Its tombstone keeps the start key, which names the creator.
        const gone = items[String(id)] === undefined ? this.#app.deletedSession(id) : undefined;
        const fresh = ownerProfileStart(
            gone === undefined
                ? items[String(id)]
                : ({ ...gone, createdBy: ownerOf(this.#app)?.id } as unknown as SessionMeta),
        );

        if (
            fresh === undefined ||
            !(fresh.anchor < Number(id)) ||
            !isFreshToolPolicy(fresh.tools) ||
            policies?.namedChildren?.[String(id)] !== undefined
        ) {
            return undefined;
        }

        const anchor = fresh.anchor as ConversationId;
        const bot = items[String(anchor)]?.bot;

        if (bot === undefined || this.#app.rootOf(id) !== id) {
            return undefined;
        }

        return { anchor, bot, frozen: fresh.tools };
    }

    #liveChatPolicy(origin: ReturnType<NadiApp["bots"]["toolOrigin"]>, policies?: Policies) {
        if (origin?.forkAnchor !== undefined && origin.bot !== undefined) {
            return this.#liveBotGrants(origin.forkAnchor, origin.bot, policies);
        }

        const source =
            origin?.fresh &&
            this.#liveFreshSource(origin.id, this.#app.sessionCatalogue(), policies);

        if (source !== undefined) {
            return liveFreshGrants(
                source.bot,
                this.#liveBotGrants(source.anchor, source.bot, policies),
                source.frozen,
            );
        }
    }

    /** What a chat may use now: the bot's live list for proven owner chats and their forks, else its saved policy. */
    #currentPolicy(
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        policies: Policies | undefined,
    ) {
        return this.#liveChatPolicy(origin, policies) ?? this.#runtimePolicy(origin, policies);
    }

    #liveBotGrants(anchor: ConversationId, bot: BotProfile, policies?: Policies): BotToolPolicy {
        const saved = policies?.bots[bot.id] ?? {};
        const previous = policies?.sessionFile?.[String(anchor)];
        const followed = this.#resolveFollower(anchor, bot, saved, previous);

        if (followed !== undefined) {
            return followed;
        }

        if (!fileOwnsTemplate(bot)) {
            if (!usesGroups(localSelection(saved))) {
                return saved;
            }

            const policy = { ...saved };

            try {
                return this.#projectLocal(policy, bot);
            } catch {
                // Keep independent grants, but don't reuse stale expanded local tools.
                return { ...policy, projectedTools: [], localOrigins: [] };
            }
        }

        if (bot.main === true) {
            return saved;
        }

        try {
            const file = this.#boundFile(anchor, bot);

            return this.#projectLocal({ ...saved, file: file.toolSelection }, bot);
        } catch {
            // Do not fall back to grants the last valid file may already have revoked.
            return {
                file: {
                    tools: [],
                    mcp: [],
                    system: Object.fromEntries(capabilities.map((key) => [key, false])),
                },
            };
        }
    }

    /** Project the bot's live list into a proven owner chat; false for a chat that keeps its own. */
    async followLive(tx: Tx, id: ConversationId): Promise<boolean> {
        const policies = await tx.doc(BotPoliciesDoc);
        const source = this.#liveFreshSource(id, (await tx.doc(SessionsDoc)).items, policies);

        if (source === undefined) {
            return false;
        }

        const { anchor, bot, frozen } = source;
        const grants = this.#liveBotGrants(anchor, bot, policies);
        const saved = policies.bots[bot.id];

        await this.#projectLiveFresh(
            tx,
            id,
            bot,
            liveFreshGrants(bot, grants, frozen),
            this.#delegationEnabled(bot, grants, saved),
            saved,
        );

        return true;
    }

    async #syncLiveFresh(tx: Tx, policies: Policies, only?: ConversationId) {
        const { items } = await tx.doc(SessionsDoc);
        const live = new Map<ConversationId, { grants: BotToolPolicy; hasDelegation: boolean }>();

        const resolveAnchor = (anchor: ConversationId, bot: BotProfile) => {
            let resolved = live.get(anchor);

            if (resolved === undefined) {
                const grants = this.#liveBotGrants(anchor, bot, policies);
                const hasDelegation = this.#delegationEnabled(bot, grants, policies.bots[bot.id]);

                resolved = { grants, hasDelegation };
                live.set(anchor, resolved);
            }

            return resolved;
        };

        for (const [key, meta] of Object.entries(items)) {
            const id = Number(key) as unknown as ConversationId;
            const source = this.#liveFreshSource(id, items, policies);

            if (source !== undefined) {
                if (only !== undefined && only !== source.anchor) {
                    continue;
                }

                const { anchor, bot, frozen } = source;
                const resolved = resolveAnchor(anchor, bot);

                await this.#projectLiveFresh(
                    tx,
                    id,
                    bot,
                    liveFreshGrants(bot, resolved.grants, frozen),
                    resolved.hasDelegation,
                    policies.bots[bot.id],
                );
                continue;
            }

            const origin = meta.forkedFrom?.ownerBot && this.#app.bots.toolOrigin(id);

            if (
                origin?.forkAnchor === undefined ||
                (only !== undefined && only !== origin.forkAnchor)
            ) {
                continue;
            }

            await this.#refreshOwnerFork(tx, id, meta, origin, policies);
        }
    }

    async #projectLiveFresh(
        tx: Tx,
        id: ConversationId,
        bot: BotProfile,
        policy: BotToolPolicy,
        hasDelegation: boolean,
        saved?: BotToolPolicy,
    ) {
        const state = await tx.doc(AgentDoc, id);
        const { filter } = resolveToolProjection(bot, policy);

        state.tools = filter;
        projectImageExtension(state);
        this.#projectVision(state, bot, policy, filter);
        selectTools(
            state,
            ["bot_settings"],
            bot.file !== undefined && freshSettingsAllowed(policy, saved),
        );
        projectDelegationTools(state, hasDelegation);

        await syncBotMcpAgentState(tx, id, policy, this.#app.mcp);
        projectCodemode(this.#app, state, policy);
    }

    #resolveKnownFollower(
        id: ConversationId,
        bot: BotProfile,
        saved: BotToolPolicy,
        previous?: BotToolPolicy,
    ) {
        // Re-read known followers at effect time; Om cannot rely on its first projection having run.
        if (
            previous?.templateProjection ||
            readTemplateMode(saved).templateMode === "follow" ||
            (bot.main === true && fileOwnsTemplate(bot))
        ) {
            return this.#resolveFollower(id, bot, saved, previous);
        }
    }

    #resolveFollower(
        id: ConversationId,
        bot: BotProfile,
        saved: BotToolPolicy,
        previous?: BotToolPolicy,
    ) {
        const read = this.#readTemplateBinding(id, bot, saved, previous?.templateProjection);

        if (read.binding.templateMode === "follow") {
            return this.#followedPolicy(
                bot,
                { ...saved, file: read.file ?? saved.file },
                read.binding,
                followRecipes(readTemplates(this.#app.home)),
            );
        }
    }

    async syncTemplates() {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(BotPoliciesDoc);

            await this.#syncTemplateProjections(
                tx,
                doc,
                followRecipes(readTemplates(this.#app.home)),
            );
            await this.#syncLiveFresh(tx, doc);
        }, context);
    }

    async #syncTemplateProjections(tx: Tx, doc: Policies, templates: Recipes, only?: string) {
        const { items } = await tx.doc(SessionsDoc);

        for (const [key, meta] of Object.entries(items)) {
            const bot = meta.bot;

            if (bot === undefined) {
                continue;
            }

            const id = Number(key) as unknown as ConversationId;
            const saved = doc.bots[bot.id] ?? {};
            const previous = doc.sessionFile?.[key];
            const read = this.#readTemplateBinding(id, bot, saved, previous?.templateProjection);

            if (only !== undefined && read.binding.template !== only) {
                continue;
            }

            const policy = this.#reconciledTemplate(bot, read, saved, previous, templates);

            if (policy !== undefined) {
                await this.#setTemplateProjection(tx, doc, id, bot, policy, previous ?? saved);
            }
        }
    }

    #reconciledTemplate(
        bot: BotProfile,
        read: ReadBinding,
        saved: BotToolPolicy,
        previous: BotToolPolicy | undefined,
        templates: Recipes,
    ) {
        if (read.binding.templateMode !== "follow") {
            return previous?.templateProjection ? saved : undefined;
        }

        return this.#followedPolicy(
            bot,
            { ...saved, file: read.file ?? saved.file },
            read.binding,
            templates,
        );
    }

    async #setTemplateProjection(
        tx: Tx,
        doc: Policies,
        id: ConversationId,
        bot: BotProfile,
        policy: BotToolPolicy,
        previous: BotToolPolicy,
        originalSettings = previous,
    ) {
        const next = keepOriginalSettings(policy, originalSettings);
        const key = String(id);

        if (!isDeepStrictEqual(doc.sessionFile?.[key], next)) {
            doc.sessionFile ??= {};
            doc.sessionFile[key] = next;

            await this.#projectOriginal(tx, id, bot, next, previous);
            await this.#syncLiveFresh(tx, doc, id);
        }
    }

    async #projectOriginal(
        tx: Tx,
        id: ConversationId,
        bot: BotProfile,
        policy: BotToolPolicy,
        previous: BotToolPolicy,
    ) {
        const state = await tx.doc(AgentDoc, id);
        const delegation = this.#delegationEnabled(bot, policy, policy);
        const { filter } = resolveToolProjection(bot, policy, false, false, delegation);

        state.tools = filter;
        projectImageExtension(state);
        this.#projectVision(state, bot, policy, filter);

        if (Array.isArray(state.extensions) && !state.extensions.includes(GUARD)) {
            state.extensions = [GUARD, ...state.extensions];
        }

        if (delegation) {
            addBotExtension(state, "noid-delegations");
        }

        await syncBotMcpAgentState(tx, id, policy, this.#app.mcp);
        projectCodemode(this.#app, state, policy, previous);
    }

    async previewBinding(user: User, id: ConversationId, request: unknown) {
        const bot = this.#ownedBot(user, id);
        const inputs = await this.#templateInputs();
        const { binding, previous, next, revision, target } = this.#bindingPlan(
            id,
            bot,
            inputs,
            request,
        );
        const before = this.#project(bot, previous, inputs, id);
        const after = this.#project(bot, next, inputs, id);
        const original = this.#project(
            bot,
            policyFor({ id, bot, forked: false }, inputs.policies),
            inputs,
            id,
        );

        return {
            binding,
            revision,
            fileRevision: target?.file.revision,
            diff: projectionDiff(before, after),
            originalSession: { diff: projectionDiff(original, after) },
        };
    }

    async saveBinding(user: User, id: ConversationId, request: Record<string, unknown>) {
        this.#ownedBot(user, id);
        const listing = await this.#app.mcp.list();
        const savedFileRevision = await this.#app.harness.commit(async (tx) => {
            const { items } = await tx.doc(SessionsDoc);
            const bot = items[String(id)]?.bot;

            if (bot === undefined) {
                throw new HttpError(409, "The bot changed. Preview the binding again.");
            }

            const doc = await tx.doc(BotPoliciesDoc);
            const inputs = await this.#templateInputs(doc, listing);
            const plan = this.#bindingPlan(id, bot, inputs, request);

            if (request.revision !== plan.revision) {
                throw new HttpError(
                    409,
                    "The bot policy, its file or its template changed. Preview again.",
                );
            }

            return this.#storeBinding(tx, doc, id, bot, plan);
        }, context);

        return { ...(await this.view(user, id)), savedFileRevision };
    }

    #bindingPlan(
        id: ConversationId,
        bot: BotProfile,
        inputs: TemplateInputs,
        request: unknown,
    ): BindingPlan {
        const saved = inputs.policies?.bots[bot.id] ?? {};
        const target = this.#bindingTarget(id, bot);
        const current = target?.policy ?? { ...saved, ...readTemplateMode(saved) };
        const base = { ...saved, file: target?.policy.toolSelection ?? saved.file };
        const binding = detachBinding(current, request);
        const templates = readTemplates(this.#app.home);
        const { previous, next } = this.#bindingPolicies(bot, base, current, binding, templates);
        const original = inputs.policies?.sessionFile?.[String(id)];
        const revision = revisionOf(
            bot.id,
            bot.file,
            bot.kind,
            this.#app.cwdOf(id),
            bot.workspacePath,
            target?.file.revision,
            target?.file.guard.revision,
            saved,
            original,
            templates.revision,
            binding,
            this.#project(bot, previous, inputs, id),
            this.#project(bot, next, inputs, id),
        );

        return { binding, revision, previous, next, target, saved };
    }

    /** Detach: the follower's resolved access now, pinned on the bot; growth from the recipe stops. */
    #bindingPolicies(
        bot: BotProfile,
        base: BotToolPolicy,
        current: FileBinding,
        _binding: TemplateBinding,
        templates: ReturnType<typeof readTemplates>,
    ) {
        const previous = this.#followedPolicy(bot, base, current, followRecipes(templates));

        // Fail closed: an unreadable recipe resolves to no inherited grants; never pin that as the bot's own.
        if (previous.unresolvedTemplate === true) {
            throw new HttpError(
                409,
                "The template this bot follows can't be read. Fix the templates file, then detach.",
            );
        }

        const { allToolsProjection: _growth, ...next } = previous;

        return { previous, next };
    }

    #bindingTarget(id: ConversationId, bot: BotProfile): BindingTarget | undefined {
        if (!fileOwnsTemplate(bot)) {
            return undefined;
        }

        const bound = this.#app.bots.boundAgentFile(bot);
        const file = editableFile(bound);

        if (bound === undefined || file === undefined) {
            throw new HttpError(409, "The bound agent file is not writable.");
        }

        const policy = agentFilePolicy(agentFrontmatter(file.source).frontmatter);

        checkAgentFileFolder(agentFileFolder(policy.fields), bot.kind, this.#app.cwdOf(id));

        if (bot.main === true && policy.fields.main !== true) {
            throw new HttpError(409, "The main bot marking changed. Preview the binding again.");
        }

        return { path: bound.path, file, policy };
    }

    async #storeBinding(
        tx: Tx,
        doc: Policies,
        id: ConversationId,
        bot: BotProfile,
        { binding, saved, target, next }: BindingPlan,
    ) {
        const previous = policyFor({ id, bot, forked: false }, doc);
        let savedFileRevision: string | undefined;
        let base = withoutBinding(saved);

        if (target !== undefined) {
            savedFileRevision = this.#writeBoundTemplate(id, bot, target, binding, next);
            delete base.override;
            delete base.followLocalFile;
            base = this.#projectLocal(
                {
                    ...base,
                    file: next.file!,
                    ...(next.override === undefined
                        ? {}
                        : { override: next.override, followLocalFile: true }),
                },
                bot,
            );
            doc.bots[bot.id] = base;
        } else {
            const override = {
                ...withoutTemplateFields(saved.override),
                ...localSelection(next),
                mcp: mcpOf(next),
                system: next.file?.system,
            };

            delete base.followLocalFile;
            base = this.#projectLocal({ ...base, override }, bot);
            doc.bots[bot.id] = { ...base, ...binding };
        }

        await this.#setTemplateProjection(tx, doc, id, bot, base, previous);

        return savedFileRevision;
    }

    #writeBoundTemplate(
        id: ConversationId,
        bot: BotProfile,
        target: BindingTarget,
        binding: TemplateBinding,
        effective: BotToolPolicy,
    ) {
        const fields: FilePatch = {
            template: binding.template ?? null,
            templateMode: null,
            templateOverrides: null,
            ...localFilePatch(localSelection(effective) ?? {}),
            mcp: mcpOf(effective) ?? [],
            system: effective.file?.system ?? null,
        };

        return this.#writeFileSettings(
            id,
            bot,
            target.path,
            target.file,
            target.file.revision,
            fields,
            { checkModel: false, explicit: true, maskToolLinks: true },
        );
    }

    /** The Save confirmation: legacy followers that block it, or both apply modes for every bot. */
    async templateImpact(id: string, recipe: TemplateRecipe) {
        const inputs = await this.#templateInputs();
        const file = readTemplates(this.#app.home);
        const saved = file.templates.get(id);
        const followers = this.#legacyFollowers(id, inputs);
        const candidates =
            followers.length > 0
                ? []
                : this.#app.bots
                      .list()
                      .flatMap(({ conversationId, bot }) =>
                          this.#applyCandidate(conversationId, bot, id, saved, recipe, inputs),
                      )
                      .sort((a, b) => Number(b.tagged) - Number(a.tagged));

        return { revision: file.revision, saved, followers, candidates };
    }

    /** Bots still following `id` live (archived included): a Save would change them silently. */
    #legacyFollowers(id: string, inputs: TemplateInputs) {
        return this.#app.bots.list({ archived: true }).flatMap(({ conversationId, bot }) => {
            const saved = inputs.policies?.bots[bot.id] ?? {};
            const original = policyFor({ id: conversationId, bot, forked: false }, inputs.policies);
            const { binding } = this.#readTemplateBinding(
                conversationId,
                bot,
                saved,
                original.templateProjection,
            );

            return binding.templateMode === "follow" && binding.template === id
                ? [{ conversationId, name: bot.name }]
                : [];
        });
    }

    /**
     * One bot's two ways to receive this edit. Live followers (of any template) are left out: their
     * tools stay under the compatibility reader until detached. The revision binds both patches.
     */
    #applyCandidate(
        conversationId: ConversationId,
        bot: BotProfile,
        id: string,
        previous: TemplateRecipe | undefined,
        recipe: TemplateRecipe,
        inputs: TemplateInputs,
    ) {
        const raw = this.#profilePolicy(bot, inputs.policies?.bots[bot.id] ?? {});
        const binding = this.#profileBinding(bot, raw);

        if (
            binding.templateMode === "follow" ||
            (fileOwnsTemplate(bot) && raw.live === undefined)
        ) {
            return [];
        }

        const { current, revision: fileRevision } = this.#templateSnapshot(bot, raw);

        const side = (mode: CandidateMode) => {
            const { patch, diff, stored, conflicts, skipped } = this.#templateCandidate(
                bot,
                current,
                recipe,
                mode,
                inputs,
                previous,
            );

            return { patch, diff, stored, conflicts, skipped };
        };

        const replace = side("reset");
        const delta = previous === undefined ? undefined : side("delta");

        return [
            {
                conversationId,
                name: bot.name,
                main: bot.main === true,
                tagged: binding.template === id,
                revision: revisionOf(
                    conversationId,
                    bot,
                    this.#app.cwdOf(conversationId),
                    inputs.policies?.bots[bot.id],
                    fileRevision,
                    replace,
                    delta,
                ),
                fileRevision,
                replace,
                ...(delta === undefined ? {} : { delta }),
            },
        ];
    }

    /**
     * Save a recipe, then apply it once to the bots the owner checked. Template and bot revisions are
     * all checked before anything is written; each bot is then its own write, reported on its own.
     */
    async saveRecipe(
        user: User,
        id: string,
        body: Record<string, unknown>,
        recipe: TemplateRecipe | null,
    ) {
        const listing = await this.#app.mcp.list();
        const picks = recipe === null ? [] : parseApplyPicks(body.bots);
        const planned = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(BotPoliciesDoc);
            const { revision, templates, file } = readTemplates(this.#app.home);

            if (file.state !== "ok" || body.revision !== revision) {
                throw new HttpError(
                    409,
                    "The templates file changed. Reload it and keep your draft.",
                );
            }

            const inputs = await this.#templateInputs(doc, listing);
            const followers = this.#legacyFollowers(id, inputs);

            if (followers.length > 0) {
                throw new HttpError(
                    409,
                    `Detach the bots that still follow this template live first: ${followers
                        .map(({ name }) => name)
                        .join(", ")}.`,
                );
            }

            const previous = templates.get(id);
            const bots = new Map(
                this.#app.bots.list().map(({ conversationId, bot }) => [conversationId, bot]),
            );
            const plans = picks.map((pick) => {
                const bot = bots.get(pick.conversationId);
                const [candidate] =
                    bot === undefined || recipe === null
                        ? []
                        : this.#applyCandidate(
                              pick.conversationId,
                              bot,
                              id,
                              previous,
                              recipe,
                              inputs,
                          );

                if (bot === undefined || candidate?.revision !== pick.revision) {
                    throw new HttpError(409, "A bot changed since the preview. Preview again.");
                }

                const side = pick.mode === "delta" ? candidate.delta : candidate.replace;

                if (side === undefined || side.conflicts.length > 0) {
                    throw new HttpError(
                        409,
                        `${bot.name}: only the changes can't be applied cleanly. Choose Replace tools for it.`,
                    );
                }

                return { pick, bot, name: bot.name, previous };
            });

            writeTemplate(this.#app.home, revision, id, recipe);

            return plans;
        }, context);

        const outcomes = [];

        for (const { pick, bot, name, previous } of planned) {
            outcomes.push({
                conversationId: pick.conversationId,
                name,
                ...(await this.#applyToBot(user, pick, bot, id, previous, recipe!, listing)),
            });
        }

        return outcomes;
    }

    /** One bot's write: the same patch as the preview (same revision) or nothing. */
    async #applyToBot(
        user: User,
        pick: ApplyPick,
        bot: BotProfile,
        id: string,
        previous: TemplateRecipe | undefined,
        recipe: TemplateRecipe,
        listing: McpListing,
    ): Promise<{ status: "applied" | "stale" | "failed"; reason?: string }> {
        try {
            const inputs = await this.#templateInputs(undefined, listing);
            const [candidate] = this.#applyCandidate(
                pick.conversationId,
                bot,
                id,
                previous,
                recipe,
                inputs,
            );
            const side = pick.mode === "delta" ? candidate?.delta : candidate?.replace;

            if (candidate?.revision !== pick.revision || side === undefined) {
                return {
                    status: "stale",
                    reason: "The bot changed after the preview; not applied.",
                };
            }

            const existingPreloads =
                side.patch.skills !== undefined || side.patch.excludeSkills !== undefined
                    ? ((await this.skillDefaults(bot)).selected?.preloadSkills ?? [])
                    : [];

            await this.#saveSettings(
                user,
                pick.conversationId,
                bot,
                applyRequest(side.patch, candidate.fileRevision, existingPreloads),
                true,
            );

            return { status: "applied" };
        } catch (error) {
            const status = error instanceof HttpError && error.status === 409 ? "stale" : "failed";

            return { status, reason: (error as Error).message };
        }
    }

    async #templateInputs(policies?: Policies, listing?: McpListing): Promise<TemplateInputs> {
        const app = this.#app;
        const catalogue = mcpRecommendations(
            app.mcp.isEnabled(),
            listing ?? (await app.mcp.list()),
        );

        return {
            policies: policies ?? (await app.harness.snapshot(BotPoliciesDoc, context)),
            installed: this.#installedLocal(),
            retained: catalogue.flatMap(({ members }) =>
                members.map(({ server, name }) => ({ server, name })),
            ),
        };
    }

    /** Concrete access of one policy through the same projection admission uses. */
    #project(
        bot: BotProfile,
        policy: BotToolPolicy,
        inputs: TemplateInputs,
        id?: ConversationId,
    ): Projection {
        const { installed, retained } = inputs;
        const { filter, system } = resolveToolProjection(bot, policy);
        const usable = (name: string) =>
            isWorkingTool(name) &&
            (installed.has(name) || hostMaintenanceTool(name, bot)) &&
            (id === undefined || this.#hostPilotAllows(id, name));
        const local = Array.isArray(filter)
            ? filter.filter(usable)
            : [...installed].filter((name) => usable(name) && permits(filter, name));
        const grants = mcpOf(policy) ?? [];

        if (id !== undefined && usable(VISION_TOOL) && autoVision(this.#app, bot, policy, filter)) {
            local.push(VISION_TOOL);
        }

        return {
            local: [...new Set(local)],
            mcp: retained
                .filter(({ server, name }) => matchMcpGrants(grants, server, name))
                .map(({ server, name }) => `${server}:${name}`),
            live: liveExpressions(
                localSelection(policy),
                grants,
                !!policy.templateProjection,
                policy.allToolsProjection,
            ),
            system,
        };
    }

    #templateCandidate(
        bot: BotProfile,
        defaults: BotToolPolicy & { live?: AgentFile },
        recipe: TemplateRecipe,
        mode: CandidateMode,
        inputs: TemplateInputs,
        previous?: TemplateRecipe,
    ) {
        const mcp = mcpOf(defaults);
        const current: ToolSelection = {
            ...localSelection(defaults),
            ...(mcp === undefined ? {} : { mcp }),
            system: { ...defaults.file?.system, ...defaults.override?.system },
        };
        const { selection } = inheritedSelection(recipe, () => allTemplateTools(inputs.installed));
        const { rows, missingGroups } = this.#localRows(selection, inputs.installed);

        return templateCandidate(
            recipe,
            mode,
            {
                current,
                linked: new Set(defaults.live?.linkedKeys),
                expanded: {
                    names: [...rows]
                        .filter(([, via]) => via[0] !== "excluded")
                        .map(([name]) => name),
                    missingGroups,
                },
                usable: (name) =>
                    isWorkingTool(name) &&
                    (inputs.installed.has(name) || hostMaintenanceTool(name, bot)),
                retainedMcp: new Set(
                    inputs.retained.map(({ server, name }) => `${server}:${name}`),
                ),
                project: (selection) =>
                    this.#project(bot, this.#projectLocal({ file: selection }, bot), inputs),
                protect: bot.main === true ? (patch) => protectOmTools(patch, current) : undefined,
            },
            previous,
        );
    }

    #profileBinding(bot: BotProfile, defaults: BotToolPolicy & { live?: AgentFile }): FileBinding {
        if (fileOwnsTemplate(bot)) {
            return defaults.live ?? {};
        }

        return { ...defaults, ...readTemplateMode(defaults) };
    }

    /** The bot's template tag; a legacy live follower also reports whether its recipe resolves. */
    #templateLabel(binding: FileBinding, recipes: Recipes, unresolved: boolean) {
        const id = binding.template;
        const recipe = id === undefined ? undefined : recipes.get(id);

        if (binding.templateMode === "follow") {
            return {
                template: {
                    id,
                    label: recipe?.label ?? id,
                    mode: "follow" as const,
                    unresolvedTemplate: unresolved,
                },
            };
        }

        if (id === undefined) {
            return {};
        }

        return {
            template: {
                id,
                label: recipe?.label ?? id,
                ...(recipe === undefined ? { missing: true } : {}),
            },
        };
    }

    async #templatePreview(
        id: ConversationId,
        bot: BotProfile,
        defaults: BotToolPolicy & { live?: AgentFile },
        request: { id: string; mode: string | null } | undefined,
        policies: Policies | undefined,
        listing: McpListing,
    ) {
        if (request === undefined) {
            return {};
        }

        const mode = request.mode ?? "reset";
        const recipe = readTemplates(this.#app.home).templates.get(request.id);

        if (mode !== "reset" && mode !== "add") {
            throw new HttpError(400, "mode must be reset or add.");
        }

        if (recipe === undefined) {
            throw new HttpError(404, "No tool template with that ID.");
        }

        const inputs = await this.#templateInputs(policies, listing);
        const { current, revision } = this.#templateSnapshot(bot, defaults);
        const { patch, diff, skipped, grows, before, after } = this.#templateCandidate(
            bot,
            current,
            recipe,
            mode,
            inputs,
        );
        const original = this.#project(
            bot,
            policyFor({ id, bot, forked: false }, inputs.policies),
            inputs,
        );

        const template = {
            id: request.id,
            mode,
            // Bots saved in Nadi get preview only (F9): there is no file revision to bind a Save to.
            baseRevision: revision,
            previewOnly: revision === undefined,
            patch,
            diff,
            skipped,
            grows,
            originalSession: originalSessionNotice(original, before, after, patch),
        };

        return { template };
    }

    /** S1: the patch, its linked keys and baseRevision all come from one parse of one CAS snapshot. */
    #templateSnapshot(bot: BotProfile, defaults: BotToolPolicy & { live?: AgentFile }) {
        const live = defaults.live;
        let target: ReturnType<typeof editableFile>;

        try {
            const fileSave = bot.main !== true && defaults.override === undefined;

            target = fileSave ? editableFile(live) : undefined;
        } catch {
            target = undefined; // Usable by chats but not writable through CAS: preview only.
        }

        if (live === undefined || target === undefined) {
            return { current: defaults };
        }

        const { toolSelection, linkedKeys } = agentFilePolicy(
            agentFrontmatter(target.source).frontmatter,
        );

        return {
            current: {
                ...defaults,
                file: toolSelection,
                live: { ...live, toolSelection, linkedKeys },
            },
            revision: target.revision,
        };
    }

    /** Bots tagged with each template; `follow` marks a legacy live follower still to detach. */
    async templateBots(templates: Recipes) {
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const bots = new Map<
            string,
            { conversationId: ConversationId; name: string; mode?: "follow" }[]
        >();

        for (const { conversationId, bot } of this.#app.bots.list({ archived: true })) {
            const defaults = this.#profilePolicy(bot, policies?.bots[bot.id] ?? {});
            const binding = this.#profileBinding(bot, defaults);
            const id = binding.template;

            if (id !== undefined && templates.has(id)) {
                bots.set(id, [
                    ...(bots.get(id) ?? []),
                    {
                        conversationId,
                        name: bot.name,
                        ...(binding.templateMode === "follow" ? { mode: "follow" as const } : {}),
                    },
                ]);
            }
        }

        return bots;
    }

    /** Write exactly the previewed patch and label, bound to the previewed file revision (F9). */
    async #saveTemplate(id: ConversationId, bot: BotProfile, request: ToolSave) {
        const unknown = Object.keys(request).filter((key) => !TEMPLATE_SAVE_FIELDS.has(key));

        if (unknown.length > 0) {
            throw new HttpError(400, "A template Save carries only the label and previewed patch.");
        }

        const label = request.template === null ? null : groupId(request.template);
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const current = this.#profilePolicy(bot, policies?.bots[bot.id] ?? {});
        const file = bot.main === true || current.override !== undefined ? undefined : current.live;

        this.#checkTemplateControlledSave(bot, current, { ...request, replaceLocal: true });

        const target = editableFile(file);

        if (file === undefined || target === undefined) {
            throw new HttpError(409, "This bot's settings are saved in Nadi: preview only.");
        }

        checkAgentFileFolder(file, bot.kind, this.#app.cwdOf(id));

        if (typeof request.revision !== "string" || request.revision !== target.revision) {
            throw new HttpError(409, "The agent file changed since the preview. Preview again.");
        }

        if (label !== null && !readTemplates(this.#app.home).templates.has(label)) {
            throw new HttpError(409, "No tool template with that ID.");
        }

        const patch = this.#templateFilePatch(request, target.source);

        const savedFileRevision = this.#writeFileSettings(
            id,
            bot,
            file.path,
            target,
            request.revision,
            { ...patch, template: label },
            {
                checkModel: false,
                explicit: true,
            },
        );

        if (Object.keys(patch).length > 0) {
            const local = Object.hasOwn(request, "tools") ? (localPatch(request) ?? {}) : undefined;

            await this.#projectWrittenFile(id, bot, appliedKeys(local, toolPatch(request)));
        }

        return savedFileRevision;
    }

    #templateFilePatch(request: ToolSave, source: string): FilePatch {
        const sent = (["tools", "toolGroups", "excludeTools"] as const).filter((key) =>
            Object.hasOwn(request, key),
        );

        if (sent.length > 0 && (sent.length < 3 || request.replaceLocal !== true)) {
            throw new HttpError(
                400,
                "A template Save replaces tools, toolGroups and excludeTools together.",
            );
        }

        const { toolSelection, linkedKeys } = agentFilePolicy(agentFrontmatter(source).frontmatter);
        const { mcp, system } = toolPatch(request);
        const linked = linkedPatchKeys(
            { ...(sent.length > 0 ? { replaceLocal: true } : {}), mcp, system },
            linkedKeys,
        );

        // F1, re-checked on the file this Save replaces: never write through a linked shared key.
        if (linked.length > 0) {
            throw new HttpError(409, `nadi.${linked[0]} is linked; preview the template again.`);
        }

        return {
            ...(sent.length > 0 ? localFilePatch(localPatch(request) ?? {}) : {}),
            ...(mcp === undefined ? {} : { mcp }),
            ...(system === undefined ? {} : { system: { ...toolSelection.system, ...system } }),
        };
    }

    async #projectWrittenFile(id: ConversationId, bot: BotProfile, applied?: AppliedKeys) {
        try {
            await this.#projectSavedFile(id, bot, applied);
        } catch {
            throw new HttpError(500, "File saved, but live projection failed — reload or retry.");
        }
    }

    #projectSavedFile(id: ConversationId, bot: BotProfile, applied?: AppliedKeys) {
        // Read the latest file inside the commit, not a stale candidate from a concurrent Save.
        return this.#app.harness.commit(async (tx) => {
            const { toolSelection } = this.#boundFile(id, bot);
            const { bots } = await tx.doc(BotPoliciesDoc);

            // A template apply moves only the fields it wrote onto the chat, never the rest of the file.
            if (applied !== undefined && bots[bot.id]?.file !== undefined) {
                return this.apply(tx, id, bot, { fileFields: { ...applied, from: toolSelection } });
            }

            return this.apply(tx, id, bot, { file: toolSelection });
        }, context);
    }

    async followLocalFile(user: User, id: ConversationId) {
        const bot = this.#ownedBot(user, id);

        await this.#savePolicy(id, bot, this.#followLocalChange(id, bot));

        return this.view(user, id);
    }

    #followLocalChange(id: ConversationId, bot: BotProfile): PolicyChange {
        const {
            toolSelection: { tools, toolGroups, excludeTools, defaultTools },
        } = this.#boundFile(id, bot);

        return {
            fileLocal: {
                ...(tools === undefined ? {} : { tools }),
                ...(toolGroups === undefined ? {} : { toolGroups }),
                ...(excludeTools === undefined ? {} : { excludeTools }),
                ...(defaultTools === undefined ? {} : { defaultTools }),
            },
            local: null,
        };
    }

    async saveFile(user: User, id: ConversationId, request: Record<string, unknown>) {
        // The old file editor leaves the original chat alone; owner-started fresh chats follow the file.
        const bot = this.#ownedBot(user, id);
        const { revision, tools, toolGroups, excludeTools, snapshotToolGroups } = request;

        if (snapshotToolGroups !== undefined) {
            throw new HttpError(400, "Use the unified Save to snapshot tool groups.");
        }

        if (bot.main === true) {
            throw new HttpError(403, "Edit the main bot's agent file outside the app.");
        }

        if (typeof revision !== "string") {
            throw new HttpError(400, "Load the agent file's revision before saving it.");
        }

        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const file = this.#boundFile(id, bot);

        if (policies?.bots[bot.id]?.override !== undefined || editableFile(file) === undefined) {
            throw new HttpError(409, "This bot’s settings are saved in Nadi.");
        }

        const { path } = file;
        const patch = {
            tools: tools == null ? tools : parseToolsField(tools),
            toolGroups: toolGroups == null ? toolGroups : parseGroupList(toolGroups),
            excludeTools:
                excludeTools == null ? excludeTools : parseToolsField(excludeTools, "excludeTools"),
        };

        try {
            editAgentFile(path, revision, patch, { ...NADI_SAVE, guardPermissions: true });
        } catch (error) {
            throw fileSaveConflict(error);
        }

        await this.#app.harness.commit(async (tx) => {
            await this.#syncLiveFresh(tx, await tx.doc(BotPoliciesDoc), id);
        }, context);

        return this.view(user, id);
    }

    #savePolicy(id: ConversationId, bot: BotProfile, change: PolicyChange, user?: User) {
        return this.#app.harness.commit(async (tx) => {
            if (user !== undefined && change.override?.delegates !== undefined) {
                await this.#checkDelegationAnchor(tx, user, id, bot);
            }

            await this.apply(tx, id, bot, change);
        }, context);
    }

    #delegationAnchorAvailable(id: ConversationId, bot: BotProfile) {
        return !this.#app.sessionMeta(id)?.archived && !bot.fileGone && !bot.fileClaimReleased;
    }

    async #checkDelegationAnchor(tx: Tx, user: User, id: ConversationId, expected: BotProfile) {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];
        const bot = meta?.bot;

        this.#app.requireSee(user, id);

        if (
            bot?.id !== expected.id ||
            bot.file !== expected.file ||
            meta?.archived ||
            bot.fileGone ||
            bot.fileClaimReleased
        ) {
            throw new HttpError(
                409,
                "This bot's delegation settings changed. Reload the bot's settings.",
            );
        }

        return bot;
    }

    #boundFile(id: ConversationId, bot: BotProfile) {
        const app = this.#app;
        const file = app.bots.boundAgentFile(bot);

        if (file === undefined) {
            throw new HttpError(409, "The agent file cannot be read. Its current tools were kept.");
        }

        checkAgentFileFolder(file, bot.kind, app.cwdOf(id));

        return file;
    }

    #ownedBot(user: User, id: ConversationId): BotProfile {
        requireUnscopedToolOwner(user);

        this.#app.requireSee(user, id);
        const bot = this.#app.sessionMeta(id)?.bot;

        if (bot === undefined) {
            throw new HttpError(404, "Not a bot.");
        }

        return bot;
    }

    async namedWorkspaceImport(id: ConversationId, cwd: string) {
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, context);
        const named = policies?.namedChildren?.[String(id)];

        if (named === undefined) {
            return undefined;
        }

        // A named child must never fall through to its parent, even if its target is no longer available.
        const target = this.#app.bots
            .list({ archived: true })
            .find(({ bot }) => bot.id === named.bot);
        const slug =
            target && named.callerLocal !== true && named.cwd === cwd && this.#app.claims(cwd)
                ? computerBotSlug(target.bot, this.#app.cwdOf(target.conversationId))
                : undefined;

        return { slug };
    }

    /** Follow owner edits to Om's bound file without replacing explicit tool overrides. */
    async syncMainFilePolicy(
        id: ConversationId,
        bot: BotProfile,
        toolSelection: ToolSelection,
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(BotPoliciesDoc);
            const previous = doc.bots[bot.id] ?? {};

            if (
                previous.template !== undefined ||
                previous.templateMode !== undefined ||
                localSource(previous) !== "file"
            ) {
                return;
            }

            if (JSON.stringify(previous.file) === JSON.stringify(toolSelection)) {
                return;
            }

            await this.apply(tx, id, bot, { file: toolSelection });
        }, context);
    }

    async applyStarterMainPolicy(id: ConversationId, bot: BotProfile): Promise<void> {
        const { toolSelection } = this.#boundFile(id, bot);

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(BotPoliciesDoc);
            const previous = doc.bots[bot.id] ?? {};
            const cleanedPrevious: BotToolPolicy = { ...previous };

            delete cleanedPrevious.template;
            delete cleanedPrevious.templateMode;
            delete cleanedPrevious.templateOverrides;
            delete cleanedPrevious.templateProjection;
            delete cleanedPrevious.allToolsProjection;
            delete cleanedPrevious.unresolvedTemplate;
            delete cleanedPrevious.reloadedFromFile;

            if (cleanedPrevious.override !== undefined) {
                const {
                    tools: _tools,
                    toolGroups: _groups,
                    excludeTools: _exclude,
                    defaultTools: _defaultTools,
                    system: _system,
                    ...keepOverride
                } = cleanedPrevious.override;

                if (Object.keys(keepOverride).length > 0) {
                    cleanedPrevious.override = keepOverride;
                    cleanedPrevious.followLocalFile = true;
                } else {
                    delete cleanedPrevious.override;
                    delete cleanedPrevious.followLocalFile;
                }
            }

            doc.bots[bot.id] = cleanedPrevious;

            if (doc.sessionFile?.[String(id)] !== undefined) {
                delete doc.sessionFile[String(id)];
            }

            const next = this.#updatePolicy(cleanedPrevious, { file: toolSelection }, bot);

            doc.bots[bot.id] = next;

            // Re-sync even previously /reload'd fresh Om chats so they follow the updated starter om.md.
            const { items } = await tx.doc(SessionsDoc);

            for (const meta of Object.values(items)) {
                if (
                    meta.profileSession?.anchor === Number(id) &&
                    isFreshToolPolicy(meta.profileSession.tools) &&
                    meta.profileSession.tools.reloadedFromFile === true
                ) {
                    delete meta.profileSession.tools.reloadedFromFile;
                }
            }

            await this.#projectOriginal(tx, id, bot, next, previous);
            await this.#syncLiveFresh(tx, doc, id);
        }, context);
    }

    #inGroup(id: ConversationId): boolean {
        return this.#app.sessionMeta(this.#app.rootOf(id))?.groupRoom !== undefined;
    }

    #trialAllows(id: ConversationId, state: AgentState | undefined) {
        const tools = state?.tools;
        const bot = this.#app.trialEnvOptions(id)?.bot;

        return (name: string) => {
            if (!this.#app.hasConversationEnv(id)) {
                return false;
            }

            if (name === "eval_mcp") {
                return !bot && state?.cwd?.startsWith("eval://") === true && permits(tools, name);
            }

            return Array.isArray(tools) && tools.includes(name);
        };
    }

    async persistentTools(id: ConversationId, ctx: Context) {
        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, ctx);
        const normal = await this.#normalTools(id, ctx, policies, false);

        return (name: string) => this.#hostPilotAllows(id, name) && normal(name);
    }

    invalidateTurnTools(id?: ConversationId, phase?: "tool" | "generation"): void {
        this.#turnToolsMemo.invalidate(id, phase);
    }

    /** Turn-aware upfront eligibility across direct tools, `tool_search`, Codemode, and `turn_limits`. */
    async inspectTurnTools(
        id: ConversationId,
        taskId: TaskId | undefined,
        phase: "tool" | "generation",
        candidates: readonly string[],
        ctx: Context,
        precomputed?: { allowed?: (name: string) => boolean },
    ): Promise<{ allowed: (name: string) => boolean; withheld: string[] }> {
        if (taskId === undefined || this.#app.isEvalConversation(id)) {
            return { allowed: precomputed?.allowed ?? (await this.allows(id, ctx)), withheld: [] };
        }

        const entry = this.#turnToolsMemo.forTurn(id, taskId, phase);
        const base =
            precomputed?.allowed ?? (await memoSlot(entry, "base", () => this.allows(id, ctx)));
        const unique = [...new Set(candidates)];
        const flags = await this.#probeTurnTools(entry, { id, taskId, phase }, unique, base, ctx);
        const turnOk = buildTurnToolFilter(flags);
        const shown = (name: string) => base(name) && turnOk(name);
        const covered = phase === "generation" ? supersededBy(unique, shown) : () => false;

        return {
            allowed: (name: string) => shown(name) && !covered(name),
            withheld: unique.filter((name) => base(name) && !turnOk(name)).sort(),
        };
    }

    async #probeTurnTools(
        entry: TurnToolsMemoEntry,
        { id, taskId, phase }: { id: ConversationId; taskId: TaskId; phase: "tool" | "generation" },
        unique: readonly string[],
        base: (name: string) => boolean,
        ctx: Context,
    ) {
        const app = this.#app;
        const has = (name: string) => unique.includes(name) && base(name);
        const flag = (ok: boolean, k: TurnToolsFlagKey, fn: () => Promise<boolean>) =>
            ok ? memoSlot(entry, k, fn, false) : true;
        const needExt = has("external_history_search") || has("external_history_read");
        const needSamsk = unique.some((name) => SAMSKARA_TOOLS.has(name) && base(name));
        const [extHistoryOk, backgroundOk, delegateOk, feedbackOk, samskara] = await Promise.all([
            flag(needExt, "extHistoryOk", () =>
                app.externalHistoryBotForTurn(id, taskId, phase).then(Boolean),
            ),
            flag(has("background"), "backgroundOk", () =>
                app.background.canUseInTurn(id, taskId, phase),
            ),
            flag(has("bot_delegate"), "delegateOk", () => app.bots.delegations.canActFrom(id)),
            flag(has("report_feedback"), "feedbackOk", () =>
                app.authorizeFeedbackTurn(id, taskId, phase),
            ),
            needSamsk
                ? memoSlot(
                      entry,
                      "samskara",
                      () => app.samskaraTurnEligibility(id, taskId, phase, ctx),
                      NO_SAMSKARA,
                  )
                : undefined,
        ]);

        return { extHistoryOk, backgroundOk, delegateOk, feedbackOk, samskara };
    }

    async allows(id: ConversationId, ctx: Context): Promise<(name: string) => boolean> {
        return this.#allows(id, ctx, false);
    }

    /** Whether `session_read`'s session-tools modes are admitted as before Session history existed (no history pass). */
    async legacySessionRead(id: ConversationId, ctx: Context): Promise<boolean> {
        return (await this.#allows(id, ctx, true))(SESSION_READ);
    }

    /** A bot's own chat root (original, fresh, or marked owner fork) that may hold Session history. */
    historyRoot(id: ConversationId): boolean {
        const app = this.#app;
        const meta = app.sessionMeta(id);
        const origin = app.bots.toolOrigin(id);

        return (
            meta !== undefined &&
            meta.groupRoom === undefined &&
            meta.scratch === undefined &&
            app.rootOf(id) === id &&
            origin?.bot !== undefined &&
            isFullBotChat(app, id, origin.id)
        );
    }

    /** The bot's live Session history grants, read from its anchor: an opt-out reaches its frozen chats too. */
    #historyGrants(id: ConversationId, policies: Policies | undefined) {
        const origin = this.#app.bots.toolOrigin(id);

        if (origin?.bot === undefined || !this.historyRoot(id)) {
            return { history: false, pi: false };
        }

        const anchor = origin.forkAnchor ?? origin.fresh?.anchor ?? origin.id;
        const live = this.#liveBotGrants(anchor as ConversationId, origin.bot, policies);
        const { system } = resolveToolProjection(origin.bot, live);

        return { history: system.sessionHistory, pi: system.sessionHistoryPi };
    }

    async historyGrants(id: ConversationId, ctx: Context) {
        return this.#historyGrants(id, await this.#app.harness.snapshot(BotPoliciesDoc, ctx));
    }

    /**
     * Offer `session_read` on a bot's chat roots whose bot has Session history now and whose stored tools lack it
     * (frozen fresh chats, as `chat_search`). Only adds: an opt-out is enforced on every call. A second start writes
     * nothing.
     */
    async reconcileHistoryExposure() {
        const app = this.#app;
        const policies = await app.harness.snapshot(BotPoliciesDoc, context);
        const missing: ConversationId[] = [];

        for (const key of Object.keys(app.sessionCatalogue())) {
            const id = Number(key) as unknown as ConversationId;

            if (
                this.historyRoot(id) &&
                !app.isEvalConversation(id) &&
                this.#historyGrants(id, policies).history &&
                lacksHistory(await app.agentState(id))
            ) {
                missing.push(id);
            }
        }

        if (missing.length === 0) {
            return;
        }

        await app.harness.commit(async (tx) => {
            for (const id of missing) {
                const codemodeOnly = keptForCodemode(app, id, policies);

                exposeHistory(app, await tx.doc(AgentDoc, id), codemodeOnly);
            }
        }, context);
    }

    async #allows(
        id: ConversationId,
        ctx: Context,
        legacy: boolean,
    ): Promise<(name: string) => boolean> {
        const allows = await this.#grantedTools(id, ctx, legacy);

        // After every grant, turn and work grants included: none of them brings session dispatch.
        return this.#sessionDispatchAdmin(id)
            ? allows
            : (name) => !SESSION_DISPATCH_TOOLS.includes(name) && allows(name);
    }

    /**
     * Who keeps `session_start`/`session_send`: the main bot and the owner's sessions without a bot. No stored grant
     * (Session tools, a template, an agent file or a permanent Grant to bot) brings them to another bot.
     */
    #sessionDispatchAdmin(id: ConversationId): boolean {
        // A trial keeps its pinned lease and never reads live bot policy; no trial offers session tools.
        if (this.#app.isEvalConversation(id)) {
            return true;
        }

        const origin = this.#app.bots.toolOrigin(id);

        return origin?.bot === undefined
            ? origin === undefined && this.#app.bots.of(id) === undefined
            : origin.bot.main === true;
    }

    async #grantedTools(
        id: ConversationId,
        ctx: Context,
        legacy: boolean,
    ): Promise<(name: string) => boolean> {
        if (this.#app.isEvalConversation(id)) {
            return this.#trialAllows(id, await this.#app.harness.snapshot(AgentDoc, id, ctx));
        }

        if (this.#app.sessionMeta(id)?.program || (await automatedWake(this.#app, id, ctx))) {
            return programTools(this.#app, id, ctx, await this.persistentTools(id, ctx)).catch(
                () => () => false,
            );
        }

        const inGroup = this.#inGroup(id);
        const [policies, turnGrant, workGrant] = await Promise.all([
            this.#app.harness.snapshot(BotPoliciesDoc, ctx),
            this.#activeTurnGrant(id, ctx),
            this.#activeWorkGrant(id, ctx),
        ]);
        const allows = await this.#normalTools(id, ctx, policies, legacy);
        // Like chat_search: a frozen chat gets Session history while its bot has it now.
        const history = !legacy && this.#historyGrants(id, policies).history;
        const excluded = this.#grantCeiling(id, policies);

        const context = {
            placed: (name: string) => this.#hostPilotAllows(id, name),
            granted: (name: string) =>
                allows(name) ||
                (history && name === SESSION_READ) ||
                (!excluded(name) &&
                    (this.#turnGrantAllows(turnGrant, name) ||
                        this.#turnGrantAllows(workGrant, name))),
        };

        return (name) =>
            name === CHAT_SEARCH_TOOL ||
            (!(inGroup && name.startsWith("eval_")) &&
                name !== "eval_mcp" &&
                decideCapability(context, name).availability !== "denied");
    }

    /** Keep the original excerpt reader only for calls the old bot policy would have allowed. */
    async keepsLegacyChatSearch(id: ConversationId, taskId: TaskId, ctx: Context) {
        const app = this.#app;

        if (
            !app.sessionMeta(id) ||
            !app.bots.of(id) ||
            !this.#hostPilotAllows(id, CHAT_SEARCH_TOOL)
        ) {
            return false;
        }

        const policies = await app.harness.snapshot(BotPoliciesDoc, ctx);
        const oldAllows = await this.#normalTools(id, ctx, policies, false);

        return (
            oldAllows(CHAT_SEARCH_TOOL) &&
            !(await this.#delegatedBlock(id, CHAT_SEARCH_TOOL, ctx, taskId))
        );
    }

    async #normalTools(
        id: ConversationId,
        ctx: Context,
        policies: Policies | undefined,
        withoutHistory: boolean,
    ): Promise<(name: string) => boolean> {
        const origin = this.#app.bots.toolOrigin(id);
        const named = policies?.namedChildren?.[String(id)];

        if (named !== undefined) {
            return this.#namedWorkerTools(id, ctx, named, policies!);
        }

        const fork = this.#app.sessionMeta(id)?.forkedFrom?.ownerBot !== undefined;

        if (origin === undefined) {
            return fork ? () => false : (name) => name !== "image" && notMcpTool(name);
        }

        const { bot } = origin;

        if (bot === undefined) {
            return () => false;
        }

        const own = isFullBotChat(this.#app, id, origin.id);
        const derived = own
            ? undefined
            : (await this.#app.harness.snapshot(AgentDoc, id, ctx))?.tools;
        const tools = (policy: BotToolPolicy) =>
            this.#botTools(
                id,
                ctx,
                bot,
                origin,
                historyOff(policy, withoutHistory),
                policies,
                own,
                fork,
                derived,
            );
        const live = this.#liveChatPolicy(origin, policies);
        const allows = await tools(live ?? this.#runtimePolicy(origin, policies));

        if (origin.fresh !== undefined && live === undefined) {
            // A chat that keeps its creation list gains nothing later, but loses what the bot lost.
            const anchor = origin.fresh.anchor as ConversationId;
            const now = await tools(
                liveFreshGrants(
                    bot,
                    this.#liveBotGrants(anchor, bot, policies),
                    origin.fresh.tools as BotToolPolicy,
                ),
            );

            return (name) =>
                allows(name) && now(name) && (!fork || this.#app.ownerForkAllowsTool(id, name));
        }

        return fork ? (name) => this.#app.ownerForkAllowsTool(id, name) && allows(name) : allows;
    }

    async #botTools(
        id: ConversationId,
        ctx: Context,
        bot: BotProfile,
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        policy: BotToolPolicy,
        policies: Policies | undefined,
        own: boolean,
        fork: boolean,
        derived: AgentState["tools"],
    ) {
        const live = policies?.bots[bot.id];
        const fresh = origin.fresh !== undefined;
        const { filter } = resolveToolProjection(bot, policy, !own, fresh && !fork);
        const vision = own && (await this.#autoVisionAllowed(id, ctx, bot, policy, filter));

        return (name: string) => {
            if (DELEGATION_TOOLS.includes(name) && own) {
                const forkMeta = fork ? this.#app.sessionMeta(id) : undefined;

                return this.#delegationEnabled(bot, policy, live, forkMeta);
            }

            if (name === "bot_settings" && (fork || (own && fresh && bot.file !== undefined))) {
                return fork
                    ? forkSettingsAllowed(bot, policy, live)
                    : freshSettingsAllowed(policy, live);
            }

            if (mcpToolName(name)) {
                return own && this.#app.mcp.allows(mcpOf(policy), name);
            }

            return (
                (name === VISION_TOOL && vision) ||
                (permits(filter, name) && permits(derived, name))
            );
        };
    }

    #applyOwnerForkState(
        state: AgentState,
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        policies: Policies,
        anchor: ConversationId,
        delegateMeta?: SessionMeta,
    ) {
        const bot = origin.bot!;
        const live = policies.bots[bot.id];
        const policy = this.#liveBotGrants(anchor, bot, policies);
        const { filter } = resolveToolProjection(bot, policy);

        state.tools = filter;
        projectImageExtension(state);
        this.#projectVision(state, bot, policy, filter);
        selectTools(state, ["bot_settings"], forkSettingsAllowed(bot, policy, live));
        projectDelegationTools(state, this.#delegationEnabled(bot, policy, live, delegateMeta));

        return policy;
    }

    async #refreshOwnerFork(
        tx: Tx,
        id: ConversationId,
        meta: SessionMeta,
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        policies: Policies,
    ) {
        const state = await tx.doc(AgentDoc, id);
        const before = state.tools;
        const policy = this.#applyOwnerForkState(state, origin, policies, origin.forkAnchor!, meta);
        const grants = this.#app.ownerForkAllowsTool(id, "mcp") ? (mcpOf(policy) ?? []) : [];

        await syncBotMcpGrantSets(tx, id, [grants], this.#app.mcp);

        // Exposure choices stay with the fork; the source's list only places tools this refresh brings (back).
        const hidden = Array.isArray(state.modelTools) ? [] : (state.modelTools?.remove ?? []);
        const placed = (codemodeOf(policy) ?? []).filter(
            (name) => !permits(before, CODEMODE_TOOL_NAME) || !permits(before, name),
        );

        projectCodemode(this.#app, state, {
            override: { codemodeTools: [...new Set([...hidden, ...placed])] },
        });
    }

    /** Project the bot's current list, not the historical AgentDoc restored at the fork point. */
    async projectOwnerFork(tx: Tx, source: ConversationId, child: ConversationId, anchor: number) {
        const origin = this.#app.bots.toolOrigin(source);
        const bot = origin?.bot;

        if (bot === undefined || origin === undefined) {
            throw new HttpError(409, "The bot's current tool policy is unavailable.");
        }

        const parent = await tx.doc(AgentDoc, source);
        const state = await tx.doc(AgentDoc, child);
        const policies = await tx.doc(BotPoliciesDoc);

        // A fork cannot widen beyond its source's skill and preload selection.
        this.#deriveSkills(policies, source, child);
        state.extensions = cloneSelection(parent.extensions);
        state.modelTools = cloneSelection(parent.modelTools);
        const meta = this.#app.sessionMeta(source);
        const policy = this.#applyOwnerForkState(
            state,
            origin,
            policies,
            anchor as ConversationId,
            meta,
        );

        await syncBotMcpAgentState(tx, child, policy, this.#app.mcp);
        projectChatSearch(this.#app, state);
        syncToolSearchExtension(state);
    }

    async #autoVisionAllowed(
        id: ConversationId,
        ctx: Context,
        bot: BotProfile,
        policy: BotToolPolicy,
        filter: AgentState["tools"],
    ) {
        if (permits(filter, VISION_TOOL) || !autoVision(this.#app, bot, policy, filter)) {
            return false;
        }

        const state = await this.#app.harness.snapshot(AgentDoc, id, ctx);

        return (
            state !== undefined &&
            permits(state.tools, "read") &&
            permits(state.tools, VISION_TOOL) &&
            this.#app
                .registeredTools()
                .some(
                    ({ extension, tool }) =>
                        extension.name === VISION_EXTENSION && tool.name === VISION_TOOL,
                )
        );
    }

    async derive(
        tx: Tx,
        source: ConversationId,
        child: ConversationId,
        named?: NamedToolSelection,
        omit: readonly string[] = [],
        worker?: boolean,
    ): Promise<void> {
        const sourceState = await tx.doc(AgentDoc, source);

        if (this.#isEvalSource(source, sourceState)) {
            await this.#deriveEval(tx, source, child, sourceState, named, omit);

            return;
        }

        const sourceTools = withoutGrantTools(
            sourceState.tools,
            (await tx.doc(WorkGrantsDoc, source)).addedAgentTools,
        );

        if (named !== undefined) {
            await this.#bindNamed(tx, source, child, named, omit, sourceTools);

            return;
        }

        const state = await tx.doc(AgentDoc, child);
        const origin = this.#app.bots.toolOrigin(source);
        const policies = await tx.doc(BotPoliciesDoc);
        let live: AgentState["tools"];

        if (origin !== undefined) {
            live =
                origin.bot === undefined
                    ? []
                    : resolveToolProjection(origin.bot, this.#currentPolicy(origin, policies), true)
                          .filter;
        }

        this.#deriveSkills(policies, source, child);
        state.tools = intersectTools([state.tools, sourceTools, live]);

        // A bot's subagent or team session worker may keep it (never widened: only what its caller and its spawn's list
        // allow); a fork, a linked session started outside team or Pi's own subagent never does.
        if (!botWorker(worker, origin)) {
            selectTools(state, [CAPABILITY_REQUEST_TOOL], false);
        }

        state.extensions = withoutBotExtensions(state.extensions, omit);
        projectImageExtension(state);

        if (origin?.id === source && origin.bot !== undefined) {
            // Forks can copy the parent's AgentDoc; local hiding belongs to bot sessions, not derived ones.
            updateModelRemovals(state, codemodeOf(policyFor(origin, policies)) ?? [], []);
        }

        if (Array.isArray(state.modelTools)) {
            state.modelTools = state.modelTools.filter((name) => permits(state.tools, name));
        } else if (state.modelTools?.add !== undefined) {
            state.modelTools.add = state.modelTools.add.filter((name) =>
                permits(state.tools, name),
            );
        }

        projectChatSearch(this.#app, state);
    }

    #isEvalSource(id: ConversationId, state: AgentState): boolean {
        return (
            (state.cwd ?? this.#app.cwdOf(id)).startsWith("eval://") ||
            this.#app.hasConversationEnv(id)
        );
    }

    async #deriveEval(
        tx: Tx,
        source: ConversationId,
        child: ConversationId,
        sourceState: AgentState,
        named: NamedToolSelection | undefined,
        omit: readonly string[],
    ) {
        const sourceCwd = sourceState.cwd ?? this.#app.cwdOf(source);

        if (!sourceCwd.startsWith("eval://") || !this.#app.hasConversationEnv(source)) {
            throw new Error("Cannot derive subagent without an active trial environment.");
        }

        await inheritTrialBudget(tx, source, child);
        const state = await tx.doc(AgentDoc, child);

        const bot = this.#app.trialEnvOptions(source)?.bot !== undefined;

        state.cwd = sourceCwd;
        state.extensions = evalChildExtensions(sourceState.extensions, omit, bot);
        let parentTools = sourceState.tools;

        if (bot) {
            const extensions = new Set(state.extensions);
            const selected = Array.isArray(parentTools) ? parentTools : [];

            parentTools = selected.filter(
                (name) => SAFE_TRIAL_TOOLS.has(name) && extensions.has(TOOL_EXTENSION_MAP[name]!),
            );
        }

        state.tools = intersectTools([
            state.tools,
            parentTools,
            named?.toolSelection.tools,
            named?.requestedTools,
            { remove: EVAL_CHILD_OMIT_TOOLS },
        ]);
        delete state.modelTools;
        state.model ??= sourceState.model;
        state.thinkingLevel ??= sourceState.thinkingLevel;
        Object.assign(state, {
            ...(sourceState.compaction
                ? { compaction: copyJson(sourceState.compaction) as AgentState["compaction"] }
                : {}),
            ...(sourceState.maxTurns === undefined ? {} : { maxTurns: sourceState.maxTurns }),
        });
    }

    async #bindNamed(
        tx: Tx,
        source: ConversationId,
        child: ConversationId,
        named: NamedToolSelection,
        omit: readonly string[],
        sourceTools: AgentState["tools"],
    ) {
        const { items } = await tx.doc(SessionsDoc);
        const match = Object.entries(items).find(
            ([, meta]) => meta.bot?.fileClaimReleased !== true && meta.bot?.file === named.path,
        );
        const [id, row] = match ?? [];

        if (!row?.bot || row.archived || row.bot.fileGone) {
            throw new HttpError(409, "The named bot is unavailable.");
        }

        const onHost = this.#app.onHost(source);
        const linked = items[String(child)]?.linkedFrom !== undefined;
        const crossSide = !linked && onHost !== (row.bot.kind === "host");
        const cwd = await this.#namedChildCwd(source, row.bot, row.cwd, named, crossSide);
        const policies = await tx.doc(BotPoliciesDoc);
        // /reload is for the original chat, not authority for a named child.
        const anchor = Number(id) as unknown as ConversationId;
        const policy = this.#namedBase(anchor, row.bot, policies, named.toolSelection);
        const state = await tx.doc(AgentDoc, child);
        const sourceState = await tx.doc(AgentDoc, source);
        const target = await tx.doc(AgentDoc, anchor);
        const targetSkills = policySkills({ ...policy, file: named.toolSelection });
        const live = { source, bot: row.bot, policy };

        state.cwd = cwd;
        state.extensions = withoutBotExtensions(
            crossSide ? sourceState.extensions : target.extensions,
            omit,
        );

        const tools = await this.#declareWorker(state, live, named, crossSide, {
            policies,
            parent: sourceTools,
            peer: linked,
        });

        policies.namedChildren ??= {};
        policies.namedChildren[String(child)] = {
            bot: row.bot.id,
            cwd,
            ...(crossSide ? { callerLocal: true as const } : {}),
            tools,
            composition: WORKER_COMPOSITION,
            ...namedWorker(
                this.#app,
                source,
                row.bot,
                named.includeAgentsMd,
                (await tx.doc(LiveDoc, source)).run?.inputs ?? [],
                named.memory,
            ),
            ...(crossSide
                ? intersectedNamedSkills(skillList(this.#app, source, policies), targetSkills)
                : frozenSkills(targetSkills)),
        };
    }

    /**
     * A new named worker's declared tools (`worker-policy.ts`): the target's list as asked for, capped by the caller's
     * unless it may delegate to the target in the target's own environment, and its MCP tools. Returns its local list.
     */
    async #declareWorker(
        state: AgentState,
        live: NamedLive,
        named: NamedToolSelection,
        crossSide: boolean,
        {
            policies,
            parent,
            peer,
        }: { policies: Policies; parent: AgentState["tools"]; peer: boolean },
    ) {
        const delegated = !crossSide && this.#mayDelegateTo(live.source, live.bot, policies);
        const { filter } = resolveToolProjection(live.bot, live.policy, true);
        const caller = delegated ? [] : this.#callerFilters(live.source, parent, policies);
        const callerMcp = await this.#callerMcp(live.source, context, policies);
        const targetMcp = mcpOf(live.policy);
        const mcp = await workerMcp(this.#app, callerMcp, targetMcp, delegated, context);

        state.tools = intersectTools([filter, named.requestedTools, ...caller]);
        selectTools(state, [CAPABILITY_REQUEST_TOOL], true);
        projectImageExtension(state);
        delete state.modelTools;
        projectChatSearch(this.#app, state);

        const local = state.tools;

        // Offered, not frozen into its own grant: `teamPeerOnly` reads that grant without this allowance.
        if (peer) {
            selectTools(state, [TEAM_TOOL], true);
        }

        projectMcpSelection(
            state,
            workerMcpSelection(this.#app, mcp, [
                this.#callerMcpEntries(live.source, policies),
                targetMcp,
            ]),
        );

        return local;
    }

    /** What the caller itself may use now, on Host and Computer alike: a named child never gets more. */
    #callerFilters(
        source: ConversationId,
        parent: AgentState["tools"],
        policies: Policies,
    ): AgentState["tools"][] {
        const origin = this.#app.bots.toolOrigin(source);

        if (origin === undefined) {
            return [parent];
        }

        const { bot } = origin;

        return [
            parent,
            bot === undefined
                ? []
                : resolveToolProjection(bot, this.#currentPolicy(origin, policies), true).filter,
        ];
    }

    /** A running named child's caller and target as they stand now, read again at each call and after a restart. */
    #namedLive(child: ConversationId, botId: string, policies: Policies): NamedLive | undefined {
        const app = this.#app;
        const linked = app.sessionMeta(child)?.linkedFrom?.id as ConversationId | undefined;
        const source = app.parentOf(child) ?? linked;
        const [key, row] =
            Object.entries(app.sessionCatalogue()).find(([, meta]) => meta.bot?.id === botId) ?? [];

        if (source === undefined || row?.bot === undefined || row.archived) {
            return undefined;
        }

        return {
            source,
            bot: row.bot,
            policy: this.#liveBotGrants(Number(key) as ConversationId, row.bot, policies),
        };
    }

    /**
     * The caller may hand work to `target` now, as `bot_delegate` would let it: delegation on, its live `delegates`
     * (a fork's capped by its marker) name the target, and the target is neither paused for delegations nor gone.
     */
    #mayDelegateTo(source: ConversationId, target: BotProfile, policies: Policies): boolean {
        const origin = this.#app.bots.toolOrigin(source);
        const bot = origin?.bot;

        if (bot === undefined || target.fileGone === true || target.paused?.delegations) {
            return false;
        }

        const saved = policies.bots[bot.id];
        const meta = this.#app.sessionMeta(source);
        const list = forkDelegates(
            this.#app.bots.delegatesOf(bot, storedDelegates(bot, saved)),
            meta,
        );

        return (
            this.#delegationEnabled(bot, this.#currentPolicy(origin!, policies), saved, meta) &&
            delegateCovers(list, target)
        );
    }

    /**
     * The caller's MCP tools as its own persistent policy lets it use them now (a chat that keeps its creation list
     * capped by its bot's live grants), never its chat's temporary or work grants.
     */
    async #callerMcp(
        source: ConversationId,
        ctx: Context,
        policies: Policies,
    ): Promise<(name: string) => boolean> {
        const allows = await this.#normalTools(source, ctx, policies, false);

        return (name) => mcpToolName(name) && allows(name);
    }

    /** The caller's MCP grant entries: only which servers' extensions a worker's declaration loads. */
    #callerMcpEntries(source: ConversationId, policies: Policies): string[] | undefined {
        const origin = this.#app.bots.toolOrigin(source);

        return origin?.bot === undefined ? undefined : mcpOf(this.#currentPolicy(origin, policies));
    }

    /** A named worker's effective tools (`worker-policy.ts`), read live at every ask. */
    async #namedWorkerTools(
        child: ConversationId,
        ctx: Context,
        named: NamedChild,
        policies: Policies,
        peer = true,
    ): Promise<(name: string) => boolean> {
        const state = await this.#app.harness.snapshot(AgentDoc, child, ctx);
        const live = this.#namedLive(child, named.bot, policies);

        if (live === undefined || state?.cwd !== named.cwd) {
            return () => false;
        }

        const parent = (await this.#app.harness.snapshot(AgentDoc, live.source, ctx))?.tools;
        const composed = named.composition !== undefined;
        const delegated =
            composed &&
            named.callerLocal !== true &&
            this.#mayDelegateTo(live.source, live.bot, policies);
        const targetMcp = mcpOf(live.policy);
        const mcp = composed
            ? await workerMcp(
                  this.#app,
                  await this.#callerMcp(live.source, ctx, policies),
                  targetMcp,
                  delegated,
                  ctx,
              )
            : NO_WORKER_MCP;

        return workerAllows({
            stored: named.tools,
            state: state.tools,
            target: resolveToolProjection(live.bot, live.policy, true).filter,
            caller: this.#callerFilters(live.source, parent, policies),
            composed,
            delegated,
            peer: peer && isLinkedWorker(this.#app, child),
            mcp,
            excluded: this.#workerExclusions(named, live),
            system: (name) => systemTools.has(name),
        });
    }

    /**
     * A named linked worker holds `team` only to message its team (`team-router.ts`) unless its own rule, without that
     * allowance, grants it too. An unnamed one inherited its lead's own `team`.
     */
    async teamPeerOnly(id: ConversationId, ctx: Context): Promise<boolean> {
        if (!isLinkedWorker(this.#app, id)) {
            return false;
        }

        const policies = await this.#app.harness.snapshot(BotPoliciesDoc, ctx);
        const named = policies?.namedChildren?.[String(id)];

        return (
            named !== undefined &&
            !(await this.#namedWorkerTools(id, ctx, named, policies!, false))(TEAM_TOOL)
        );
    }

    /** A worker's explicit exclusions; older workers have none beyond their frozen list. */
    #workerExclusions(named: NamedChild, live: NamedLive): (name: string) => boolean {
        return named.composition === undefined
            ? () => false
            : profileExclusions(
                  this.#app,
                  localSelection(live.policy)?.excludeTools,
                  mcpOf(live.policy),
              );
    }

    /**
     * The one ceiling over a chat's temporary and work grants, asked before a card is offered and at every use: the
     * placement's, the explicit exclusions of the profile it runs as (template ones included) and, for any worker,
     * every system tool. A tool outside it is forbidden; anything else missing may be asked for.
     */
    #grantCeiling(id: ConversationId, policies: Policies | undefined): (name: string) => boolean {
        const placed = (name: string) => !this.#hostPilotAllows(id, name);
        const named = policies?.namedChildren?.[String(id)];

        if (named !== undefined) {
            const live = this.#namedLive(id, named.bot, policies!);
            const excluded = live === undefined ? () => true : this.#workerExclusions(named, live);

            return (name) => placed(name) || systemTools.has(name) || excluded(name);
        }

        const origin = this.#app.bots.toolOrigin(id);
        const bot = origin?.bot;
        const worker = this.#app.parentOf(id) !== undefined || isLinkedWorker(this.#app, id);
        const base = (name: string) => placed(name) || (worker && systemTools.has(name));

        if (bot === undefined) {
            return base;
        }

        const fresh = origin!.fresh?.anchor as ConversationId | undefined;
        const layers = [
            this.#currentPolicy(origin!, policies),
            ...(fresh === undefined ? [] : [this.#liveBotGrants(fresh, bot, policies)]),
        ].map((policy) =>
            profileExclusions(this.#app, localSelection(policy)?.excludeTools, mcpOf(policy)),
        );

        return (name) => base(name) || layers.some((excluded) => excluded(name));
    }

    async #namedChildCwd(
        source: ConversationId,
        bot: BotProfile,
        anchorCwd: string,
        named: NamedToolSelection,
        crossSide: boolean,
    ) {
        // Cross-side named subagents stay in the caller's environment and folder.
        if (crossSide) {
            return this.#app.cwdOf(source);
        }

        checkAgentFileFolder(named, bot.kind, anchorCwd);

        const cwd = await freshProfileCwd(this.#app, bot, anchorCwd, named.computerFolder);

        noticeComputerFallback(this.#app, bot, cwd);

        return cwd;
    }

    #namedBase(id: ConversationId, bot: BotProfile, policies: Policies, file: ToolSelection) {
        const saved = policies.bots[bot.id] ?? {};
        const previous = policies.sessionFile?.[String(id)];

        return this.#resolveFollower(id, bot, saved, previous) ?? namedProfilePolicy(saved, file);
    }

    #deriveSkills(
        policies: Policies,
        source: ConversationId,
        child: ConversationId,
        named?: ToolSelection,
    ) {
        const parentSkills = skillList(this.#app, source, policies);
        const selected = intersectSkills(parentSkills, skillSelection(named));

        if (selected !== undefined) {
            policies.derivedSkills ??= {};
            policies.derivedSkills[String(child)] =
                "exclude" in selected ? { exclude: [...selected.exclude] } : [...selected];
        }

        const names = preloads(this.#app, source, policies);

        if (names.length === 0 || !fitsSkillList(names, parentSkills)) {
            return;
        }

        const allowed = intersectSkills(selected, named?.preloadSkills);

        policies.derivedPreloadSkills ??= {};
        policies.derivedPreloadSkills[String(child)] = names.filter((name) =>
            fitsSkillList([name], allowed),
        );
    }

    #movedHostOrigin(id: ConversationId): boolean {
        const bot = this.#app.bots.toolOrigin(id)?.bot;

        return bot?.main === true && bot.kind === "host" && this.#app.onHost(id);
    }

    #computerBotOnHost(id: ConversationId): boolean {
        const { bot, forkAnchor: anchor } = this.#app.bots.toolOrigin(id) ?? {};

        return bot?.kind === "computer" && !!(anchor ?? bot.setupPlacement) && this.#app.onHost(id);
    }

    #hostPilotAllows(id: ConversationId, name: string): boolean {
        if (this.#computerBotOnHost(id)) {
            return false;
        }

        if (name === COMPUTER_MAINTENANCE_TOOL) {
            return (
                this.#movedHostOrigin(id) &&
                this.#app.sessionTools.isMainBotSession(id) &&
                this.#app.sessionMeta(id)?.bot?.setupPlacement === undefined
            );
        }

        return (
            !this.#movedHostOrigin(id) ||
            hostTools.has(name) ||
            name === VISION_TOOL || // Vision checks the Host turn at its own effect boundary.
            systemTools.has(name) ||
            unchangedHostTools.has(name) ||
            mcpToolName(name)
        );
    }

    async canReadVisionOnTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation",
    ): Promise<boolean> {
        if (!this.#app.onHost(id)) {
            return true;
        }

        if (this.#computerBotOnHost(id)) {
            return false;
        }

        return this.#movedHostOrigin(id)
            ? this.#app.canDevelopOnHost(id, taskId, phase)
            : this.#app.isPrivateWorkTurn(id, taskId, phase);
    }

    #hostAccessDenial(id: ConversationId): string {
        if (this.#app.bots.toolOrigin(id)?.bot?.setupPlacement === undefined) {
            return HOST_OWNER_REQUIRED;
        }

        return "This Host tool needs an eligible private owner turn in Om's configured Host workspace.";
    }

    async #guardSubagentCall(args: unknown, api: ToolExecutionApi, ctx: Context): Promise<void> {
        const { action, name: subagentName } =
            (args as { action?: unknown; name?: unknown } | undefined) ?? {};

        if (action === "spawn" && this.#app.parentOf(api.conversationId) !== undefined) {
            throw new Error("Subagents cannot spawn nested subagents.");
        }

        if (action === "status" || action === "stop") {
            return;
        }

        if (action === "send") {
            const key = typeof subagentName === "string" ? subagentName.trim() : "";
            const agents =
                key === ""
                    ? undefined
                    : (await api.snapshot(SubagentsDoc, api.conversationId, ctx))?.agents;
            const existing =
                agents !== undefined && Object.hasOwn(agents, key) ? agents[key] : undefined;

            if (
                existing !== undefined &&
                this.#app.onHost(api.conversationId) !== this.#app.onHost(existing.conversationId)
            ) {
                throw new Error(
                    this.#movedHostOrigin(api.conversationId) &&
                        !this.#app.onHost(existing.conversationId)
                        ? "The main bot's Host pilot cannot send work to a Computer subagent."
                        : "Cannot send work to a subagent in another environment.",
                );
            }
        }

        if (this.#movedHostOrigin(api.conversationId)) {
            if (!(await this.#app.canDevelopOnHost(api.conversationId, api.taskId))) {
                throw new Error(this.#hostAccessDenial(api.conversationId));
            }

            return;
        }

        if (
            this.#app.onHost(api.conversationId) &&
            this.#app.bots.of(api.conversationId) !== undefined &&
            !(await this.#app.isPrivateWorkTurn(api.conversationId, api.taskId))
        ) {
            throw new Error("Host bot subagents require a private owner turn.");
        }
    }

    async #guardTeamCall(args: unknown, api: ToolExecutionApi): Promise<void> {
        const { action } = (args as { action?: unknown } | undefined) ?? {};

        if (action === "list" || action === "status" || action === "read") {
            return;
        }

        if (this.#movedHostOrigin(api.conversationId)) {
            if (!(await this.#app.canDevelopOnHost(api.conversationId, api.taskId))) {
                throw new Error(this.#hostAccessDenial(api.conversationId));
            }

            return;
        }

        if (
            action === "start" &&
            this.#app.onHost(api.conversationId) &&
            this.#app.bots.of(api.conversationId) !== undefined &&
            !(await this.#app.isPrivateWorkTurn(api.conversationId, api.taskId))
        ) {
            throw new Error("Host bot linked sessions require a private owner turn.");
        }
    }

    async #guardHostToolCall(
        name: string,
        args: unknown,
        api: ToolExecutionApi,
        ctx: Context,
    ): Promise<void> {
        if (this.#computerBotOnHost(api.conversationId)) {
            throw new Error("This Computer bot cannot run tools on Host.");
        }

        if (name === "subagent") {
            return this.#guardSubagentCall(args, api, ctx);
        }

        if (name === "team") {
            return this.#guardTeamCall(args, api);
        }

        if (this.#movedHostOrigin(api.conversationId)) {
            const { path } = (args as { path?: unknown } | undefined) ?? {};

            if (name !== "artifact" || (typeof path === "string" && path.trim() !== "")) {
                const { conversationId, taskId } = api;

                if (!(await this.#app.canDevelopOnHost(conversationId, taskId))) {
                    throw new Error(this.#hostAccessDenial(conversationId));
                }
            }

            return;
        }

        if (
            name === "session_start" &&
            this.#app.onHost(api.conversationId) &&
            this.#app.bots.of(api.conversationId) !== undefined &&
            !(await this.#app.isPrivateWorkTurn(api.conversationId, api.taskId))
        ) {
            throw new Error("Host bot session_start requires a private owner turn.");
        }
    }

    #wrapHostTool(name: string) {
        return wrapTool({ name } as ToolRegistration, (tool) => ({
            ...tool,
            // Recovery can enter execute without beforeTool. Keep the check at the effect as well.
            execute: async (args, api, ctx) => {
                await this.#guardHostToolCall(name, args, api, ctx);

                return tool.execute(args, api, ctx);
            },
        }));
    }

    /** The live grant for one call; `taskId` also holds delegated work to what its chain may still hand over. */
    async check(id: ConversationId, name: string, ctx: Context, taskId?: TaskId) {
        if (name === CHAT_SEARCH_TOOL && !this.#app.isEvalConversation(id)) {
            return undefined;
        }

        const placed = (tool: string) => this.#hostPilotAllows(id, tool);
        const allow = await this.allows(id, ctx);
        const { reasons } = decideCapability({ placed, granted: allow }, name);

        if (reasons.length > 0 && !allow(name)) {
            return { block: reasons[0]! };
        }

        const block =
            taskId === undefined ? undefined : await this.#delegatedBlock(id, name, ctx, taskId);

        return block === undefined ? undefined : { block };
    }

    /**
     * The ceiling of a hand-off belongs to the work, not to the chat it landed in: every bot on the way must still be
     * allowed to hand over to the next, and the target uses no more than its bot's current list, whatever this chat
     * saved earlier. Read from the stored receipts, so a restart finds the same.
     */
    async #delegatedBlock(id: ConversationId, name: string, ctx: Context, taskId: TaskId) {
        const app = this.#app;
        const receipts = (await app.turnFacts(id, taskId))?.receipts ?? [];

        if (receipts.length === 0) {
            return undefined;
        }

        const policies = await app.harness.snapshot(BotPoliciesDoc, ctx);

        if (!(await mayStillDelegate(app, receipts, policies, ctx))) {
            return `${name} is off: a bot that handed over this work may no longer delegate it.`;
        }

        const origin = app.bots.toolOrigin(id);

        // Fresh chats and forks already follow the live list; an original chat can hold an older one.
        if (origin?.bot === undefined || origin.id !== id || origin.fresh !== undefined) {
            return undefined;
        }

        const [turnGrant, workGrant] = await Promise.all([
            this.#activeTurnGrant(id, ctx),
            this.#activeWorkGrant(id, ctx),
        ]);

        if (this.#turnGrantAllows(turnGrant, name) || this.#turnGrantAllows(workGrant, name)) {
            return undefined;
        }

        const now = await this.#botTools(
            id,
            ctx,
            origin.bot,
            origin,
            this.#liveBotGrants(id, origin.bot, policies),
            policies,
            true,
            false,
            undefined,
        );

        return now(name) ? undefined : `${name} is not in this bot's current tool list.`;
    }

    /** Recovery enters a tool's execute without `beforeTool`, so every tool asks again here, right at its effect. */
    async atEffect(
        name: string,
        api: ToolExecutionApi,
        ctx: Context,
        args?: unknown,
    ): Promise<void> {
        const id = api.conversationId;
        const agent = await api.snapshot(AgentDoc, id, ctx);

        if (this.#app.isEvalConversation(id)) {
            if (!this.#trialAllows(id, agent)(name)) {
                throw new Error("Unavailable in this trial or its lease has expired.");
            }

            return;
        }

        if (agent === undefined || selectsExtension(agent, GUARD)) {
            const refused = await this.check(id, name, ctx, api.taskId);

            if (refused !== undefined) {
                throw new Error(refused.block);
            }
        }

        if (
            programReader(api.env) ||
            this.#app.sessionMeta(id)?.program ||
            (await automatedWake(this.#app, id, ctx))
        ) {
            if (!programReader(api.env)) {
                throw new Error("Missing program environment");
            }

            await programAccess(this.#app, api, name, args, ctx);
        }

        await this.#recordScratchEffect(id, name, ctx);
    }

    async #recordScratchEffect(id: ConversationId, name: string, ctx: Context): Promise<void> {
        const app = this.#app;
        const root = app.rootOf(id);
        const scratch = app.sessionMeta(root)?.scratch;

        if (
            scratch === undefined ||
            scratch.effects ||
            (name !== "request_secret" && app.readOnlyTools().has(name))
        ) {
            return;
        }

        await app.harness.commit(async (tx) => {
            const stored = (await tx.doc(SessionsDoc)).items[String(root)]?.scratch;

            if (stored !== undefined) {
                stored.effects = true;
            }
        }, ctx);
    }

    async #beforeRequest(messages: readonly Message[], api: HookApi, ctx: Context) {
        const id = api.conversationId;

        try {
            const live = await api.snapshot(LiveDoc, id, ctx);
            const liveKey =
                live?.run?.inputs[0] === undefined ? undefined : String(live.run.inputs[0]);

            await Promise.all([
                this.clearStaleTurnGrant(id, liveKey),
                this.clearStaleWorkGrant(id),
            ]);

            if (this.#app.isEvalConversation(id)) {
                return undefined;
            }

            const input = this.#app.sessionMeta(id)?.programInput;
            const candidates = addedToolNames(messages);
            const isProgramTurn = input !== undefined && live?.run?.inputs.includes(input);

            // Durable offers its stored tool declarations directly; Codemode asks inspectTurnTools() separately.
            if (!isProgramTurn && candidates.length === 0 && !this.#inGroup(id)) {
                return undefined;
            }

            const { allowed } = await this.inspectTurnTools(
                id,
                api.taskId,
                "generation",
                candidates,
                ctx,
            );
            const filtered = filterTurnTools(messages, allowed);

            return filtered === undefined ? undefined : { messages: filtered };
        } finally {
            this.#turnToolsMemo.invalidate(id, "generation");
        }
    }

    extension() {
        return defineExtension({
            name: GUARD,
            wraps: [...hostTools, "team"].map((name) => this.#wrapHostTool(name)),
            hooks: [
                hook(GenerationTask, {
                    beforeRequest: ({ messages }, api, ctx) =>
                        this.#beforeRequest(messages, api, ctx),
                }),
                hook(ToolTask, {
                    beforeTool: async (call, api, ctx) => {
                        if (await automatedWake(this.#app, api.conversationId, ctx)) {
                            await checkRead(
                                this.#app,
                                api.conversationId,
                                call.name,
                                call.arguments,
                                ctx,
                            );
                        }

                        return this.check(api.conversationId, call.name, ctx, api.taskId);
                    },
                    afterTool: async (call, result, api, ctx) => {
                        const id = api.conversationId;

                        this.#turnToolsMemo.invalidate(id);

                        if (
                            call.name === "read" &&
                            !result.isError &&
                            (this.#app.sessionMeta(id)?.program ||
                                (await automatedWake(this.#app, id, ctx))) &&
                            !(await this.allows(id, ctx))(call.name)
                        ) {
                            return { isError: true };
                        }

                        const additions = result.control?.addTools;

                        if (additions === undefined) {
                            return undefined;
                        }

                        // Durable applies these controls at the end of the round, after the tool hooks have run.
                        const stored = (await api.snapshot(AgentDoc, id, ctx))?.tools;
                        const allow = await this.allows(id, ctx);

                        return {
                            ...result,
                            control: {
                                ...result.control,
                                addTools: additions.filter(
                                    (name) => permits(stored, name) && allow(name),
                                ),
                            },
                        };
                    },
                }),
            ],
        });
    }
}

const SAMSKARA_TOOLS = new Set<string>(SAMSKARA_TOOL_NAMES);
const NO_SAMSKARA = { canRead: false, canWriteProfile: false, canProposeGlobal: false };
const TURN_TOOLS_MEMO_TTL_MS = 1_500;
const TURN_TOOLS_MEMO_MAX = 64;
const GLOBAL_POLICY_DOCS = new Set<string>(
    [BotPoliciesDoc, SessionsDoc, DelegationsDoc, McpServersDoc, McpCatalogDoc].map(
        (doc) => doc.definition.kind,
    ),
);
const CHAT_POLICY_DOCS = new Set<string>(
    [TurnGrantsDoc, WorkGrantsDoc, AgentDoc].map((doc) => doc.definition.kind),
);

type TurnToolsFlagKey = "extHistoryOk" | "backgroundOk" | "delegateOk" | "feedbackOk";
type TurnToolsSlots = Record<TurnToolsFlagKey, boolean> & {
    base: (name: string) => boolean;
    samskara: typeof NO_SAMSKARA;
};
type TurnToolsMemoEntry = { taskId: TaskId; expiresAt: number } & {
    [K in keyof TurnToolsSlots]?: Promise<TurnToolsSlots[K]>;
};

class TurnToolsMemoCache {
    readonly #app: NadiApp;
    readonly #entries = new Map<string, TurnToolsMemoEntry>();
    #observed: NadiApp["harness"] | undefined;

    constructor(app: NadiApp) {
        this.#app = app;
    }

    forTurn(id: ConversationId, taskId: TaskId, phase: "tool" | "generation") {
        this.#attach();
        const key = `${id}:${phase}`;
        const now = Date.now();
        const existing = this.#entries.get(key);

        if (existing?.taskId === taskId && now < existing.expiresAt) {
            return existing;
        }

        const entry: TurnToolsMemoEntry = { taskId, expiresAt: now + TURN_TOOLS_MEMO_TTL_MS };

        this.#entries.delete(key);
        this.#entries.set(key, entry);

        if (this.#entries.size > TURN_TOOLS_MEMO_MAX) {
            this.#entries.delete(this.#entries.keys().next().value!);
        }

        return entry;
    }

    invalidate(id?: ConversationId, phase?: "tool" | "generation"): void {
        if (id === undefined) {
            this.#entries.clear();
        } else {
            for (const p of phase ? [phase] : ["generation", "tool"]) {
                this.#entries.delete(`${id}:${p}`);
            }
        }
    }

    #attach(): void {
        const h = this.#app.harness;

        if (!h || h === this.#observed || typeof h.observeCommits !== "function") {
            return;
        }

        try {
            h.observeCommits({
                advance: (pub) => this.#onCommit(pub),
                end: () => ((this.#observed = undefined), this.#entries.clear()),
            });
            this.#observed = h;
        } catch {
            // Closed or mock harness: TTL and explicit invalidations still bound the cache.
        }
    }

    #onCommit(pub: CommitPublication): void {
        for (const ch of pub.changes) {
            if (this.#entries.size === 0 || ch.type !== "document") {
                continue;
            }

            if (GLOBAL_POLICY_DOCS.has(ch.record.kind)) {
                this.#entries.clear();

                return;
            }

            if (CHAT_POLICY_DOCS.has(ch.record.kind) && ch.record.scope.kind === "conversation") {
                this.invalidate(ch.record.scope.conversationId);
            }
        }
    }
}

function memoSlot<K extends keyof TurnToolsSlots>(
    entry: TurnToolsMemoEntry,
    key: K,
    compute: () => Promise<TurnToolsSlots[K]>,
    fallback?: TurnToolsSlots[K],
): Promise<TurnToolsSlots[K]> {
    const existing = entry[key] as Promise<TurnToolsSlots[K]> | undefined;

    if (existing !== undefined) {
        return existing;
    }

    const p: Promise<TurnToolsSlots[K]> = compute().catch((err) => {
        if (entry[key] === p) {
            delete entry[key];
        }

        if (fallback !== undefined) {
            return fallback;
        }

        throw err;
    });

    return ((entry[key] = p as TurnToolsMemoEntry[K]), p);
}

/**
 * Older tools a two-verb surface now offers in their place: still granted and callable (replay, in-flight messages,
 * the grant `team`'s quick mode reads), only not offered to the model in a generation that offers the newer tool.
 */
const SUPERSEDED_BY: Readonly<Record<string, string>> = {
    bot_intercom: "bot_delegate",
    bots: "bot_delegate",
    bot_sessions: "bot_delegate",
    subagent: "team",
};

function supersededBy(candidates: readonly string[], shown: (name: string) => boolean) {
    return (name: string) => {
        const newer = Object.hasOwn(SUPERSEDED_BY, name) ? SUPERSEDED_BY[name]! : undefined;

        return newer !== undefined && candidates.includes(newer) && shown(newer);
    };
}

function buildTurnToolFilter(
    flags: Omit<TurnToolsSlots, "base" | "samskara"> & { samskara?: TurnToolsSlots["samskara"] },
): (name: string) => boolean {
    return (name: string) => {
        if (name === "external_history_search" || name === "external_history_read") {
            return flags.extHistoryOk;
        }

        if (name === "background") {
            return flags.backgroundOk;
        }

        if (name === "bot_delegate") {
            return flags.delegateOk;
        }

        if (name === "report_feedback") {
            return flags.feedbackOk;
        }

        if (flags.samskara !== undefined) {
            if (name === "samsk_add") {
                return flags.samskara.canWriteProfile || flags.samskara.canProposeGlobal;
            }

            if (name === "samsk_update") {
                return flags.samskara.canWriteProfile;
            }

            if (SAMSKARA_TOOLS.has(name)) {
                return flags.samskara.canRead;
            }
        }

        return true;
    };
}

function addedToolNames(messages: readonly Message[]): string[] {
    const names = new Set<string>();

    for (const message of messages) {
        if (message.role === "system" && message.toolsAdded?.length) {
            for (const { name } of message.toolsAdded) {
                names.add(name);
            }
        }
    }

    return [...names];
}

function filterTurnTools(
    messages: readonly Message[],
    allowed: (name: string) => boolean,
): Message[] | undefined {
    let changed = false;
    const next = messages.map((message) => {
        if (message.role !== "system" || !message.toolsAdded?.length) {
            return message;
        }

        const filtered = message.toolsAdded.filter(({ name }) => allowed(name));

        if (filtered.length === message.toolsAdded.length) {
            return message;
        }

        changed = true;

        return { ...message, toolsAdded: filtered };
    });

    return changed ? next : undefined;
}

const ROOM_CAPABILITIES = [
    ["Browser", "browser"],
    ["Desktop", "desktop"],
    ["Antigravity", "antigravity"],
    ["New delegation", "bot_delegate"],
    ["Bot mail", "bot_intercom"],
    ["Chat search", "chat_search"],
    ["Bot settings", "bot_settings"],
    ["Session tools", "sessions"],
    ["Codemode", "codemode"],
] as const;

function roomCapabilityBlock(tool: string, host: boolean) {
    if (tool === "antigravity" && !host) {
        return "Antigravity only works on a Host bot.";
    }

    if (tool === "desktop" && host) {
        return "Desktop only works on a Computer bot.";
    }
}

function exposureLabel(exposure: ReturnType<typeof decideCapability>["exposure"]) {
    if (exposure === "tool_search") {
        return "Via tool_search";
    }

    if (exposure === "codemode") {
        return "Via Codemode";
    }

    return "Direct";
}

function searchCapabilityNames(query: string) {
    return query
        .trim()
        .split(/[\s,]+/, 4)
        .filter((name) => /^[A-Za-z0-9_.:-]{1,260}$/.test(name));
}

function searchCapabilityNotes(
    entries: { name: string; tool: string; decision: ReturnType<typeof decideCapability> }[],
    missed: boolean,
) {
    const notes = new Set<string>();

    for (const { name, tool, decision } of entries) {
        const reason = decision.reasons[0];
        const label = name === tool ? tool : `${name} → ${tool}`;

        if (reason) {
            notes.add(`${tool}: ${reason}`);
        } else if (decision.exposure === "unavailable") {
            notes.add(`${tool}: Not exposed in this chat.`);
        } else if (missed) {
            notes.add(`${label}: ${exposureLabel(decision.exposure)}.`);
        }
    }

    return [...notes];
}
