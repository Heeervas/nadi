/**
 * Tool search keeps tools that few conversations use out of every request until Pi asks for them. Each of them, with its
 * prompt section, costs tokens on every request of every conversation; here Pi gets one `tool_search` tool and a line
 * that names what it can load, and a search loads the matches for the next call. Loaded tools stay offered on that
 * branch. Turn this module off and every tool below is offered again, as before.
 *
 * Set `deferredTools` in config.json to choose which local tools wait.
 * From pi-pocket 0.27 (PR #224, #225).
 */

import {
    createToolSearchExtension,
    TOOL_SEARCH_TOOL_NAME,
} from "@earendil-works/pi-durable/tool-search";
import { CODEMODE_TOOL_NAME, namespacesOf } from "@earendil-works/pi-durable/codemode";
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import {
    type ConversationId,
    LiveDoc,
    type PromptSection,
    defineExtension,
    type ToolExecutionApi,
    type ToolRegistration,
    section,
    wrapTool,
} from "@earendil-works/pi-durable";
import type { NadiHost } from "../extension-runtime/host.ts";
import { limitRow } from "../runtime/limits.ts";
import { projectTrialTools } from "./nadi-evals/trial-runtime.ts";
import { browserGuide } from "./browser.ts";

/** A conversation's agent, as a tool call sees it. */
type Agent = Awaited<ReturnType<ToolExecutionApi<never>["agent"]>>;

const SEARCH_DEFAULT = limitRow("toolSearchMatches").default;

/**
 * Tools that wait to be searched for: what each is for, and what its prompt section would say, for the codemode route,
 * where the section never shows. A section shows only while its tool is offered (`browser.ts` checks), so a waiting
 * tool's text waits with it.
 */
const DEFERRED: Record<
    string,
    { use: string; note?: (host: NadiHost, id: ConversationId) => string }
> = {
    browser: {
        use: "open and test web pages in a real browser (prefer over desktop for web tasks)",
        note: browserGuide,
    },
    desktop: {
        use: "control native GUI windows on the shared computer by mouse/keyboard (last resort; use browser for web pages)",
    },
    schedule: { use: "schedule a one-off or repeating prompt in this chat" },
    session_schedule: { use: "schedule a one-off or repeating prompt in another session" },
    watch_pr: {
        use: "watch a pull request's checks, conflicts, and review comments from this chat",
    },
    session_watch_pr: {
        use: "watch a pull request's checks, conflicts, and review comments from another session",
    },
    gate: { use: "create, read, test, or delete Host gate scripts in <dataDir>/gates/" },
    routine: {
        use: "create (also script-only one-offs), list, gate, run, or stop repeating bot routines with history",
    },
    webhook: { use: "create, list, gate, rotate, or remove incoming webhooks" },
    background: {
        use: "run long commands on Host in the background across restarts, read output, and stop them",
    },
    antigravity: {
        use: "hand a whole task to Google's Antigravity CLI (agy) as a durable Host background subagent",
    },
    bot_create: { use: "create a new bot profile" },
    bot_update: { use: "update an existing bot profile's role or instructions" },
    bot_archive: { use: "archive a bot profile" },
    skill_sort_dry_run: { use: "preview organizing skills across folders without moving files" },
    classify: { use: "run structured multi-question classification over text or JSON state" },
};

/**
 * A model whose provider takes tool changes in the messages (Claude 4.8 and 5 and later) keeps its tool list, and its
 * prompt cache, when a tool loads. For any other model a load changes the list and writes the cache again, so there
 * the tool is not loaded: Pi gets its description and parameters in the result, and calls it from a codemode script,
 * which can call a tool that is not offered. The conversation's tool list never changes.
 */
