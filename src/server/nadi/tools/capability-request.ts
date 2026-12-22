/**
 * Just-In-Time (JIT) capability requests (`request_capability`):
 * Lets any active bot pause its turn with an owner-only inline approval card to request
 * a missing local tool, MCP subgroup/tool, skill, or system capability (including privileged
 * capabilities with explicit warnings), bubbling to the parent or Group room when delegated,
 * with permanent ("Grant to Bot") or crash-safe 1-turn ("This turn only") activation and
 * 3rd-use automatic Pin highlighting.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lstatSync } from "node:fs";
import { BACKGROUND_CONTEXT as background, type Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
    defineExtension,
    defineTool,
    LiveDoc,
    section,
    type ConversationId,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { NadiApp } from "../../app.ts";
import {
    hasExposedTool,
    type ApprovalAnswer,
    type AskChoice,
    type AskForm,
} from "../../extension-runtime/host.ts";
import { visible } from "../../sessions/runs/fence.ts";
import { hasExternalEventInput } from "../../sessions/submissions/requests.ts";
import { CapTempCountsDoc } from "../../storage/docs.ts";
import {
    discoverMcpSubgroups,
    discoverSkills,
    HOST_ONLY_TOOLS,
    resolveMcpGrants,
} from "../bots/bot-create-selection.ts";
import { ownerOf } from "../bots/owner.ts";
import { canonicalHostPath, hostRealpath } from "../../runtime/paths.ts";
import { hostPath, hostPathFromComputer, refusal } from "../skills/skill-folders.ts";
import {
    describeSkillSource,
    placeSkillSources,
    scanSkillSource,
    skillSourceTarget,
    type SkillSourceScan,
} from "../skills/skill-source.ts";
import { fitsSkillList } from "../skills/skills.ts";
import { describe } from "../../runtime/errors.ts";
import {
    escalate,
    isLinkedWorker,
    resolveEscalation,
    ROUTE_CHANGED,
    routeKey,
    type EscalationRoute,
    type WorkKey,
} from "./origin-escalation.ts";
import {
    CAPABILITY_REQUEST_TOOL,
    SESSION_DISPATCH_TOOLS,
    MAIN_TOOLS,
    SYSTEM,
    type BotSystemCapabilities,
} from "./policy-types.ts";

/** What one skill-source folder shows and what trusting it writes, fixed before the card. */
type SourcePlan = {
    root: string;
    target: string;
    manifest: string;
    skills: string[];
    lines: string[];
};

/** Legacy single-item plans stay bare `SourcePlan` for replay/digest compatibility; batches use `{ items }`. */
type StoredSourcePlan = SourcePlan | { items: SourcePlan[] };
type BotEntry = ReturnType<NadiApp["bots"]["list"]>[number];
type Owner = NonNullable<ReturnType<typeof ownerOf>>;
type SourceCtx = {
    bot: BotEntry["bot"];
    items: readonly SourcePlan[];
    targets: readonly BotEntry[];
    reason: string;
};

const MAX_SKILL_SOURCE_PATHS = 8;

export const CAPABILITY_REQUEST_EXTENSION = "nadi-capability-request";
export { CAPABILITY_REQUEST_TOOL } from "./policy-types.ts";

const MAX_TEMP_COUNT_KEYS = 200;

const FORBIDDEN_JIT_TOOLS = new Set([
    "eval_mcp",
    ...MAIN_TOOLS,
    "computer_maintenance",
    CAPABILITY_REQUEST_TOOL,
]);
const SESSION_DISPATCH_REFUSAL =
    "session_start and session_send stay with the main bot. Use team for workers here, or bot_delegate for another bot.";

function jitToolRefusal(name: string, main: boolean): string | undefined {
    if (FORBIDDEN_JIT_TOOLS.has(name)) {
        return `Tool "${name}" cannot be requested via request_capability.`;
    }

    return !main && SESSION_DISPATCH_TOOLS.includes(name) ? SESSION_DISPATCH_REFUSAL : undefined;
}

/**
 * A system capability's tools a request may bring, never the main bot's own or session dispatch to another bot. Mail
 * brings `bot_delegate`: whom it reaches stays its "Can delegate to" list (and the main bot for direct mail), checked
 * each turn and call, so a grant never widens recipients.
 */
function jitSystemTools(key: keyof BotSystemCapabilities, main: boolean): string[] {
    const mainOnly = [...MAIN_TOOLS, ...SESSION_DISPATCH_TOOLS];

    return SYSTEM[key].filter((name) => main || !mainOnly.includes(name));
}

// Session history is set in the bot's Tools settings only: a turn grant would reopen session_read's old modes.
const SYSTEM_KEYS: (keyof BotSystemCapabilities)[] = (
    Object.keys(SYSTEM) as (keyof BotSystemCapabilities)[]
).filter((key) => key !== "sessionHistory" && key !== "sessionHistoryPi");

const PRIVILEGED_SYSTEM_WARNINGS: Partial<Record<keyof BotSystemCapabilities, string>> = {
    sessionTools:
        "Session tools acts as owner across Host sessions (list, read, follow, stop, archive and schedule messages). Starting and messaging sessions stay with the main bot.",
    desktop: "Desktop lets this bot view and control the shared Computer GUI.",
    botSettings: "Bot settings lets this bot modify its own profile settings.",
};

const GUIDANCE =
    "If a task needs a local tool, MCP subgroup/tool, skill, or system capability you lack, call request_capability(kind, name, reason) instead of giving up: the owner gets a 1-tap approval card and your turn resumes with it active.";

export type ResolvedCapabilityGrant =
    | {
          kind: "tool";
          canonicalKey: string;
          label: string;
          summary: string;
          toolName: string;
          agentToolNames: string[];
          hasWrite: false;
          privilegedWarning?: undefined;
      }
    | {
          kind: "mcp";
          canonicalKey: string;
          label: string;
          summary: string;
          grants: string[];
          readGrants: string[];
          writeGrants: string[];
          agentToolNames: string[];
          hasWrite: boolean;
          privilegedWarning?: undefined;
      }
    | {
          kind: "skill";
          canonicalKey: string;
          label: string;
          summary: string;
          skillName: string;
          agentToolNames: string[];
          hasWrite: false;
          privilegedWarning?: undefined;
      }
    | {
          kind: "system";
          canonicalKey: string;
          label: string;
          summary: string;
          systemKey: keyof BotSystemCapabilities;
          agentToolNames: string[];
          hasWrite: false;
          privilegedWarning?: string;
      };

