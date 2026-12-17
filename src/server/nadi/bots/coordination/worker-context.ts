/**
 * One worker context for `team`, `subagent` and `bot_delegate`, kept as four separate facts:
 *
 * - `profile`: the bot whose instructions, tools and skills the worker runs with;
 * - `profileWorkspace`: that bot's own folder, the source of its workspace `AGENTS.md` (read here, server-side, at
 *   prompt time: never copied into the worker's stored instructions);
 * - `executionEnv`: Host or Computer, decided first and persisted (`SessionMeta.placement`) when a path could be
 *   either side's;
 * - `taskFolder`: where it works, checked inside that environment without making anything.
 *
 * Memory (`SessionMeta.worker.memory`): `read` by default, `none`, and `write` only for the caller's own profile.
 * Rows without `worker` keep their earlier behaviour.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    type ConversationId,
    LiveDoc,
    type SubmissionId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import { describe, HttpError } from "../../../runtime/errors.ts";
import { type BotPolicies, BotPoliciesDoc, type SessionMeta } from "../../../storage/docs.ts";
import type { Memory } from "../../../storage/memory.ts";
import type { BotProfile } from "../bots.ts";
import {
    COMPUTER_HOME,
    COMPUTER_WORKSPACES,
    inRetiredComputerWorkspaces,
    normalFolder,
} from "../../computer/computer.ts";
import { hostDelegationFolder, readBotWorkspaceFile } from "../bot-workspaces.ts";
import { withinResourceDeadline } from "../../../work/files/env-files.ts";

export type ExecutionSide = "host" | "computer";
type NamedChild = NonNullable<BotPolicies["namedChildren"]>[string];
export type WorkerMemory = NonNullable<NamedChild["memory"]>;
/** Where worker bindings are kept: named children, and the caller's own profile's (`self`) workers. */
export type WorkerBindings = Pick<BotPolicies, "namedChildren" | "selfWorkers">;
type WorkerRecord = Pick<
    NamedChild,
    "bot" | "callerLocal" | "self" | "spawnInputs" | "agentsMd"
> & { memory: WorkerMemory };
/** A worker's persisted binding: the conversation it was bound in, and its record. */
export type WorkerBinding = { id: ConversationId; child: WorkerRecord };
export type TaskPlacement = { env: ExecutionSide; folder: string };

/** Parent links a placement or a worker binding may be inherited through. */
type Links = { parentOf(id: ConversationId): ConversationId | undefined };
type Rows = Readonly<Record<string, SessionMeta>>;

const MAX_HOPS = 32;

