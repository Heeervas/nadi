/** The same observation ceiling at discovery, ToolTask admission and execution (including recovery). */
import { createHash } from "node:crypto";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import {
    LiveDoc,
    type Tx,
    NestedCallDoc,
    ToolTask,
    type ToolTaskInput,
    type ConversationId,
    type TaskId,
} from "@earendil-works/pi-durable";
import { err, FileError, ExecutionError, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { COMPUTER_ENV_ID, onComputer } from "../nadi/computer/computer.ts";
import type { NadiApp } from "../app.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import {
    CodemodeBudgetDoc,
    ProgramGrantDoc,
    HooksDoc,
    ScheduleDoc,
    ProgramEffectDoc,
    type Schedule,
    type ProgramGrant,
    type ScheduledProgram,
    type SessionMeta,
    type ProgramRead,
    type ProgramAction,
} from "../storage/docs.ts";

export const PROGRAM_EXTENSION = "nadi-program-observation";
const restricted = new WeakMap<ExecutionEnv, (ctx: Context) => Promise<void>>();

export const programReader = (env?: ExecutionEnv) => !!env && restricted.has(env);
export const hashProgram = (value: string) => createHash("sha256").update(value).digest("hex");
const refusal = () => new Error("Program read is not authorized.");

export async function automatedWake(app: NadiApp, id: ConversationId, ctx: Context) {
    const input = app.sessionMeta(id)?.programInput;

    return (
        input !== undefined &&
        (await app.harness.snapshot(LiveDoc, id, ctx))?.run?.inputs.includes(input) === true
    );
}

function placed(app: NadiApp, id: ConversationId, anchor: ConversationId, grant: ProgramGrant) {
    const source = app.sessionMeta(anchor);
    const local = grant.placement === "host";

    return (
        source?.bot?.kind === grant.placement &&
        !source.bot.main &&
        !source.archived &&
        source.bot.id === grant.bot &&
        source.cwd === grant.anchorCwd &&
        app.cwdOf(id) === grant.cwd &&
        app.onHost(anchor) === local &&
        app.onHost(id) === local &&
        onComputer(grant.cwd) !== local
    );
}

function authorized(
    app: NadiApp,
    id: ConversationId,
    binding: NonNullable<SessionMeta["programWake"]>,
    grant?: ProgramGrant,
) {
    const owner = ownerOf(app);
    const anchor = binding.anchor as ConversationId;

    if (
        !owner ||
        !grant ||
        hashProgram(JSON.stringify(grant)) !== binding.grantHash ||
        !placed(app, id, anchor, grant) ||
        !app.isOwnerPrivateSession(owner, anchor) ||
        !app.isOwnerPrivateSession(owner, id, { reservedRoutineRun: true })
    ) {
        throw refusal();
    }

    return grant;
}

function sameProgramBot(id: ConversationId, meta: SessionMeta, anchor: number) {
    return (
        Number(id) === anchor ||
        Number(meta.profileSession?.anchor) === anchor ||
        meta.forkedFrom?.ownerBot?.anchor === anchor
    );
}

/** Verify a target chat belongs to the same private bot and matches the program's placement grant. */
export async function validateProgramChat(
    app: NadiApp,
    tx: Tx,
    spec: ScheduledProgram,
    chat: ConversationId,
): Promise<boolean> {
    const owner = ownerOf(app);
    const meta = app.sessionMeta(chat);

    if (
        owner === undefined ||
        meta === undefined ||
        meta.archived === true ||
        meta.chatArchived === true ||
        meta.groupRoom !== undefined ||
        !app.isOwnerPrivateSession(owner, chat) ||
        !sameProgramBot(chat, meta, spec.anchor)
    ) {
        return false;
    }

    const { grant } = await tx.doc(ProgramGrantDoc, spec.anchor as ConversationId, spec.id, null);

    try {
        authorized(app, chat, spec, grant);

        return true;
    } catch {
        return false;
    }
}

export async function bindProgramWake(
    tx: Tx,
    app: NadiApp,
    chat: ConversationId,
    spec: ScheduledProgram,
    meta: SessionMeta,
) {
    const { id, grantHash, anchor } = spec;
    const { grant } = await tx.doc(ProgramGrantDoc, anchor as ConversationId, id, null);

    authorized(app, chat, spec, grant);
    meta.programWake = {
        id,
        grantHash,
        anchor,
        ...(spec.trigger ? { external: true as const } : {}),
    };
}