const reply = (text: string, addTools?: string[]) => ({
    output: [{ type: "text" as const, text }],
    ...(addTools && addTools.length > 0 ? { control: { addTools } } : {}),
});

function formatListPreview(items: readonly string[], limit = 6): string {
    if (items.length <= limit) {
        return items.join(", ");
    }

    return `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;
}

/** Resolve the bot's anchor conversation ID across direct chats, fresh profile chats, and Group rooms. */
function anchorOf(origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>): ConversationId {
    return (origin.fresh?.anchor as ConversationId | undefined) ?? origin.groupAnchor ?? origin.id;
}

function shortChoiceBotName(name: string, max = 34): string {
    const clean = visible(name).trim();

    return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function collectSkillSourcePaths(cleanName: string, rawPaths?: string[]): string[] {
    return [
        ...new Set(
            [...(cleanName ? [cleanName] : []), ...(rawPaths ?? [])]
                .map((raw) => visible(raw).trim())
                .filter(Boolean),
        ),
    ];
}

function skillSourceDigest(
    ctx: SourceCtx,
    id: ConversationId,
    api: ToolExecutionApi,
    bubbleTo: ConversationId | undefined,
    external: boolean,
): string {
    const { items, targets, reason } = ctx;
    const body =
        items.length === 1
            ? { root: items[0]!.root, target: items[0]!.target, manifest: items[0]!.manifest }
            : { items: items.map(({ root, target, manifest }) => ({ root, target, manifest })) };

    return createHash("sha256")
        .update(
            JSON.stringify({
                id: Number(id),
                taskId: api.taskId,
                callId: api.callId,
                ...body,
                targets: targets.map((e) => e.bot.id),
                reason,
                bubbleTo: bubbleTo === undefined ? null : Number(bubbleTo),
                external,
            }),
        )
        .digest("hex")
        .slice(0, 16);
}

function formatBatchItem(it: SourcePlan): string[] {
    return [
        `• ${it.lines[0] ?? `Folder: ${it.root}`}`,
        ...it.lines.slice(1, 3).map((l) => `  ${l}`),
        ...it.lines.filter((l) => l.startsWith("⚠ ")).map((l) => `  ${l}`),
        ...(it.target === it.root ? [] : [`  Copied to: ${it.target}`]),
    ];
}

function skillSourceCard(ctx: SourceCtx, external: boolean) {
    const { bot, items, targets, reason } = ctx;
    const batch = items.length > 1;
    const labels = {
        assign: `Trust and give to ${targets.map((e) => shortChoiceBotName(e.bot.name, 20)).join(", ")}`,
        trust: "Trust only",
        reject: "Reject",
    };
    const [n, be, pro, poss] = batch
        ? ["these folders", "they are", "them", "their"]
        : ["the folder", "it is", "it", "its"];
    const choices: AskChoice[] = [
        ...(targets.length
            ? [
                  {
                      label: labels.assign,
                      description: `Trust ${n} as ${be} now and add ${pro} to these bots' skill folders.`,
                  },
              ]
            : []),
        {
            label: labels.trust,
            description: `Trust ${n} as ${be} now; Om may give ${poss} skills to bots later.`,
        },
        { label: labels.reject, description: `Do not trust ${batch ? n : "this folder"}.` },
    ];
    const cleanBot = visible(bot.name);
    const only = items[0]!;
    const lines = batch
        ? [
              `Folders (${items.length}, ${items.reduce((s, i) => s + i.skills.length, 0)} skills):`,
              ...items.flatMap(formatBatchItem),
          ]
        : [...only.lines, ...(only.target === only.root ? [] : [`Copied to: ${only.target}`])];
    const subject = batch
        ? `${cleanBot} asks to trust ${items.length} skill folders`
        : `${cleanBot} asks to trust skills from ${only.root}`;
    const form: AskForm = {
        title: batch
            ? subject
            : `${cleanBot} asks to trust skills from ${shortChoiceBotName(only.root.split("/").at(-1) ?? only.root, 40)}`,
        text: [
            `Bot: ${cleanBot}`,
            ...lines,
            `Reason: ${reason}`,
            ...(targets.length
                ? [`Give to: ${targets.map((e) => visible(e.bot.name)).join(", ")}`]
                : []),
            ...(external ? ["⚠ Triggered by an external event or relay."] : []),
            `Trusting lets ${poss} scripts run with the tools of the bots that use ${pro}.`,
        ].join("\n"),
        fields: [
            {
                name: "decision",
                label: batch ? `Trust these ${items.length} folders?` : "Trust this folder?",
                header: "Skills",
                choices,
            },
        ],
        submit: "Confirm",
    };

    return { labels, form, subject };
}

/** An answer that cannot be used: superseded, or given to a route that stopped or changed (like a capability card). */
function unusedSourceAnswer(answer: ApprovalAnswer, label: string) {
    if (answer.by === ROUTE_CHANGED) {
        return {
            text: `Cannot trust ${label}: this task stopped or its route changed. Ask again if it is still needed.`,
        };
    }

    return answer.by === "superseded"
        ? {
              text: `The trust request for ${label} was superseded. Continue without it.`,
              superseded: true,
          }
        : undefined;
}

type CapabilityArgs = {
    kind: "tool" | "mcp" | "skill" | "system" | "skill-source";
    name?: string;
    paths?: string[];
    mode?: "read" | "full";
    reason: string;
    bots?: string[];
};
type Done = { text: string; addTools?: string[] };
type Requester = NonNullable<ReturnType<CapabilityRequest["requesterOf"]>>;
type Resolved = ResolvedCapabilityGrant;
type Asked = {
    requester: Requester;
    ownerUser: Owner;
    resolved: Resolved;
    reason: string;
    doneKey: string;
};
type RunInfo = { turnKey?: string; externalEvent: boolean; prevCount: number };
type Labels = ReturnType<typeof offerLabels>;
type Offer = RunInfo & {
    capKey: string;
    labels: Labels;
    digest: string;
    work?: WorkKey;
    beneficiary?: string;
    /** A task grant's MCP entries as the card showed them (`ToolPolicies.mcpPins`). */
    mcpPins?: Record<string, string>;
};

