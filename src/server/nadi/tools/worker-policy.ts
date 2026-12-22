/**
 * The one effective tool policy of a named worker (`subagent` with `agent`), read live at every ask. Declaration
 * (`ToolPolicies.derive`), tool search and Codemode (`inspectTurnTools`), execution (`check`, `atEffect`, an MCP call's
 * `authorize`) and recovery all reach it through `ToolPolicies.allows`, so none of them can disagree.
 *
 * - Local tools come from the target profile's live list, what the spawn asked for, and its placement. The caller adds
 *   none. The caller's own live list also caps them, unless the caller may delegate to the target now (its live
 *   `delegates`) and the worker runs in the target's own environment.
 * - MCP: the caller's own MCP tools as its persistent policy allows them now (a frozen chat's capped by its bot's live
 *   grants; never its chat's temporary or work grants) minus the target's explicit denies,
 *   plus, while the caller may delegate to the target, the target's grants that are read-only by explicit evidence
 *   (`McpManager.programRead`: the owner's `toolAccess: read`, or a `readOnlyHint` the owner's classifier agrees with;
 *   never destructive or approval-gated; at the live generation and digest). Anything else is asked for with
 *   `request_capability`. A spawn that asked for no tools (`tools: []`, its record's `noTools`) gets no MCP either.
 * - Exclusions (the target's `excludeTools`, template ones included, and `!server:tool` denies), system tools and the
 *   placement win over every grant: inherited, borrowed, temporary or work-scoped (`ToolPolicies.#grantCeiling`).
 * - `request_capability` is always there: what a worker lacks it asks for, for its task only.
 * - A linked session worker (`team` session engine) always has `team` to message its team: `team-router.ts` keeps a
 *   worker whose own profile lacks it to `ask`, `reply`, `send` and `list`.
 * - Workers bound before this (no `composition` on their record) keep the earlier rule: everything intersected, no MCP.
 */