async function requireTrigger(app: NadiApp, id: string, ctx: Context) {
    const hook = (await app.harness.snapshot(HooksDoc, ctx))?.items[id];

    if (
        !hook?.program ||
        !app.hooks.running ||
        !app.schedules.running ||
        app.bots.pausedRoute({ hook: id }) ||
        app.sessionMeta(hook.target as ConversationId)?.routine !== hook.program.schedule
    ) {
        throw refusal();
    }
}

function programBindingOf(id: ConversationId, meta: SessionMeta) {
    const run = meta.routineRun;
    const isWake = run === undefined || run.admitted === true;
    const binding = isWake
        ? meta.programWake
        : { id: run.schedule, anchor: run.home, grantHash: meta.program?.grantHash };
    const matched =
        binding?.grantHash !== undefined &&
        (isWake
            ? sameProgramBot(id, meta, binding.anchor)
            : binding.anchor === meta.profileSession?.anchor);

    if (!matched) {
        throw refusal();
    }

    return { isWake, binding: { ...binding, grantHash: binding.grantHash! } };
}

export async function activeProgram(app: NadiApp, id: ConversationId, ctx: Context) {
    const meta = app.sessionMeta(id);

    if (!meta || meta.archived) {
        throw refusal();
    }

    const { isWake, binding } = programBindingOf(id, meta);
    const grant = (
        await app.harness.snapshot(
            ProgramGrantDoc,
            binding.anchor as ConversationId,
            binding.id,
            ctx,
        )
    )?.grant;

    if (grant?.trigger) {
        await requireTrigger(app, binding.id, ctx);
    }

    if (isWake && !(await automatedWake(app, id, ctx))) {
        throw refusal();
    }

    return authorized(app, id, binding, grant);
}

export const validPath = (path: string) =>
    path.split("/").every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part));

function nativeFile(grant: ProgramGrant, path: string) {
    if (!validPath(path)) {
        throw refusal();
    }

    return grant.placement === "computer" ? posix.join(grant.cwd, path) : join(grant.cwd, path);
}

async function available(app: NadiApp, read: ProgramRead, ctx: Context) {
    if ("path" in read) {
        return read.tool === "read" && validPath(read.path);
    }

    const { args: _, ...pin } = read;

    return isDeepStrictEqual(await app.mcp.programRead(pin.tool, ctx), pin);
}

export function effectKey(item: Schedule, id: string) {
    const result = item.programPlan!.decision;

    if (result.kind === "error") {
        throw refusal();
    }

    return hashProgram(JSON.stringify([item.program!.id, id, result.operation]));
}

export const beginMcpAction = (env: ExecutionEnv | undefined, ctx: Context) =>
    env && restricted.get(env)?.(ctx);

const actionBinding = (app: NadiApp, id: ConversationId) => app.sessionMeta(id)?.program?.action;

async function actionFor(app: NadiApp, id: ConversationId, ctx: Context) {
    const binding = actionBinding(app, id);

    if (!binding) {
        throw refusal();
    }

    const grant = await activeProgram(app, id, ctx);
    const action = grant.actions?.find((a) => a.id === binding.id);

    if (
        !action ||
        !isDeepStrictEqual(
            action.pin,
            action.tool === "write" ? undefined : await app.mcp.programRead(action.tool, ctx, true),
        )
    ) {
        throw refusal();
    }

    return { action, binding, grant };
}

async function begin(app: NadiApp, id: ConversationId, ctx: Context) {
    const meta = app.sessionMeta(id)?.program;

    if (!meta?.action) {
        return;
    }

    const { action, binding } = await actionFor(app, id, ctx);
    const home = binding.home as ConversationId;
    const owner = ownerOf(app);

    if (
        !owner ||
        !app.isOwnerPrivateSession(owner, home) ||
        !(await app.toolPolicies.persistentTools(id, ctx))(action.tool)
    ) {
        throw refusal();
    }

    await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, home)).items[binding.schedule];

        if (
            item?.programPlan?.root !== meta.root ||
            item.program?.grantHash !== meta.grantHash ||
            item.paused
        ) {
            throw refusal();
        }

        const spec = item.program;
        const live = await tx.doc(ProgramGrantDoc, spec.anchor as ConversationId, spec.id, null);

        authorized(app, id, spec, live.grant);
        const row = item.programAttempt!.actions!.find((a) => a.id === binding.id)!;
        const receipt = await tx.doc(ProgramEffectDoc, home, effectKey(item, binding.id), null);

        if (receipt.status || row.status !== "pending") {
            throw refusal();
        }

        receipt.status = row.status = "uncertain";
    }, ctx);
}