/** The choices a card offers: permanent for the bot that works (never a worker), this turn, this task. */
function offerLabels(
    requester: Requester,
    resolved: Resolved,
    route: EscalationRoute,
    run: RunInfo,
) {
    const shortName = shortChoiceBotName(requester.bot.name);
    const promote = run.prevCount >= 2;
    const permanent = !requester.worker && route.beneficiary === requester.bot.id;

    return {
        shortName,
        promote,
        grant: !permanent
            ? undefined
            : promote
              ? `Pin to ${shortName} (used ${run.prevCount + 1}×)`
              : `Grant to ${shortName}`,
        temp: !requester.worker && run.turnKey !== undefined ? "This turn only" : undefined,
        work: route.work !== undefined && resolved.kind !== "skill" ? "For this task" : undefined,
        reject: "Reject",
    };
}

function provenanceLabel(requester: Requester, route: EscalationRoute) {
    const name = visible(requester.bot.name);

    switch (route.provenance) {
        case "worker":
            return `A worker of ${name}`;
        case "delegated":
            return `${name} (delegated by ${visible(route.sender ?? "teammate")})`;
        case "group":
            return route.work === undefined
                ? `${name} (in Group)`
                : `${name} (delegated from Group)`;
        default:
            return name;
    }
}

/** Every detail the card shows, and its route: a replay cannot approve unseen tools, provenance or destination. */
function digestFields(
    api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
    resolved: Resolved,
    route: EscalationRoute,
    shown: RunInfo & { provenance: string },
    labels: Labels,
    mcpPins: Record<string, string> | undefined,
) {
    return {
        id: Number(api.conversationId),
        taskId: api.taskId,
        callId: api.callId,
        key: resolved.canonicalKey,
        grantPayload: grantPayloadOf(resolved),
        agentToolNames: resolved.agentToolNames,
        bubbleTo: route.display === undefined ? null : Number(route.display),
        provenance: shown.provenance,
        externalEvent: shown.externalEvent,
        hasWrite: resolved.hasWrite,
        privilegedWarning: resolved.privilegedWarning ?? null,
        grantLabel: labels.grant,
        // Older cards had none of these: an owner chat's card keeps its digest.
        ...(route.work === undefined ? {} : { route: routeKey(route), work: labels.work }),
        ...(mcpPins === undefined ? {} : { mcpPins }),
    };
}

function grantPayloadOf(resolved: Resolved) {
    switch (resolved.kind) {
        case "mcp":
            return resolved.grants;
        case "tool":
            return resolved.toolName;
        case "skill":
            return resolved.skillName;
        default:
            return resolved.systemKey;
    }
}

function capabilityCard(asked: Asked, shown: RunInfo & { provenance: string }, labels: Labels) {
    const { requester, resolved, reason } = asked;
    const choices: AskChoice[] = [
        ...(labels.grant === undefined
            ? []
            : [
                  {
                      label: labels.grant,
                      description: labels.promote
                          ? `Used temporarily ${shown.prevCount} times already. Saves permanently to ${labels.shortName}.`
                          : `Saves permanently to ${labels.shortName}'s profile and activates now.`,
                  },
              ]),
        ...(labels.temp === undefined
            ? []
            : [
                  {
                      label: labels.temp,
                      description:
                          "Activates for this turn only and reverts automatically when the turn ends.",
                  },
              ]),
        ...(labels.work === undefined
            ? []
            : [
                  {
                      label: labels.work,
                      description:
                          "Activates for this task only, across its turns, and ends with it.",
                  },
              ]),
        { label: labels.reject, description: "Refuse this capability request." },
    ];
    const header = resolved.privilegedWarning
        ? "Privileged"
        : resolved.hasWrite
          ? "MCP Write"
          : "Capability";

    return {
        tool: CAPABILITY_REQUEST_TOOL,
        subject: `${shown.provenance} requests ${resolved.label}`,
        reason,
        ownerOnly: true as const,
        form: {
            title: `${visible(requester.bot.name)} requests ${resolved.label}`,
            text: cardLines(resolved, shown, reason).join("\n"),
            fields: [{ name: "decision", label: "Allow this capability?", header, choices }],
            submit: "Confirm",
        } satisfies AskForm,
    };
}

function cardLines(resolved: Resolved, shown: RunInfo & { provenance: string }, reason: string) {
    const lines = [`Bot: ${shown.provenance}`, `Request: ${resolved.summary}`, `Reason: ${reason}`];

    if (resolved.hasWrite) {
        const count = resolved.kind === "mcp" ? resolved.writeGrants.length : 0;
        const names = resolved.kind === "mcp" ? resolved.writeGrants : [];

        lines.push(
            `⚠ WRITE ACCESS — allows modifying external data (${count} write tool${count === 1 ? "" : "s"}: ${formatListPreview(names, 5)}).`,
        );
    }

    if (resolved.privilegedWarning !== undefined) {
        lines.push(`⚠ PRIVILEGED CAPABILITY — ${resolved.privilegedWarning}`);
    }

    if (shown.externalEvent) {
        lines.push("⚠ Triggered by an external event or relay.");
    }

    return lines;
}

export class CapabilityRequest {
    readonly #app: NadiApp;
    readonly extension;

