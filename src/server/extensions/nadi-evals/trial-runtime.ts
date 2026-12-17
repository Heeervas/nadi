import type { Agent, ToolRegistration } from "@earendil-works/pi-durable";
import { evalError } from "./shared.ts";
import { TOOL_EXTENSION_MAP } from "./trial-policy.ts";
import type { NadiApp } from "../../app.ts";
import type { TrialFunctionModels } from "../../extension-runtime/host.ts";
import {
    configuredFunctionModel,
    visionSettings,
} from "../../nadi/function-models/function-models.ts";
import { findModel } from "../../models/providers/models.ts";

/** Server day only, so the prompt stays cache-friendly through the day. */
export function promptDay() {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const today = new Date().toLocaleDateString("en-CA", { timeZone: zone });

    return { today, zone };
}

/** Preview captures values, never model objects or live readers. */
export function captureTrialRuntime(app: NadiApp, primary: string, slots: TrialFunctionModels) {
    const own = findModel(app.models, primary);
    const summary =
        slots.compactionModel === undefined
            ? own
            : configuredFunctionModel(app, slots.compactionModel);

    if (!own || !summary) {
        return evalError("Trial primary or compaction model unavailable.");
    }

    const { reserveTokens, keepRecentTokens } = app.compactionPolicy(own);
    const { config } = app;

    return {
        ...promptDay(),
        sharedPromptCache: config.sharedPromptCache,
        toolSearchMatches: config.limit("toolSearchMatches"),
        codemodeInlineTokens: config.limit("codemodeInlineTokens"),
        codemodeTimeoutSeconds: config.limit("codemodeTimeoutSeconds"),
        visionTimeoutMs: visionSettings(app).timeoutMs,
        visionDescriptionChars: config.limit("visionDescriptionChars"),
        visionAnswerChars: config.limit("visionAnswerChars"),
        summaryChars: config.limit("summaryChars"),
        summaryTokens: config.limit("summaryTokens"),
        summaryMessageChars: config.limit("summaryMessageChars"),
        summaryArgumentsChars: config.limit("summaryArgumentsChars"),
        summaryResultChars: config.limit("summaryResultChars"),
        reserveTokens,
        keepRecentTokens,
        summaryReserveTokens:
            summary === own ? reserveTokens : app.compactionPolicy(summary).reserveTokens,
    };
}

export type TrialRuntimeSettings = Readonly<ReturnType<typeof captureTrialRuntime>>;
export type TrialToolView = {
    deferredTools: readonly string[];
    toolDescriptions?: Readonly<Record<string, string>>;
};

export function installedDeferredTools(app: NadiApp) {
    const tools = app.registeredTools();
    const search = tools.find(
        ({ extension }) => extension.name === "pocket-tool-search",
    )?.extension;
    const waiting = new Set(
        search?.wraps?.flatMap((wrap) => (wrap.kind === "tool" ? [wrap.tool] : [])),
    );

    return tools
        .filter(({ tool }) => tool.deferred || waiting.has(tool.name))
        .map(({ tool }) => tool.name);
}

// A model-only tool can vanish from all three arrays if the live search wrapper goes away.
// Search still checks the exact lease allowlist; this metadata cannot execute anything.
function capabilityMetadata(agent: Agent) {
    const name = "request_capability";
    const owner = agent.extensions.find((extension) => extension.name === TOOL_EXTENSION_MAP[name]);
    const tool = owner?.tools?.find(
        (item) => item.name === name && item.callers?.includes("model"),
    );

    if (!tool) {
        return undefined;
    }

    const { description, parameters, callers } = tool;

    return {
        name,
        description,
        parameters,
        callers,
        async execute(): Promise<never> {
            throw new Error("Search metadata only.");
        },
    };
}

/** Leave direct declarations and executable wrappers in place. */
export function projectTrialTools(agent: Agent, view?: TrialToolView): Agent {
    if (!view) {
        return agent;
    }

    const offered = new Set(agent.tools.map((tool) => tool.name));
    const waiting = new Set(view.deferredTools.filter((name) => !offered.has(name)));
    const descriptions = view.toolDescriptions ?? {};
    const project = (tool: ToolRegistration): ToolRegistration => ({
        ...tool,
        deferred: waiting.has(tool.name) ? true : undefined,
        ...(Object.hasOwn(descriptions, tool.name)
            ? { description: descriptions[tool.name]! }
            : {}),
    });

    const byName = new Map([...agent.deferred, ...agent.callable].map((tool) => [tool.name, tool]));
    const deferred: ToolRegistration[] = [];

    for (const name of waiting) {
        const tool =
            byName.get(name) ??
            (name === "request_capability" ? capabilityMetadata(agent) : undefined);

        if (tool && (!tool.callers || tool.callers.includes("model"))) {
            deferred.push(project(tool));
        }
    }

    return { ...agent, callable: agent.callable.map(project), deferred };
}
