import type { NadiHost, TrialFunctionModels } from "../../extension-runtime/host.ts";
import { evalError } from "./shared.ts";
import type { TrialRecall } from "./trial-recall.ts";
import type { TrialConfiguration } from "./template.ts";
import {
    classifyTrialTool,
    extensionsForBotTrial,
    ROUTING_STUBS,
    TOOL_EXTENSION_MAP,
} from "./trial-policy.ts";

type Profile = ReturnType<NadiHost["ownerAgentFiles"]>[number];

function slotsFor(
    host: NadiHost,
    settings: TrialConfiguration["settings"],
    profile?: Profile,
): TrialFunctionModels {
    const slots = host.ownerFunctionModels();
    const overrides = profile?.functionModels;

    return {
        ...slots,
        visionModel: overrides?.visionModel ?? slots.visionModel,
        visionMode: settings?.visionMode ?? overrides?.visionMode ?? slots.visionMode,
        classifyModel: settings?.classifyModel ?? slots.classifyModel,
        compactionModel: overrides?.compactionModel ?? slots.compactionModel,
        compactionThinking: overrides?.compactionThinking ?? slots.compactionThinking,
    };
}

function switchesFor(config: TrialConfiguration, recall?: TrialRecall) {
    if (config.mcp?.length) {
        evalError("MCP grants are not available in bot trials.");
    }

    if (config.settings?.approvals?.mode === "manual") {
        evalError("Hidden bot trials cannot show approval cards.");
    }

    return {
        routing: config.harness === "bot" && config.tools?.agent !== undefined,
        sessions: recall && "sessions" in recall,
        codemode: config.settings?.codemode === true,
        toolSearch: config.settings?.toolSearch,
        subagents: config.subagents !== undefined,
        compaction: config.settings?.compaction === true,
    };
}

function permittedBy(
    installed: Map<string, string>,
    media: Awaited<ReturnType<NadiHost["trialMedia"]>>,
    switches: ReturnType<typeof switchesFor>,
) {
    const enabled = new Map([
        ["eval_mcp", false],
        ["team", switches.subagents],
        ["codemode", switches.codemode],
        ["classify", media.classifier],
        ["vision_analyze", media.vision],
    ]);

    return (name: string) =>
        (classifyTrialTool(name) !== "deny" ||
            (switches.routing &&
                (ROUTING_STUBS.has(name) || (switches.sessions && name === "session_read")))) &&
        installed.get(name) === TOOL_EXTENSION_MAP[name] &&
        (!enabled.has(name) || enabled.get(name) === true);
}

async function selectTools(
    host: NadiHost,
    config: TrialConfiguration,
    projection: ReturnType<NadiHost["trialProfile"]>,
    switches: ReturnType<typeof switchesFor>,
    slots: TrialFunctionModels,
) {
    const explicit = config.tools?.agent;
    const selected = explicit ?? projection.tools;
    const candidates =
        switches.toolSearch === false
            ? selected.filter((name) => name !== "tool_search")
            : selected;
    const classifier = projection.installed.has("classify") && candidates.includes("classify");
    const media = await host.trialMedia(slots, classifier);
    const allowed = permittedBy(projection.installed, media, switches);
    const features = [
        ...(switches.codemode ? ["codemode"] : []),
        ...(switches.subagents ? ["team"] : []),
        ...(switches.toolSearch ? ["tool_search"] : []),
    ];
    const tools: string[] = [];
    const omitted = new Set(explicit ? [] : projection.unprojected);

    if (projection.mcp.length) {
        omitted.add("eval_mcp");
    }

    for (const name of new Set([...candidates, ...features])) {
        if (allowed(name)) {
            tools.push(name);
        } else if (explicit || features.includes(name)) {
            evalError(
                `Unavailable bot trial tool: ${name}. Check the tool, extension, switch and model settings.`,
            );
        } else {
            omitted.add(name);
        }
    }

    return {
        tools,
        omitted: [...omitted].sort(),
        stubbed: tools.filter((name) => classifyTrialTool(name) !== "safe").sort(),
    };
}

/** Only expose the requested, applied dimensions. The rest of the runtime stays private. */
function applyBotSettings(
    runtime: ReturnType<NadiHost["captureTrialRuntime"]>,
    tools: string[],
    inline: string[],
    {
        codemode: _code,
        compaction: _compact,
        approvals: _approval,
        ...settings
    }: NonNullable<TrialConfiguration["settings"]> = {},
) {
    if (settings.classifyModel !== undefined && !tools.includes("classify")) {
        evalError("classifyModel requires classify and an available classifier.");
    }

    if (settings.codemodeInlineTokens !== undefined && !inline.length) {
        evalError("codemodeInlineTokens requires Codemode and a non-deferred Codemode-only tool.");
    }

    return {
        overrides: Object.keys(settings).length ? { settings } : {},
        runtime: {
            ...runtime,
            codemodeInlineTokens: settings.codemodeInlineTokens ?? runtime.codemodeInlineTokens,
        },
    };
}

export async function resolveBotHarness(
    host: NadiHost,
    config: TrialConfiguration,
    profile: Profile | undefined,
    primary: string,
    recall?: TrialRecall,
) {
    if (!host.trialProfile || !host.trialVisionHook) {
        return evalError("Restart Nadi before previewing bot trials.");
    }

    const bot = {
        id: `eval-bot:${profile?.name ?? "default"}`,
        name: profile?.name ?? "Bot",
        role: profile?.description ?? "",
        kind: "computer" as const,
    };
    const functionModels = slotsFor(host, config.settings, profile);
    const switches = switchesFor(config, recall);
    const projection = host.trialProfile(profile, bot, functionModels.visionMode);
    const selection = await selectTools(host, config, projection, switches, functionModels);
    const { tools } = selection;
    const toolSearch = tools.includes("tool_search");
    const extensions = extensionsForBotTrial(tools, { ...switches, toolSearch });

    for (const name of extensions) {
        if (!host.hasExtension(name)) {
            evalError(`Enable ${name} or restart Nadi before previewing bot trials.`);
        }
    }

    const hidden = host.trialHidden(tools, projection.codemodeTools, extensions);
    const waiting = new Set(toolSearch || switches.codemode ? host.installedDeferredTools() : []);

    // This stub can only be called by the model, never from Codemode.
    if (!toolSearch) {
        waiting.delete("request_capability");
    }

    const deferredTools = tools.filter((name) => waiting.has(name));
    const modelTools = tools.filter((name) => !waiting.has(name) && !hidden.includes(name));

    const runtime = host.captureTrialRuntime(primary, switches.compaction ? functionModels : {});
    const inline = hidden.filter((name) => !waiting.has(name));

    return {
        bot,
        functionModels,
        ...applyBotSettings(runtime, tools, inline, config.settings),
        extensions,
        ...selection,
        modelTools,
        deferredTools,
        compaction: switches.compaction,
        codemode: switches.codemode,
        mcp: [] as string[],
    };
}