const throughCodemode = (agent: Agent, models: ToolExecutionApi<never>["models"]) => {
    const ref = agent.model;
    const compat =
        ref === undefined
            ? undefined
            : (models.getModel(ref.provider, ref.modelId)?.compat as
                  | {
                        supportsMidConvoSystemMessages?: boolean;
                        supportsMidConvoToolChanges?: boolean;
                    }
                  | undefined);

    return (
        (compat?.supportsMidConvoSystemMessages !== true ||
            compat?.supportsMidConvoToolChanges !== true) &&
        agent.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME)
    );
};

function deferredLines(
    host: NadiHost,
    agent: Agent,
    descriptions: Readonly<Record<string, string>>,
): string[] {
    const namespaces = namespacesOf(agent.extensions);
    const shown = new Set<string>();
    const lines: string[] = [];

    for (const tool of agent.deferred) {
        const namespace = namespaces.get(tool.name);

        if (namespace === undefined) {
            const use = Object.hasOwn(descriptions, tool.name)
                ? tool.description
                : (DEFERRED[tool.name]?.use ?? tool.description.split(".")[0]!);

            lines.push(`- ${tool.name}: ${host.text.defang(use)}`);
        } else if (!shown.has(namespace.name)) {
            shown.add(namespace.name);
            lines.push(
                `- ${namespace.name}: ${host.text.defang(namespace.description)} (search by namespace or tool keywords)`,
            );
        }
    }

    return lines;
}

function exactMatches(query: string, limit: number, agent: Agent): string[] {
    const names = query.split(/[\s,]+/).filter(Boolean);
    const waiting = agent.deferred.map(({ name }) => name);

    if (names.length > 0 && names.every((name) => waiting.includes(name))) {
        return names;
    }

    if (!Number.isInteger(limit) || limit <= 0) {
        return []; // Let native search report invalid limits.
    }

    const namespaces = namespacesOf(agent.extensions);

    return waiting.filter((name) => namespaces.get(name)?.name === query.trim()).slice(0, limit);
}

function explain(host: NadiHost, names: string[], agent: Agent, conversationId: ConversationId) {
    return names
        .map((name) => {
            const tool = agent.deferred.find((each) => each.name === name)!;
            const note = DEFERRED[name]?.note?.(host, conversationId) ?? "";
            const description = host.text.defang(tool.description);
            const parameters = host.text.defang(JSON.stringify(tool.parameters));

            return `## ${name}\nCall it from a codemode script: await tools.${toCodemodeIdentifier(name)}({ ...args })\n${description}\n${note}\nParameters (JSON Schema): ${parameters}`;
        })
        .join("\n\n");
}

function deferredSection(host: NadiHost): PromptSection {
    return section("deferred_tools", async ({ agent: original, conversationId, read }, context) => {
        const view = host.trialToolView?.(conversationId);
        const agent = projectTrialTools(original, view);

        if (
            !agent.tools.some(({ name }) => name === TOOL_SEARCH_TOOL_NAME) ||
            agent.deferred.length === 0
        ) {
            return undefined;
        }

        const live = await read?.snapshot?.(LiveDoc, conversationId, context);
        const taskId = live?.run?.taskId;
        const allowed =
            taskId !== undefined && host.inspectTurnTools !== undefined
                ? (
                      await host.inspectTurnTools(
                          conversationId,
                          taskId,
                          "generation",
                          agent.deferred.map(({ name }) => name),
                          context,
                      )
                  ).allowed
                : await host.toolsAllowed(conversationId, context);
        const deferred = agent.deferred.filter(({ name }) => allowed(name));

        if (!allowed(TOOL_SEARCH_TOOL_NAME) || deferred.length === 0) {
            return undefined;
        }

        const lines = deferredLines(host, { ...agent, deferred }, view?.toolDescriptions ?? {});

        return `Load a tool before you use it: ${TOOL_SEARCH_TOOL_NAME} with a name or keywords. Waiting:\n${lines.join("\n")}`;
    });
}