import type { Context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    type AgentState,
    type ConversationId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { BotProfile } from "../bots/bots.ts";
import { mcpToolName } from "../mcp/tools.ts";
import { CAPABILITY_REQUEST_TOOL, type ToolSelection } from "./policy-types.ts";

/** The team tool: a linked session worker's way to message its team. */
export const TEAM_TOOL = "team";

/** Stored on a named child's record (`BotPolicies.namedChildren`): it follows this file's rule. */
export const WORKER_COMPOSITION = 1;

type Filter = AgentState["tools"];

export const permits = (selection: Filter, name: string): boolean =>
    Array.isArray(selection) ? selection.includes(name) : !selection?.remove.includes(name);

export type WorkerMcp = {
    /** The caller's live grant covers it and the target does not deny it. */
    inherited: (name: string) => boolean;
    /** The target's own grants with explicit read-only evidence, checked at this ask. */
    borrowed: ReadonlySet<string>;
};

export const NO_WORKER_MCP: WorkerMcp = { inherited: () => false, borrowed: new Set() };

/** The spawn asked for no tools (`tools: []`): an empty ceiling, MCP included. */
export const asksNoTools = (requested: readonly string[] | undefined) => requested?.length === 0;

export type WorkerPolicy = {
    /** What the spawn froze (`namedChildren[child].tools`) and the worker's chat holds now. */
    stored: Filter;
    state: Filter;
    /** The target profile's live list. */
    target: Filter;
    /** The caller's chat and its bot's live list: a ceiling unless `delegated`. */
    caller: Filter[];
    composed: boolean;
    delegated: boolean;
    /** A linked session worker: it may message its team with `team`. */
    peer: boolean;
    mcp: WorkerMcp;
    excluded: (name: string) => boolean;
    system: (name: string) => boolean;
};

/** The worker's grant for one tool. Temporary and work grants are added by the caller, after `excluded`. */
export function workerAllows(policy: WorkerPolicy): (name: string) => boolean {
    const ceilings = policy.composed && policy.delegated ? [] : policy.caller;

    return (name) => {
        if (policy.excluded(name) || policy.system(name)) {
            return false;
        }

        // A worker asks for what it lacks; the owner's card decides.
        if (name === CAPABILITY_REQUEST_TOOL) {
            return policy.composed;
        }

        if (name === TEAM_TOOL && policy.peer) {
            return true;
        }

        if (mcpToolName(name)) {
            return policy.composed && (policy.mcp.inherited(name) || policy.mcp.borrowed.has(name));
        }

        return [policy.stored, policy.state, policy.target, ...ceilings].every((filter) =>
            permits(filter, name),
        );
    };
}

/** The caller's live `delegates` name the target (or are `all`); `#mayDelegateTo` adds the rest of eligibility. */
export function delegateCovers(list: ToolSelection["delegates"], target: BotProfile): boolean {
    const name = target.name.toLowerCase();

    return list === "all" || list?.some((each) => each.toLowerCase() === name) === true;
}

/** Explicit exclusions: the profile's own `excludeTools`, and its exact MCP denies (`!server:tool`). */
export function profileExclusions(
    app: NadiApp,
    excludeTools: readonly string[] | undefined,
    mcp: readonly string[] | undefined,
): (name: string) => boolean {
    const local = new Set(excludeTools ?? []);
    const denies = (mcp ?? []).filter((entry) => entry.startsWith("!"));

    return (name) =>
        local.has(name) ||
        (denies.length > 0 && mcpToolName(name) && app.mcp.excluded(denies, name));
}

/** The worker's MCP tools: inherited from the caller, and borrowed read-only from the target. */
export async function isAutoVisionAllowed(
    app: NadiApp,
    id: ConversationId,
    ctx: Context,
    eligible: boolean,
    vision: { tool: string; extension: string },
    tx?: Tx,
): Promise<boolean> {
    if (!eligible) {
        return false;
    }

    const state = await readAgentState(app, id, ctx, tx);

    return (
        state !== undefined &&
        permits(state.tools, "read") &&
        permits(state.tools, vision.tool) &&
        app
            .registeredTools()
            .some(
                ({ extension, tool }) =>
                    extension.name === vision.extension && tool.name === vision.tool,
            )
    );
}

export function readAgentState(
    app: NadiApp,
    id: ConversationId,
    ctx: Context,
    tx?: Tx,
): Promise<AgentState | undefined> {
    return tx !== undefined ? tx.doc(AgentDoc, id) : app.harness.snapshot(AgentDoc, id, ctx);
}

export async function workerMcp(
    app: NadiApp,
    caller: (name: string) => boolean,
    target: string[] | undefined,
    delegated: boolean,
    ctx: Context,
    tx?: Tx,
): Promise<WorkerMcp> {
    const denies = (target ?? []).filter((entry) => entry.startsWith("!"));
    const inherited = (name: string) => caller(name) && !app.mcp.excluded(denies, name);
    const borrowed = new Set<string>();

    if (delegated && target !== undefined) {
        for (const name of app.mcp.selection(target).granted) {
            if (
                !inherited(name) &&
                (await app.mcp.programRead(name, ctx, false, tx)) !== undefined
            ) {
                borrowed.add(name);
            }
        }
    }

    return { inherited, borrowed };
}

/**
 * The worker's MCP declaration as the catalog stands: its tools, the rest, and the servers' extensions (those of both
 * grant lists; a tool outside `granted` stays hidden by the tool list).
 */
export function workerMcpSelection(
    app: NadiApp,
    mcp: WorkerMcp,
    grants: readonly (string[] | undefined)[],
) {
    const all = app.mcp.selection([]).denied;
    const granted = all.filter((name) => mcp.inherited(name) || mcp.borrowed.has(name));
    const extensions = new Set(
        grants.flatMap((each) => (each === undefined ? [] : app.mcp.selection(each).extensions)),
    );

    return {
        granted,
        denied: all.filter((name) => !granted.includes(name)),
        extensions: [...extensions],
    };
}
