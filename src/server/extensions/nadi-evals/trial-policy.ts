export type TrialToolClass = "safe" | "stub" | "deny";

// Keep this module independent of trial-worker, which consumes this policy when assembling trials.
const TRIAL_EXTENSION = "noid-evals-trial";

export const BOT_TRIAL_ISOLATION = "noid-evals-isolation";
const SAFE_GROUPS = {
    "coding-tools": ["read", "write", "edit", "bash", "find", "grep", "ls"],
    "pocket-artifacts": ["artifact"],
    "noid-vision": ["vision_analyze"],
    "noid-classify": ["classify"],
    "pocket-tool-search": ["tool_search"],
    "pocket-codemode": ["codemode"],
    [TRIAL_EXTENSION]: ["eval_mcp"],
    // Quick workers only: `team-router.ts` refuses session starts in a trial. Its engine is `pocket-subagents`.
    "pocket-agent-teams": ["team"],
};
const STUB_GROUPS = {
    "pocket-ask": ["ask"],
    "nadi-capability-request": ["request_capability"],
    "pocket-memory": ["memory"],
    "nadi-samskara": ["context", "search", "get", "health", "add", "update"].map(
        (op) => `samsk_${op}`,
    ),
    "noid-feedback": ["report_feedback"],
    "noid-radar": ["radar_card"],
    "noid-session-title": ["session_title"],
    "noid-chat-search": ["chat_search"],
};

// Never inherited or safe for children. Only explicit bot selections can use these owners.
const ROUTING_GROUPS = {
    "noid-delegations": ["bot_delegate"],
};

export const ROUTING_STUBS: ReadonlySet<string> = new Set(Object.values(ROUTING_GROUPS).flat());
export const SAFE_TRIAL_TOOLS: ReadonlySet<string> = new Set(Object.values(SAFE_GROUPS).flat());
export const STUB_TRIAL_TOOLS: ReadonlySet<string> = new Set(Object.values(STUB_GROUPS).flat());
export const TOOL_EXTENSION_MAP: Readonly<Record<string, string>> = Object.fromEntries(
    Object.entries({
        ...SAFE_GROUPS,
        ...STUB_GROUPS,
        ...ROUTING_GROUPS,
        // Owner lookup only: never inherited, safe, or a routing stub.
        "noid-sessions": ["session_read"],
    }).flatMap(([extension, tools]) => tools.map((tool) => [tool, extension])),
);

export function classifyTrialTool(name: string): TrialToolClass {
    if (SAFE_TRIAL_TOOLS.has(name)) {
        return "safe";
    }

    return STUB_TRIAL_TOOLS.has(name) ? "stub" : "deny";
}

export function partitionBotTools(candidates: readonly string[]) {
    const { safe, stub, deny } = Object.groupBy(new Set(candidates), classifyTrialTool);

    return { safe: safe ?? [], stubbed: stub ?? [], omitted: deny?.sort() ?? [] };
}

export function extensionsForBotTools(
    tools: readonly string[],
    options: { codemode: boolean; compaction: boolean; subagents: boolean; toolSearch: boolean },
): string[] {
    const names = new Set([
        "coding-tools",
        "pocket-prompt",
        "noid-repeat-guard",
        ...(options.compaction ? ["noid-approvals"] : []),
        ...(options.codemode ? ["pocket-codemode", "noid-codemode-budget"] : []),
        ...(options.subagents ? ["pocket-subagents", "pocket-agent-teams"] : []),
        ...(options.toolSearch ? ["pocket-tool-search"] : []),
        ...tools
            .filter((name) => Object.hasOwn(TOOL_EXTENSION_MAP, name))
            .map((name) => TOOL_EXTENSION_MAP[name]!),
    ]);

    names.delete(TRIAL_EXTENSION);

    return [...names, TRIAL_EXTENSION];
}

/** Resolve after every tool owner, independently of the reloadable trial hooks. */
export function extensionsForBotTrial(...args: Parameters<typeof extensionsForBotTools>): string[] {
    const names = extensionsForBotTools(...args);

    names.splice(-1, 0, BOT_TRIAL_ISOLATION);

    return names;
}