function atOrInside(root: string, path: string): boolean {
    return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** The one write rule for both memory surfaces: only the caller's own profile, and only when asked for. */
export function workerMayWrite(child: Pick<NamedChild, "memory" | "self">): boolean {
    return child.self === true && child.memory === "write";
}

/** The memory a new worker gets. `write` is only for the caller's own profile; a borrowed one never writes. */
export function workerMemory(requested: WorkerMemory | undefined, self: boolean): WorkerMemory {
    if (requested === "write" && !self) {
        throw new HttpError(
            400,
            'memory: "write" is only for your own profile (agent: "self"); a borrowed profile can read or have none.',
        );
    }

    return requested ?? "read";
}

/** The placement a conversation's folder inherits (its own, a parent's, its fork or link origin's), if `cwd` is in it. */
export function effectivePlacement(
    rows: Rows,
    links: Links,
    id: ConversationId,
    cwd: string,
): TaskPlacement | undefined {
    const folder = normalFolder(cwd);
    let current: ConversationId | undefined = id;

    for (let hop = 0; current !== undefined && hop < MAX_HOPS; hop++) {
        const meta: SessionMeta | undefined = rows[String(current)];
        const placed = meta?.placement;

        if (placed !== undefined) {
            return atOrInside(placed.folder, folder) ? { ...placed } : undefined;
        }

        const next: number | undefined =
            links.parentOf(current) ?? meta?.forkedFrom?.id ?? meta?.linkedFrom?.id;

        current = next as ConversationId | undefined;
    }

    return undefined;
}

/** The side a conversation's folder was placed on, inherited by subagents and forks working in it. */
export function sessionPlacement(
    rows: Rows,
    links: Links,
    id: ConversationId,
    cwd: string,
): ExecutionSide | undefined {
    return effectivePlacement(rows, links, id, cwd)?.env;
}

/** A new linked or forked session keeps the placement it inherits, so it holds after the origin is deleted. */
export function inheritedPlacement(
    rows: Rows,
    links: Links,
    origin: ConversationId,
    cwd: string,
): Pick<SessionMeta, "placement"> {
    const placement = effectivePlacement(rows, links, origin, cwd);

    return placement === undefined ? {} : { placement };
}

/**
 * The worker binding a conversation runs under: its own, or the nearest worker it descends from. A child bound
 * before worker memory existed (no `memory`) is not a worker here, and keeps its earlier behaviour.
 */
export function workerIn(
    bindings: WorkerBindings,
    links: Links,
    id: ConversationId,
): WorkerBinding | undefined {
    let current: ConversationId | undefined = id;

    for (let hop = 0; current !== undefined && hop < MAX_HOPS; hop++) {
        const key = String(current);
        const child = bindings.namedChildren?.[key] ?? bindings.selfWorkers?.[key];

        if (child !== undefined) {
            return child.memory === undefined
                ? undefined
                : { id: current, child: { ...child, memory: child.memory } };
        }

        current = links.parentOf(current);
    }

    return undefined;
}

/** The worker binding a conversation runs under, from the app's mirror of the bindings. */
export function workerOf(app: NadiApp, id: ConversationId): WorkerBinding | undefined {
    return workerIn(app.workerBindings(), app, id);
}

/**
 * What a new named child records about itself as a worker: memory, whose profile, its AGENTS.md choice, and the run
 * that spawned it (so a webhook's worker never reads private memory, even after that run ends).
 */
export function namedWorker(
    app: NadiApp,
    source: ConversationId,
    bot: BotProfile,
    includeAgentsMd: boolean | undefined,
    spawnInputs: readonly SubmissionId[],
    requested?: WorkerMemory,
): Pick<NamedChild, "memory" | "self" | "agentsMd" | "spawnInputs"> {
    const self = app.bots.toolOrigin(source)?.bot?.id === bot.id;

    return {
        memory: workerMemory(requested, self),
        ...(self ? { self: true as const } : {}),
        spawnInputs: [...spawnInputs],
        ...(includeAgentsMd === false ? { agentsMd: false as const } : {}),
    };
}

/**
 * Bind a worker spawned as its caller's own profile (`agent: "self"`), from a bot's chat that is not itself a worker:
 * a worker's self child stays under that worker's binding. `memory` asked for anywhere else is refused, not ignored.
 */
export async function bindSelfWorker(
    app: NadiApp,
    tx: Tx,
    source: ConversationId,
    child: ConversationId,
    requested?: WorkerMemory,
): Promise<void> {
    const bot = app.bots.toolOrigin(source)?.bot;

    if (bot === undefined || workerOf(app, source) !== undefined) {
        if (requested !== undefined) {
            throw new HttpError(
                400,
                "memory is set only by a bot's own chat; this one works under its caller's.",
            );
        }

        return;
    }

    const inputs = (await tx.doc(LiveDoc, source)).run?.inputs ?? [];
    const { memory, spawnInputs } = namedWorker(app, source, bot, undefined, inputs, requested);
    const policies = await tx.doc(BotPoliciesDoc);

    policies.selfWorkers ??= {};
    policies.selfWorkers[String(child)] = { bot: bot.id, memory: memory!, self: true, spawnInputs };
}

/** A profile's own side: a Host bot works on Host unless its original chat is on the Computer. */
export function profileSide(app: NadiApp, bot: BotProfile, anchorCwd: string): ExecutionSide {
    return bot.kind === "host" && !app.claims(anchorCwd) ? "host" : "computer";
}

/** The folders a Computer task folder may be in: its volume, the managed workspace, and active binds. */
async function computerRoots(app: NadiApp): Promise<string[]> {
    const binds = await app.computer.activeBindMounts().catch(() => []);

    return [COMPUTER_HOME, COMPUTER_WORKSPACES, ...binds.map(({ target }) => normalFolder(target))];
}

async function computerTaskFolder(app: NadiApp, input: string, ctx: Context): Promise<string> {
    if (!input.startsWith("/") || input.includes("\0") || input.length > 4096) {
        throw new Error("Give an absolute path.");
    }

    const folder = normalFolder(input);

    if (inRetiredComputerWorkspaces(folder)) {
        throw new Error("That workspace root was retired.");
    }

    const roots = await computerRoots(app);
    const inRoots = (path: string) => roots.some((root) => atOrInside(root, path));

    if (!inRoots(folder)) {
        throw new Error(
            `It is not inside ${COMPUTER_HOME}, ${COMPUTER_WORKSPACES} or an active bind.`,
        );
    }

    // Never made: a missing bind or folder is refused here, and again on every later use. Bounded like any Computer
    // resource lookup, waking it included; its cancellation reaches the remote call.
    const canonical = normalFolder(
        await withinResourceDeadline(
            (bounded) => app.computer.existingDirectory(folder, bounded),
            ctx,
        ),
    );

    if (!inRoots(canonical)) {
        throw new Error("It leads outside the Computer's folders and active binds.");
    }

    return canonical;
}

/**
 * Where a fresh delegated chat works when given `folder`: the profile's side first, then the folder checked inside
 * that side. Host folders must exist and be readable; Computer folders must already exist in the volume, the managed
 * workspace or an active bind. Nothing is made and nothing falls back to the other side.
 */
export async function resolveTaskFolder(
    app: NadiApp,
    bot: BotProfile,
    anchorCwd: string,
    input: string,
    ctx: Context = BACKGROUND_CONTEXT,
): Promise<TaskPlacement> {
    const env = profileSide(app, bot, anchorCwd);

    if (env === "host") {
        return { env, folder: hostDelegationFolder(app, bot, input) };
    }

    try {
        return { env, folder: await computerTaskFolder(app, input, ctx) };
    } catch (error) {
        throw new HttpError(
            400,
            `Cannot start in folder ${JSON.stringify(input)} on the Computer: ${describe(error)} Give the absolute path of an existing folder ${bot.name} can reach on the Computer, or leave folder out to use its own workspace.`,
        );
    }
}

/** The live original chat of a bot, by id: none once retired, released or gone. */
function liveProfile(app: NadiApp, botId: string) {
    for (const meta of Object.values(app.sessionCatalogue())) {
        const bot = meta.bot;

        if (bot?.id === botId && meta.archived !== true) {
            return bot.fileGone === true || bot.fileClaimReleased === true
                ? undefined
                : { bot, anchorCwd: meta.cwd };
        }
    }

    return undefined;
}

/** A Computer hand-off's own profile: a Host one reads its home through `promptHome`'s Host walk. */
function handOffProfile(app: NadiApp, id: ConversationId) {
    const meta = app.sessionMeta(id);
    const fresh = meta?.profileSession;

    if (fresh?.workFolder === undefined || app.onHost(id)) {
        return undefined;
    }

    const anchor = app.sessionMeta(fresh.anchor as unknown as ConversationId);

    // A folder inside the profile's own workspace reads the file in its project walk already.
    return anchor?.bot === undefined || atOrInside(anchor.cwd, meta!.cwd)
        ? undefined
        : liveProfile(app, anchor.bot.id);
}

/** The profile whose workspace rules a conversation works under away from that workspace, if any. */
function borrowedProfile(app: NadiApp, id: ConversationId) {
    const worker = workerOf(app, id);

    if (worker === undefined) {
        return handOffProfile(app, id);
    }

    // Only the worker itself, in its caller's folder: one in its profile's home reads the file in its project walk.
    const { child } = worker;
    const away = worker.id === id && child.callerLocal === true && child.agentsMd !== false;

    return away ? liveProfile(app, child.bot) : undefined;
}

/**
 * The profile workspace's `AGENTS.md` for a worker that works elsewhere, in any of the four Host/Computer pairings.
 * Read at prompt time through the confined reader, only while the binding is live (never stored in the worker's
 * instructions); `undefined` when the worker works in that workspace or it is not readable here.
 */
export function workerWorkspaceFile(
    app: NadiApp,
    id: ConversationId,
): { label: string; content: string; bot: string } | undefined {
    const profile = borrowedProfile(app, id);

    if (profile === undefined) {
        return undefined;
    }

    const file = readBotWorkspaceFile(app, profile.bot, profile.anchorCwd);

    return file === undefined ? undefined : { ...file, bot: profile.bot.name };
}

/**
 * What the prompt extension may ask for a worker. Optional on the host: a module reloaded into a server started
 * before this contract finds it missing and renders nothing extra.
 */
export type WorkerPromptHost = {
    workerWorkspaceSection?: (id: ConversationId) => string | undefined;
};

/** Prompt text for `workerWorkspaceFile`, fenced so the file cannot close its own block. */
export function workerWorkspaceSection(app: NadiApp, id: ConversationId): string | undefined {
    const file = workerWorkspaceFile(app, id);

    if (file === undefined) {
        return undefined;
    }

    const content = file.content.replace(/<\/bot_agents_md>/gi, "</bot_agents_md\\>");

    return `Workspace instructions from ${file.bot}'s home (${file.label}): follow these role rules while working in your current folder, not the bot's home folder.\n<bot_agents_md>\n${content}\n</bot_agents_md>`;
}

type MemoryApi = Pick<Memory, "project" | "applying" | "inForce" | "add" | "change">;

/**
 * What a worker may do with native lessons now, from the same decision as its Samskara (`samskara-context.ts`):
 * `read` (list, and the project to save in), `inject` (lessons in its prompt) and `write` (add, change, remove).
 */
export type WorkerMemoryAccess = { read: boolean; inject: boolean; write: boolean };

/**
 * Native lessons under a worker's memory contract: `none`, an incognito root, Group work or outside input see and save
 * nothing; an auto-inject-off profile gets none in its prompt; only `self` with `write`, on its owner's own turn,
 * changes them. Conversations without a worker binding (`null`) are unchanged.
 */
export function workerMemoryGate(
    memory: MemoryApi,
    accessOf: (id: ConversationId) => Promise<WorkerMemoryAccess | null>,
): MemoryApi {
    const check = async (id: ConversationId, writing: boolean) => {
        const access = await accessOf(id);

        if (access !== null && !access.read) {
            throw new HttpError(403, "Memory is off for this worker.");
        }

        if (access !== null && writing && !access.write) {
            throw new HttpError(403, "This worker can read memory but not change it.");
        }
    };

    return {
        project: async (id, cwd) => {
            await check(id, false);

            return memory.project(id, cwd);
        },
        applying: (project) => memory.applying(project),
        inForce: async (id, cwd) => {
            const access = await accessOf(id);

            return access === null || access.inject
                ? memory.inForce(id, cwd)
                : { project: undefined, lessons: [] };
        },
        add: async (id, ...rest) => {
            await check(id, true);

            return memory.add(id, ...rest);
        },
        change: async (id, ...rest) => {
            await check(id, true);

            return memory.change(id, ...rest);
        },
    };
}