function codemodeSearchResult(
    host: NadiHost,
    agent: Agent,
    api: ToolExecutionApi,
    result: Awaited<ReturnType<ToolRegistration["execute"]>>,
    loaded: string[],
): Awaited<ReturnType<ToolRegistration["execute"]>> {
    if (loaded.length === 0 || !throughCodemode(agent, api.models)) {
        return result;
    }

    const callableNames = new Set(agent.callable.map(({ name }) => name));
    const viaCodemode = loaded.filter((name) => callableNames.has(name));
    const directOnly = loaded.filter((name) => !callableNames.has(name));

    if (viaCodemode.length === 0) {
        return result;
    }

    const codemodeText = `Use these through codemode:\n\n${explain(host, viaCodemode, agent, api.conversationId)}`;

    if (directOnly.length === 0) {
        return {
            output: [{ type: "text", text: codemodeText }],
            details: { loaded: [] },
        };
    }

    return {
        output: [
            {
                type: "text",
                text: `Loaded ${directOnly.join(", ")}. Use them from your next call.\n\n${codemodeText}`,
            },
        ],
        details: { loaded: directOnly },
        control: { addTools: directOnly },
    };
}

function searchLimit(host: NadiHost, id: ConversationId) {
    return (
        host.trialRuntime?.(id)?.toolSearchMatches ??
        host.limit?.("toolSearchMatches") ??
        SEARCH_DEFAULT
    );
}

export default function createToolSearch(host: NadiHost) {
    const base = createToolSearchExtension();
    const search = base.tools![0]!;

    // A query that is only names of waiting tools loads exactly those: a BM25 search for "browser" also matches every
    // tool whose text mentions one, and each load is kept for the branch.
    const exact: ToolRegistration = {
        ...search,
        // Loading a tool's schema changes nothing a person needs to allow.
        annotations: { readOnlyHint: true },
        description:
            "Load tools that wait (deferred_tools lists them) before you use them. Search by tool names (`browser` or `browser, schedule`), a namespace, or tool keywords.",
        parameters: obj(
            {
                query: str({ description: "Names of waiting tools, or words to search for." }),
                limit: opt(num({ description: "Matches a text search loads." })),
            },
            { open: true },
        ),
        async execute(args: { query: string; limit?: number }, api, context) {
            const view = host.trialToolView?.(api.conversationId);
            const current = projectTrialTools(await api.agent(context), view);
            const allowed = await host.toolsAllowed(api.conversationId, context);
            const inspection = await host.inspectToolSearch?.(
                api.conversationId,
                api.taskId,
                args.query,
                current,
                allowed,
                context,
            );
            const agent = {
                ...current,
                deferred: current.deferred.filter(
                    ({ name }) => allowed(name) && inspection?.canLoad(name) !== false,
                ),
            };
            const limit = args.limit ?? searchLimit(host, api.conversationId);
            const names = exactMatches(args.query, limit, agent);
            const result =
                names.length > 0
                    ? ({
                          output: [
                              {
                                  type: "text",
                                  text: `Loaded ${names.join(", ")}. Use them from your next call.`,
                              },
                          ],
                          details: { loaded: names },
                          control: { addTools: names },
                      } as Awaited<ReturnType<typeof search.execute>>)
                    : await search.execute(
                          { ...args, limit } as never,
                          { ...api, agent: async () => agent },
                          context,
                      );
            const loaded = (result.details as { loaded?: string[] } | undefined)?.loaded ?? [];

            const routed = codemodeSearchResult(host, agent, api, result, loaded);
            const notes = inspection?.notes(loaded.length === 0);

            return notes?.length
                ? {
                      ...routed,
                      output: [
                          ...(routed.output ?? []),
                          { type: "text", text: `Capability lookup:\n${notes.join("\n")}` },
                      ],
                  }
                : routed;
        },
    } as ToolRegistration;

    return defineExtension({
        name: "pocket-tool-search",
        tools: [exact],
        sections: [deferredSection(host)],
        wraps: host.deferredTools.map((name) =>
            wrapTool({ name } as ToolRegistration, (tool) => ({ ...tool, deferred: true })),
        ),
    });
}