    constructor(app: NadiApp) {
        this.#app = app;
        this.extension = defineExtension({
            name: CAPABILITY_REQUEST_EXTENSION,
            tools: [this.#tool()],
            sections: [
                section("capability_request", ({ agent, conversationId }) =>
                    hasExposedTool(agent, CAPABILITY_REQUEST_TOOL) &&
                    (app.isEvalConversation(conversationId)
                        ? app.trialEnvOptions(conversationId)?.bot !== undefined
                        : app.bots.toolOrigin(app.rootOf(conversationId))?.bot !== undefined)
                        ? GUIDANCE
                        : undefined,
                ),
            ],
        });
    }

    #tool() {
        return defineTool({
            name: CAPABILITY_REQUEST_TOOL,
            description:
                "Request a missing local tool, MCP subgroup/tool, skill, or system capability from the owner mid-turn. Pauses for a 1-tap inline owner card (Grant to bot / This turn only / For this task / Reject) and resumes with it active. A worker may ask for a tool or MCP access for its task only.",
            callers: ["model"],
            parameters: obj(
                {
                    kind: StringEnum(["tool", "mcp", "skill", "system", "skill-source"] as const, {
                        description:
                            "Category of capability needed. skill-source: trust host folder(s) of others' skills you downloaded, and optionally give them to bots",
                    }),
                    name: opt(
                        str({
                            description:
                                "Exact tool name, MCP subgroup/server:tool, skill name, system key (mail, intercomDirect, botSettings, sessionTools, desktop), or for skill-source one folder's host path (omit when passing paths)",
                        }),
                    ),
                    paths: opt(
                        arr(str(), {
                            maxItems: MAX_SKILL_SOURCE_PATHS,
                            description:
                                "For kind='skill-source': up to 8 folder paths to review and trust together in one approval card",
                        }),
                    ),
                    bots: opt(
                        arr(str(), {
                            description:
                                "For kind='skill-source': bots to give the folder's skills to (only Om may name other bots)",
                        }),
                    ),
                    mode: opt(
                        StringEnum(["read", "full"] as const, {
                            description:
                                "For kind='mcp': 'read' (default, read-only tools) or 'full' (includes write/side-effect tools)",
                        }),
                    ),
                    reason: str({
                        description: "Short plain explanation of why this task needs it",
                    }),
                },
                { open: true },
            ),
            replay: "safe",
            execute: async (args, api, toolContext) =>
                this.#execute(args as CapabilityArgs, api, toolContext),
        });
    }

    #activeBotOrigin(id: ConversationId) {
        const app = this.#app;

        if (app.parentOf(id) !== undefined || app.isDeleted(id)) {
            return undefined;
        }

        const origin = app.bots.toolOrigin(id);
        const bot = origin?.bot;

        if (origin === undefined || bot === undefined) {
            return undefined;
        }

        const anchorId = anchorOf(origin);

        if (
            app.sessionMeta(anchorId)?.archived === true ||
            !app.bots.list().some((each) => each.bot.id === bot.id)
        ) {
            return undefined;
        }