/** The woken bot's quiet settlement: it changes no file or service, so a read-only wake may call it (`schedules.ts`). */
export const ROUTINE_QUIET_TOOL = "routine_quiet";

/**
 * Where `routine_quiet` may settle a run (admission, tool policy, settlement): routine `routine`'s own chat at `home`, or
 * a chat started for one of its runs. Never a chat a routine only posts into, which the owner reads too.
 */
export function quietChat(
    app: NadiApp,
    chat: ConversationId,
    home?: ConversationId,
    routine?: string,
) {
    const meta = app.sessionMeta(chat);
    const owner = meta?.routineRun?.home ?? Number(chat);

    return (
        meta?.routine !== undefined &&
        meta.routine === (routine ?? meta.routine) &&
        owner === Number(home ?? owner) &&
        app.sessionMeta(owner as unknown as ConversationId)?.routine === meta.routine
    );
}

export async function programTools(
    app: NadiApp,
    id: ConversationId,
    ctx: Context,
    granted: (name: string) => boolean,
) {
    const grant = await activeProgram(app, id, ctx);

    if (actionBinding(app, id)) {
        const { action } = await actionFor(app, id, ctx);

        return (name: string) => name === action.tool && granted(name);
    }

    const names = new Set(["codemode"]);

    for (const read of grant.reads) {
        if (await available(app, read, ctx)) {
            names.add(read.tool);
        }
    }

    return (name: string) =>
        name === ROUTINE_QUIET_TOOL ? quietChat(app, id) : names.has(name) && granted(name);
}

/** The durable root, never the script's arguments, identifies its one admitted VM. */
async function runningProgram(app: NadiApp, id: ConversationId, ctx: Context) {
    const h = app.harness;
    const root = app.sessionMeta(id)?.program?.root;

    if (!root) {
        throw refusal();
    }

    const caller = await h.getTask(root, ctx);

    if (
        caller?.kind !== PROGRAM_EXTENSION ||
        caller.conversationId !== id ||
        caller.state.status !== "running" ||
        caller.abortRequested
    ) {
        throw refusal();
    }

    const vm = (await h.snapshot(NestedCallDoc, root, "program", ctx))?.taskId;

    if (!vm) {
        throw refusal();
    }

    return { root, vm };
}

async function verifyChain(
    app: NadiApp,
    id: ConversationId,
    taskId: TaskId,
    name: string,
    ctx: Context,
) {
    const h = app.harness;
    const { root, vm } = await runningProgram(app, id, ctx);
    const self = await h.getTask(taskId, ctx);
    const input = self?.input as ToolTaskInput;

    if (
        self?.kind !== ToolTask.definition.name ||
        self.abortRequested ||
        input.kind !== "nested" ||
        self.owner !== input.parent
    ) {
        throw refusal();
    }

    if (name === "codemode") {
        if (taskId !== vm || self.owner !== root) {
            throw refusal();
        }

        return vm;
    }

    if (
        self.owner !== vm ||
        (await h.snapshot(NestedCallDoc, vm, input.key, ctx))?.taskId !== taskId
    ) {
        throw refusal();
    }

    return vm;
}

async function wakeCaller(app: NadiApp, id: ConversationId, taskId: TaskId, ctx: Context) {
    const facts = await app.turnFacts(id, taskId);

    const external = app.sessionMeta(id)?.programWake?.external;
    const valid = external
        ? facts?.origin === "external-or-guest" && facts.unshared && facts.requestIds.length === 1
        : facts?.origin === "routine" && facts.automation;

    if (!facts || !valid) {
        throw refusal();
    }

    if (facts.call === "model") {
        return;
    }

    const parent = (await app.harness.getTask(taskId, ctx))?.owner;

    if (facts.call !== "nested" || !parent) {
        throw refusal();
    }

    return parent;
}

export function matchesRead(read: ProgramRead | ProgramAction, name: string, args: unknown) {
    return (
        read.tool === name &&
        isDeepStrictEqual(args, "path" in read ? { path: read.path } : read.args)
    );
}

export async function checkRead(
    app: NadiApp,
    id: ConversationId,
    name: string,
    args: unknown,
    ctx: Context,
) {
    const grant = await activeProgram(app, id, ctx);

    if (name !== "codemode" && name !== ROUTINE_QUIET_TOOL) {
        const matched = grant.reads.find((read) => matchesRead(read, name, args));

        if (!matched || !(await available(app, matched, ctx))) {
            throw refusal();
        }
    }
}

export async function programAccess(
    app: NadiApp,
    api: { conversationId: ConversationId; taskId: TaskId },
    name: string,
    args: unknown,
    ctx: Context,
) {
    const id = api.conversationId;
    const program = app.sessionMeta(id)?.program;

    if (program?.action) {
        const { action, binding } = await actionFor(app, id, ctx);

        if (binding.task !== api.taskId || !matchesRead(action, name, args)) {
            throw refusal();
        }

        return;
    }

    const vm = program
        ? await verifyChain(app, id, api.taskId, name, ctx)
        : await wakeCaller(app, id, api.taskId, ctx);

    await checkRead(app, id, name, args, ctx);

    if (!(await app.toolPolicies.allows(id, ctx))(name)) {
        throw refusal();
    }

    // Intent replay skips beforeTool. Recheck the parent's actual reservation after all policy reads.
    if (name !== "codemode" && vm !== undefined) {
        const budget = await app.harness.snapshot(CodemodeBudgetDoc, vm, ctx);

        if (
            !budget?.enabled ||
            !budget.calls[String(api.taskId)] ||
            budget.deadline === undefined ||
            app.now() >= budget.deadline
        ) {
            throw refusal();
        }
    }
}

/** No shared working-directory override. Rebuilt from the reserved conversation on every invocation. */
export function programEnv(app: NadiApp, id: ConversationId, base: ExecutionEnv): ExecutionEnv {
    if (base.cwd !== app.cwdOf(id) || (base.id === COMPUTER_ENV_ID) !== onComputer(base.cwd)) {
        throw refusal();
    }

    const denied = () => err(new FileError("permission_denied", "Observation is read-only"));

    async function regular(file: string, ctx: Context) {
        const path = await base.canonicalPath(file, ctx);

        if (!path.ok || path.value !== file) {
            return false;
        }

        const info = await base.fileInfo(file, ctx);

        return info.ok && info.value.kind === "file";
    }

    async function readable(file: string, ctx: Context) {
        const grant = await activeProgram(app, id, ctx);

        if (!grant.reads.some((read) => "path" in read && nativeFile(grant, read.path) === file)) {
            return false;
        }

        return (await regular(file, ctx)) && (await app.toolPolicies.allows(id, ctx))("read");
    }

    async function write(file: string, content: string | Uint8Array, ctx: Context) {
        const { grant, action } = await actionFor(app, id, ctx);

        if (
            action.tool !== "write" ||
            file !== nativeFile(grant, String(action.args.path)) ||
            content !== action.args.content
        ) {
            throw refusal();
        }

        if (!(await regular(file, ctx))) {
            throw refusal();
        }

        await begin(app, id, ctx);

        return base.writeFile(file, content, ctx);
    }

    const env = new Proxy(base, {
        get(target, key) {
            switch (key) {
                case "id":
                    return target.id;
                case "then":
                    return undefined;
                case "cwd":
                    return target.cwd;
                case "exec":
                    return async () =>
                        err(new ExecutionError("spawn_error", "Observation is read-only"));
                case "writeFile":
                case "canonicalPath":
                    if (!actionBinding(app, id)) {
                        return denied;
                    }

                    return key === "writeFile" ? write : target.canonicalPath.bind(target);
                case "absolutePath":
                case "joinPath":
                case "cleanup":
                    return target[key].bind(target);

                case "exists":
                    return async (file: string, ctx: Context) =>
                        (await readable(file, ctx)) ? target.exists(file, ctx) : denied();
                case "openBinaryReader":
                    return async (...args: Parameters<ExecutionEnv["openBinaryReader"]>) =>
                        (await readable(args[0], args[2]))
                            ? target.openBinaryReader(args[0], { noFollow: true }, args[2])
                            : denied();

                default:
                    return async () => denied();
            }
        },
    });

    restricted.set(env, (ctx) => begin(app, id, ctx));

    return env;
}