        return { origin, bot, anchorId };
    }

    /**
     * Who asks: an active bot's own chat, or a worker of one (a subagent, or a linked `team` session working for its
     * lead's bot), which may get its work's grant only.
     */
    requesterOf(id: ConversationId) {
        const app = this.#app;

        if (app.parentOf(id) === undefined) {
            const active = this.#activeBotOrigin(id);

            return active === undefined
                ? undefined
                : { ...active, worker: isLinkedWorker(app, id) };
        }

        const root = app.isDeleted(id) ? undefined : this.#activeBotOrigin(app.rootOf(id));

        return root === undefined ? undefined : { ...root, worker: true };
    }

    async #execute(args: CapabilityArgs, api: ToolExecutionApi, toolContext: Context) {
        // Check completed outcome memo FIRST so replay after crash preserves `control.addTools` and skips discovery I/O.
        const doneKey = `cap_req.done.${api.taskId}.${api.callId}`;
        const prior = await api.memo<Done>(doneKey, toolContext);

        if (prior !== undefined) {
            return reply(prior.text, prior.addTools);
        }

        const requester = this.requesterOf(api.conversationId);
        const ownerUser = ownerOf(this.#app);

        if (requester === undefined) {
            return reply(
                "request_capability is only available to active bot sessions and their workers (not retired bots).",
            );
        }

        if (ownerUser === undefined) {
            return reply("No owner is configured to approve capability requests.");
        }

        const cleanName = args.name === undefined ? "" : visible(args.name).trim();
        const cleanReason = visible(args.reason).trim().slice(0, 240);

        if (args.kind === "skill-source") {
            return requester.worker
                ? reply("Only a bot's own chat can trust skill folders.")
                : this.#executeSkillSource(
                      { bot: requester.bot, ownerUser, cleanName, cleanReason, args, doneKey },
                      api,
                      toolContext,
                  );
        }

        const refused = await this.#check(requester, args.kind, cleanName, cleanReason);
        const resolved =
            refused ??
            (await this.#resolveRequest(
                api.conversationId,
                requester.origin,
                requester.bot,
                args.kind,
                cleanName,
                args.mode,
                toolContext,
            ));

        if ("message" in resolved) {
            return reply(resolved.message);
        }

        return this.#escalate(
            { requester, ownerUser, resolved, reason: cleanReason, doneKey },
            api,
            toolContext,
        );
    }

    /** What is refused before any lookup: empty fields, and a worker asking for more than a tool or MCP. */
    async #check(requester: Requester, kind: CapabilityArgs["kind"], name: string, reason: string) {
        if (name === "") {
            return { message: "Specify the exact name of the capability you are requesting." };
        }

        if (reason === "") {
            return {
                message: "Provide a short reason explaining why this task needs the capability.",
            };
        }

        if (requester.worker && kind !== "tool" && kind !== "mcp") {
            return {
                message:
                    "A worker can ask for a local tool or MCP access for its task. Put other needs in your report.",
            };
        }

        return undefined;
    }

    async #escalate(asked: Asked, api: ToolExecutionApi, toolContext: Context) {
        const app = this.#app;
        const id = api.conversationId;
        const { resolved } = asked;
        const route = await resolveEscalation(app, id);
        const excluded = await app.toolPolicies.excludedFromGrants(id, resolved.agentToolNames);

        if (route === undefined) {
            return reply(
                isLinkedWorker(app, id)
                    ? "Only work your lead sent through team can get a grant here. Ask your lead (team ask), or put the need in your report."
                    : "This task is no longer running, so nothing can be granted to it.",
            );
        }

        // Forbidden, not missing: no card could give it.
        if (excluded.length > 0) {
            return reply(
                `Your profile excludes ${formatListPreview(excluded, 5)}: no grant can give it. Continue without it.`,
            );
        }

        const offer = await this.#offer(asked, route, api);
        const answer = await escalate(app, api, toolContext, {
            id: `${api.taskId}:${api.callId}:${offer.digest}`,
            memoKey: `cap_req.approval.${offer.digest}`,
            route,
            card: offer.card,
            expires: true,
            recheck: () => resolveEscalation(app, id),
        });

        return this.#decide(asked, offer, answer, api, toolContext);
    }

    /** The card: its choices, its text, and the digest binding every detail shown and the route it goes by. */
    async #offer(asked: Asked, route: EscalationRoute, api: ToolExecutionApi) {
        const app = this.#app;
        const id = api.conversationId;
        const { requester, resolved } = asked;
        const capKey = `${requester.bot.id}::${resolved.canonicalKey}`;
        // Single commit read: live turnKey, direct external-event check, and temp count.
        const runInfo = await app.harness.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, id);
            const [directExternal, countsDoc] = await Promise.all([
                hasExternalEventInput(tx, id),
                tx.doc(CapTempCountsDoc),
            ]);

            return {
                turnKey: live.run?.inputs[0] === undefined ? undefined : String(live.run.inputs[0]),
                externalEvent: directExternal || route.externalRelay === true,
                prevCount: countsDoc.counts[capKey] ?? 0,
            };
        }, background);
        const labels = offerLabels(requester, resolved, route, runInfo);
        const shown = { provenance: provenanceLabel(requester, route), ...runInfo };
        const mcpPins =
            labels.work !== undefined && resolved.kind === "mcp"
                ? await app.toolPolicies.mcpPins(resolved.grants, background)
                : undefined;
        const digest = createHash("sha256")
            .update(JSON.stringify(digestFields(api, resolved, route, shown, labels, mcpPins)))
            .digest("hex")
            .slice(0, 16);

        return {
            ...runInfo,
            capKey,
            labels,
            digest,
            work: route.work,
            beneficiary: route.beneficiary,
            ...(mcpPins === undefined ? {} : { mcpPins }),
            card: capabilityCard(asked, shown, labels),
        };
    }

    async #decide(
        asked: Asked,
        offer: Offer,
        answer: ApprovalAnswer,
        api: ToolExecutionApi,
        toolContext: Context,
    ) {
        const { resolved } = asked;
        const picked = answer.allow ? answer.values?.decision : undefined;
        const { grant, temp, work } = offer.labels;

        const done = async (text: string, addTools?: string[]) => {
            await api.memo(asked.doneKey, { text, ...(addTools ? { addTools } : {}) }, toolContext);

            return reply(text, addTools);
        };

        if (answer.by === ROUTE_CHANGED) {
            return done(
                `Cannot apply ${resolved.label}: this task's route changed or it stopped while waiting. Ask again if it is still needed.`,
            );
        }

        if (picked === undefined || ![grant, temp, work].includes(picked)) {
            return done(
                `Owner declined capability request for ${resolved.label}. Continue without it or explain the limitation.`,
            );
        }

        // Recheck bot/session liveness after the approval await before mutating policy or AgentDoc.
        const now = this.requesterOf(api.conversationId);

        if (now === undefined || now.bot.id !== asked.requester.bot.id) {
            return done(
                `Cannot apply ${resolved.label} because this bot or session is no longer active.`,
            );
        }

        const text = await this.#apply(
            picked,
            { ...asked, requester: now },
            offer,
            api.conversationId,
        );

        return done(text, text.startsWith("Could not") ? undefined : resolved.agentToolNames);
    }

    async #apply(picked: string, asked: Asked, offer: Offer, id: ConversationId) {
        const app = this.#app;
        const { requester, resolved } = asked;

        if (picked === offer.labels.grant) {
            await app.toolPolicies.grantPermanentCapability(
                asked.ownerUser,
                requester.anchorId,
                id,
                requester.bot,
                resolved,
                offer.turnKey,
            );
            await this.#updateTempCount(offer.capKey, "clear");

            return `Granted permanently to ${requester.bot.name}: ${resolved.summary}. It is active right now — continue your task.`;
        }

        if (picked === offer.labels.work) {
            return this.#applyWork(asked, offer, id);
        }

        // Ephemeral "This turn only" grant bound to `turnKey` (constant across tool rounds of this turn).
        if (offer.turnKey === undefined) {
            return "Could not bind a temporary grant because no active turn was found.";
        }

        await app.toolPolicies.applyTurnGrant(id, offer.turnKey, resolved);
        const nextCount = await this.#updateTempCount(offer.capKey, "inc");

        return `Granted for this turn only (${nextCount}×): ${resolved.summary}. It is active right now and will auto-revert when this turn ends — continue your task.`;
    }

    /** The task grant, if the MCP tools are still as the card showed them and the task is still what runs here. */
    async #applyWork(asked: Asked, offer: Offer, id: ConversationId) {
        const app = this.#app;
        const { resolved } = asked;
        const pins = offer.mcpPins;

        if (
            pins !== undefined &&
            !isDeepStrictEqual(await app.toolPolicies.mcpPins(Object.keys(pins), background), pins)
        ) {
            return `Could not grant ${resolved.label}: its MCP tools changed while the card waited. Ask again if it is still needed.`;
        }

        const admitted = await app.toolPolicies.applyWorkGrant(id, offer.work!, resolved, {
            beneficiary: offer.beneficiary,
            mcpPins: pins,
        });

        return admitted
            ? `Granted for this task: ${resolved.summary}. It is active right now and ends with this task — continue your task.`
            : `Could not grant ${resolved.label}: this task is no longer what runs here.`;
    }

    async #executeSkillSource(
        req: {
            bot: BotEntry["bot"];
            ownerUser: Owner;
            cleanName: string;
            cleanReason: string;
            args: { paths?: string[]; bots?: string[] };
            doneKey: string;
        },
        api: ToolExecutionApi,
        toolContext: Context,
    ) {
        const requested = collectSkillSourcePaths(req.cleanName, req.args.paths);

        if (requested.length === 0) {
            return reply("Specify the folder path (name) or paths[] to trust.");
        }

        if (requested.length > MAX_SKILL_SOURCE_PATHS) {
            return reply(`Request at most ${MAX_SKILL_SOURCE_PATHS} skill folders at once.`);
        }

        if (req.cleanReason === "") {
            return reply("Provide a short reason explaining why this task needs the capability.");
        }

        const outcome = await this.#skillSource(
            req.bot,
            req.ownerUser,
            requested,
            req.cleanReason,
            req.args.bots ?? [],
            api,
            toolContext,
        );

        if (!outcome.superseded) {
            await api.memo(req.doneKey, { text: outcome.text }, toolContext);
        }

        return reply(outcome.text);
    }

    async #resolveSkillTargets(
        bot: BotEntry["bot"],
        botNames: string[],
    ): Promise<{ targets: BotEntry[] } | { error: string }> {
        const app = this.#app;

        if (botNames.some((n) => n.toLowerCase() !== bot.name.toLowerCase()) && bot.main !== true) {
            return { error: "Only Om can ask to give skills to other bots." };
        }

        const targets: BotEntry[] = [];
        const seen = new Set<string>();

        for (const name of botNames) {
            const target = app.bots
                .list()
                .find((e) => e.bot.name.toLowerCase() === name.toLowerCase());

            if (!target) {
                return { error: `No bot is called ${name}.` };
            }

            if (seen.has(target.bot.id)) {
                continue;
            }

            seen.add(target.bot.id);

            if (target.bot.main === true) {
                return {
                    error: `${target.bot.name}'s own skill folders are set in Settings → Skill folders. Omit ${target.bot.name} from bots to trust the folder alone.`,
                };
            }

            if (!(await app.toolPolicies.canEditSkillFolders(target.conversationId, target.bot))) {
                return {
                    error: `${target.bot.name} has no editable agent file: the owner gives it skills in Edit bot → Skills.`,
                };
            }

            targets.push(target);
        }

        return { targets };
    }

    #planOneSkillSource(
        id: ConversationId,
        typed: string,
        binds: Awaited<ReturnType<NadiApp["computerSkillBinds"]>> | undefined,
        downloads: string | undefined,
        reserved: ReadonlySet<string>,
    ): { item: SourcePlan } | { error: string } {
        const app = this.#app;
        const places = app.skillFolderPlaces();
        let root: string | undefined;

        if (app.onHost(id)) {
            const candidate = hostPath(typed, app.home);

            if (candidate === undefined) {
                return {
                    error: `Cannot trust ${typed}: give an absolute path or one starting with ~/.`,
                };
            }

            if (!lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
                return { error: `Cannot trust ${typed}: ${candidate} is not a folder.` };
            }

            root = hostRealpath(candidate);
        } else {
            root = hostPathFromComputer(typed, binds ?? []) ?? undefined;

            if (root === undefined) {
                return {
                    error: `Cannot trust ${typed}: it is not in a folder the Computer shares with the host (Settings → Computer), or crosses a link. Download it into a shared folder first.`,
                };
            }
        }

        const refused = refusal(root, places);

        if (refused !== undefined) {
            return { error: `Cannot trust ${typed}: ${refused}` };
        }

        let target: string;
        let scan: SkillSourceScan;

        try {
            target = skillSourceTarget(root, downloads, reserved);
            const refusedTarget = refusal(target, places);

            if (refusedTarget !== undefined) {
                return { error: `Cannot copy ${root} to ${target}: ${refusedTarget}` };
            }

            scan = scanSkillSource(root, { skipSpecial: target !== root });
        } catch (error) {
            return { error: `Cannot trust ${root}: ${describe(error)}` };
        }

        const skills = [
            ...new Set(
                scan.skills
                    .map((e) => e.name)
                    .filter((n) => n !== "" && n !== "." && !/[/\\*\s]|\.\./.test(n)),
            ),
        ];

        return skills.length === 0
            ? { error: `${root} has no SKILL.md with a usable name.` }
            : {
                  item: {
                      root,
                      target,
                      manifest: scan.manifest,
                      skills,
                      lines: describeSkillSource(scan),
                  },
              };
    }

    async #planSkillSources(
        id: ConversationId,
        typedPaths: readonly string[],
    ): Promise<{ items: SourcePlan[] } | { error: string }> {
        const app = this.#app;
        const binds = app.onHost(id) ? undefined : await app.computerSkillBinds();
        const downloads = app.config.externalSkillsDir
            ? hostPath(app.config.externalSkillsDir, app.home)
            : undefined;
        const reserved = new Set<string>();
        const seenRoots = new Set<string>();
        const items: SourcePlan[] = [];

        for (const typed of typedPaths) {
            const one = this.#planOneSkillSource(id, typed, binds, downloads, reserved);

            if ("error" in one) {
                return one;
            }

            if (seenRoots.has(one.item.root)) {
                continue;
            }

            seenRoots.add(one.item.root);
            reserved.add(one.item.target);
            items.push(one.item);
        }

        return { items };
    }

    #verifySkillSources(items: readonly SourcePlan[]): string | undefined {
        const places = this.#app.skillFolderPlaces();
        const seenTargets = new Set<string>();

        for (const { root, target } of items) {
            const refused = refusal(root, places) ?? refusal(target, places);

            if (refused !== undefined) {
                return `Nothing was trusted: ${refused} Ask again if it is still needed.`;
            }

            if (
                seenTargets.has(target) ||
                !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
                hostRealpath(root) !== root ||
                (target !== root && canonicalHostPath(target) !== target)
            ) {
                return `Nothing was trusted: ${root} or ${target} changed path or gained a link after the owner saw it. Ask again if it is still needed.`;
            }

            seenTargets.add(target);
        }

        return undefined;
    }

    async #applySkillSources(ctx: SourceCtx, owner: Owner, assign: boolean): Promise<string> {
        const { items, targets, reason } = ctx;
        const app = this.#app;
        const live: BotEntry[] = [];

        for (const each of targets) {
            const now = app.bots.list().find((o) => o.bot.id === each.bot.id);

            if (now && (await app.toolPolicies.canEditSkillFolders(now.conversationId, now.bot))) {
                live.push(now);
            }
        }

        try {
            placeSkillSources(items);
        } catch (error) {
            return `Nothing was trusted: ${describe(error)} Ask again if it is still needed.`;
        }

        const approvedAt = Date.now();

        for (const { target, manifest, skills } of items) {
            app.config.trustSkillSource({ path: target, manifest, skills, reason, approvedAt });
        }

        const lines = items.map(
            ({ root, target, skills }) =>
                `Trusted ${target === root ? root : `${target} (copied from ${root})`}: ${skills.join(", ")}.`,
        );

        if (!assign) {
            return items.length === 1
                ? `${lines[0]} Give its skills to bots with bot_update addSkills.`
                : [...lines, "Give their skills to bots with bot_update addSkills."].join("\n");
        }

        for (const gone of targets.filter((e) => !live.some((n) => n.bot.id === e.bot.id))) {
            lines.push(
                `Did not give them to ${gone.bot.name}: it was retired or lost its editable agent file.`,
            );
        }

        for (const each of live) {
            try {
                await app.toolPolicies.addSkills(
                    owner,
                    each.conversationId,
                    each.bot,
                    items.flatMap((item) => item.skills),
                    items.map((item) => item.target),
                );

                const boundHint = items.map((i) => i.target).join(", ");

                lines.push(
                    each.bot.kind === "host"
                        ? `Gave them to ${each.bot.name}: new chats have them.`
                        : `Gave them to ${each.bot.name}, which works on the Computer: it sees them once ${boundHint} is bound read-only in Settings → Computer.`,
                );
            } catch (error) {
                lines.push(`Could not give them to ${each.bot.name}: ${describe(error)}`);
            }
        }

        return lines.join("\n");
    }

    async #awaitSkillSourceCard(ctx: SourceCtx, api: ToolExecutionApi, toolContext: Context) {
        const app = this.#app;
        const id = api.conversationId;
        const route = await resolveEscalation(app, id);

        if (route === undefined) {
            return {
                answer: { allow: false, by: ROUTE_CHANGED },
                labels: skillSourceCard(ctx, false).labels,
            };
        }

        const external =
            route.externalRelay === true ||
            (await app.harness.commit((tx) => hasExternalEventInput(tx, id), background));
        const digest = skillSourceDigest(ctx, id, api, route.display, external);
        const { labels, form, subject } = skillSourceCard(ctx, external);
        const answer = await escalate(app, api, toolContext, {
            id: `${api.taskId}:${api.callId}:${digest}`,
            memoKey: `cap_req.skill_source.${digest}`,
            route,
            card: {
                tool: CAPABILITY_REQUEST_TOOL,
                subject,
                reason: ctx.reason,
                ownerOnly: true,
                form,
            },
            expires: true,
            recheck: () => resolveEscalation(app, id),
        });

        return { answer, labels };
    }

    /** Trust one or more host folders of others' skills in a single manifest-bound owner card. */
    async #skillSource(
        bot: BotEntry["bot"],
        owner: Owner,
        typedPaths: readonly string[],
        reason: string,
        botNames: string[],
        api: ToolExecutionApi,
        toolContext: Context,
    ): Promise<{ text: string; superseded?: boolean }> {
        const id = api.conversationId;
        const resolvedTargets = await this.#resolveSkillTargets(bot, botNames);

        if ("error" in resolvedTargets) {
            return { text: resolvedTargets.error };
        }

        const { targets } = resolvedTargets;
        const planKey = `cap_req.skill_source.plan.${api.taskId}.${api.callId}`;
        let stored = await api.memo<StoredSourcePlan>(planKey, toolContext);

        if (stored === undefined) {
            const planned = await this.#planSkillSources(id, typedPaths);

            if ("error" in planned) {
                return { text: planned.error };
            }

            stored = await api.memo<StoredSourcePlan>(
                planKey,
                planned.items.length === 1 ? planned.items[0]! : { items: planned.items },
                toolContext,
            );
        }

        const items = "items" in stored ? stored.items : [stored];
        const ctx: SourceCtx = { bot, items, targets, reason };
        const label = items.length === 1 ? items[0]!.root : `${items.length} skill folders`;
        const { answer, labels } = await this.#awaitSkillSourceCard(ctx, api, toolContext);
        const unused = unusedSourceAnswer(answer, label);

        if (unused !== undefined) {
            return unused;
        }

        const picked = answer.allow ? answer.values?.decision : undefined;

        if (picked !== labels.trust && !(targets.length > 0 && picked === labels.assign)) {
            return { text: `The owner did not trust ${label}. Continue without it.` };
        }

        if (this.#activeBotOrigin(id)?.bot.id !== bot.id) {
            return { text: `Cannot trust ${label}: this bot or session is no longer active.` };
        }

        return {
            text:
                this.#verifySkillSources(items) ??
                (await this.#applySkillSources(ctx, owner, picked === labels.assign)),
        };
    }

    async #updateTempCount(capKey: string, op: "inc" | "clear"): Promise<number> {
        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(CapTempCountsDoc);

            if (op === "clear") {
                delete doc.counts[capKey];

                return 0;
            }

            const next = (doc.counts[capKey] ?? 0) + 1;

            doc.counts[capKey] = next;
            const keys = Object.keys(doc.counts);

            if (keys.length > MAX_TEMP_COUNT_KEYS) {
                for (const key of keys.slice(0, keys.length - MAX_TEMP_COUNT_KEYS)) {
                    if (key !== capKey) {
                        delete doc.counts[key];
                    }
                }
            }

            return next;
        }, background);
    }

    async #resolveRequest(
        id: ConversationId,
        origin: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>,
        bot: NonNullable<ReturnType<NadiApp["bots"]["toolOrigin"]>>["bot"] & object,
        kind: "tool" | "mcp" | "skill" | "system",
        name: string,
        mode: "read" | "full" | undefined,
        toolContext: Context,
    ): Promise<ResolvedCapabilityGrant | { message: string }> {
        const app = this.#app;

        if (kind === "tool") {
            const refused = jitToolRefusal(name, bot.main === true);

            if (refused !== undefined) {
                return { message: refused };
            }

            if (HOST_ONLY_TOOLS.has(name) && !app.onHost(id)) {
                return { message: `Tool "${name}" is only available on Host bots.` };
            }

            if (!app.toolPolicies.isHostPilotAllowed(id, name)) {
                return { message: `Tool "${name}" is not available on this bot's placement.` };
            }

            const inventory = app.toolPolicies.localToolInventory();
            const known = inventory.installedLocal.some((entry) => entry.name === name);

            if (!known) {
                return {
                    message: `Unknown or uninstalled local tool "${name}". Available tools: ${formatListPreview(
                        inventory.installedLocal.map((e) => e.name),
                        12,
                    )}.`,
                };
            }

            const allow = await app.toolPolicies.allows(id, toolContext);

            if (allow(name)) {
                return { message: `You already have tool "${name}". Use it directly.` };
            }

            return {
                kind: "tool",
                canonicalKey: `tool:${name}`,
                label: `tool ${name}`,
                summary: `Local tool: ${name}`,
                toolName: name,
                agentToolNames: [name],
                hasWrite: false,
            };
        }

        if (kind === "mcp") {
            const subgroups = await discoverMcpSubgroups(app);

            if (subgroups.length === 0) {
                return { message: "No MCP servers are enabled or discovered right now." };
            }

            const spec = name.includes(":") ? name : `${name}:${mode === "full" ? "full" : "read"}`;
            let resolvedMcp: { read: string[]; write: string[]; all: string[] };

            try {
                resolvedMcp = resolveMcpGrants([spec], subgroups, true, true);
            } catch (error) {
                return { message: error instanceof Error ? error.message : String(error) };
            }

            if (resolvedMcp.all.length === 0) {
                return {
                    message: `MCP request "${spec}" matched no tools (e.g. subgroup has no read-only tools; pass mode: "full" if write tools are needed).`,
                };
            }

            // Refuse hidden MCP tools so we never pop cards for uncallable tools.
            const hiddenSet = new Set<string>();

            for (const group of subgroups) {
                for (const tool of group.tools) {
                    if (tool.exposure === "hidden") {
                        hiddenSet.add(`${group.server}:${tool.name}`);
                    }
                }
            }

            const visibleAll = resolvedMcp.all.filter((grant) => !hiddenSet.has(grant));

            if (visibleAll.length === 0) {
                return {
                    message: `MCP "${name}" is hidden in Settings → MCP. Expose it there before requesting access.`,
                };
            }

            // Single selectionAll pass instead of O(G × T) per-grant scans.
            const [allow, currentSelection] = await Promise.all([
                app.toolPolicies.allows(id, toolContext),
                Promise.resolve(app.mcp.selectionAll([visibleAll])),
            ]);
            const missingAgentTools = currentSelection.granted.filter((t) => !allow(t));

            if (currentSelection.granted.length > 0 && missingAgentTools.length === 0) {
                return { message: `You already have MCP access for "${name}". Use it directly.` };
            }

            const missingGrants =
                currentSelection.granted.length === 0
                    ? visibleAll
                    : visibleAll.filter((grant) => {
                          const { granted } = app.mcp.selectionAll([[grant]]);

                          return granted.length === 0 || granted.some((t) => !allow(t));
                      });
            const missingSet = new Set(missingGrants);
            const missingRead = resolvedMcp.read.filter((g) => missingSet.has(g));
            const missingWrite = resolvedMcp.write.filter((g) => missingSet.has(g));
            const accessTag = missingWrite.length > 0 ? "read+write" : "read-only";

            return {
                kind: "mcp",
                canonicalKey: `mcp:${name.toLowerCase()}:${missingWrite.length > 0 ? "full" : "read"}`,
                label: `MCP ${name} (${accessTag})`,
                summary: `MCP ${name} (${missingGrants.length} tools, ${accessTag}): ${formatListPreview(missingGrants, 6)}`,
                grants: missingGrants,
                readGrants: missingRead,
                writeGrants: missingWrite,
                agentToolNames: missingAgentTools,
                hasWrite: missingWrite.length > 0,
            };
        }

        if (kind === "skill") {
            const botFolders = await app.toolPolicies.botSkillFolders(id, toolContext);
            const catalogue = await discoverSkills(
                app,
                bot.kind === "host" ? "host" : "computer",
                app.cwdOf(id),
                botFolders,
            );

            if (catalogue === undefined) {
                return { message: "The skill catalog is unavailable right now." };
            }

            const found = catalogue.find((skill) => skill.name === name);

            if (found === undefined) {
                return {
                    message: `Unknown skill "${name}". Installed skills (${catalogue.length}): ${formatListPreview(
                        catalogue.map((s) => s.name),
                        10,
                    )}.`,
                };
            }

            const selected = await app.toolPolicies.selectedSkills(id, toolContext);

            if (fitsSkillList([name], selected)) {
                return { message: `You already have skill "${name}". Use it directly.` };
            }

            return {
                kind: "skill",
                canonicalKey: `skill:${name}`,
                label: `skill ${name}`,
                summary: `Skill: ${name}${found.description ? ` — ${found.description.slice(0, 100)}` : ""}`,
                skillName: name,
                agentToolNames: [],
                hasWrite: false,
            };
        }

        // kind === "system"
        if (!SYSTEM_KEYS.includes(name as keyof BotSystemCapabilities)) {
            return {
                message: `Unknown system capability "${name}". Valid keys: ${SYSTEM_KEYS.join(", ")}.`,
            };
        }

        const systemKey = name as keyof BotSystemCapabilities;

        if (systemKey === "desktop" && bot.kind !== "computer") {
            return {
                message: "Desktop capability is only available to Computer bots, not Host bots.",
            };
        }

        if (systemKey === "botSettings" && origin.fresh !== undefined && bot.file === undefined) {
            return {
                message:
                    "Bot settings is not available in fresh chats of a bot without an agent file.",
            };
        }

        // For `mail`, `bot_delegate` alone: its recipients stay the bot's own list, checked when called.
        const tools = jitSystemTools(systemKey, bot.main === true);
        const allow = await app.toolPolicies.allows(id, toolContext);

        if (tools.length > 0 && tools.every((t) => allow(t))) {
            return {
                message: `You already have system capability "${systemKey}". Use it directly.`,
            };
        }

        return {
            kind: "system",
            canonicalKey: `system:${systemKey}`,
            label: `capability ${systemKey}`,
            summary: `System capability: ${systemKey} (${formatListPreview(tools, 6)})`,
            systemKey,
            agentToolNames: tools,
            hasWrite: false,
            privilegedWarning: PRIVILEGED_SYSTEM_WARNINGS[systemKey],
        };
    }
}
