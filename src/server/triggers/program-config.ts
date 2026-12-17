/** Version first, switch the authorized reference in the schedule commit. No Host execution. */
import { randomUUID } from "node:crypto";
import {
    closeSync,
    constants,
    fstatSync,
    mkdirSync,
    openSync,
    readSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, JsonObject, Tx } from "@earendil-works/pi-durable";
import { compile, arr, obj, str, lit, union, opt } from "@earendil-works/pi-schema";
import type { NadiApp } from "../app.ts";
import { inForbiddenRoot, checkDirEntry, reconcileGatePending } from "../access/gates.ts";
import { denyInTime, EVERY_TIME_APPROVAL } from "../nadi/tools/approvals.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { effectiveProfileCwd } from "../nadi/bots/coordination/profile-sessions.ts";
import { HttpError } from "../runtime/errors.ts";
import {
    ScheduleDoc,
    HooksDoc,
    ProgramGrantDoc,
    type ProgramGrant,
    type ProgramAction,
    type ProgramRead,
    type ScheduledProgram,
    type Schedule,
} from "../storage/docs.ts";
import type { ToolTurnRef } from "./automation-tools.ts";
import { hashProgram, validPath } from "./program-access.ts";
import { checkProgramSize, MAX_PROGRAM_SOURCE_BYTES } from "./routine-program.ts";

const limit = MAX_PROGRAM_SOURCE_BYTES;
const writeArgs = compile(obj({ path: str(), content: str() }));
const config = compile(
    obj({
        source: str({ minLength: 1 }),
        classify: opt(lit(true)),
        actions: opt(
            arr(
                obj({
                    id: str({ pattern: "^[a-zA-Z0-9_-]{1,48}$" }),
                    tool: str(),
                    args: obj({}, { open: true }),
                }),
            ),
        ),
        reads: arr(
            union([
                obj({ tool: lit("read"), path: str() }),
                obj({ tool: str({ pattern: "^mcp__" }), args: obj({}, { open: true }) }),
            ]),
        ),
    }),
);
const invalid = () =>
    new HttpError(
        409,
        "Invalid or unavailable routine program. Check the revision and read scope.",
    );

export const programPath = ({ id, version }: ScheduledProgram) => [
    "Nadi",
    "routines",
    id,
    version,
    "main.js",
];

function file(app: NadiApp, spec: ScheduledProgram, create = false) {
    const parts = programPath(spec);
    const opts = app.schedules.gateCheckOptions();

    if (
        inForbiddenRoot(join(app.home, "Nadi", "routines"), {
            ...opts,
            forbiddenRoots: [...opts.forbiddenRoots, app.dataDir],
        })
    ) {
        throw invalid();
    }

    let dir = app.home;

    for (const part of parts) {
        if (!/^[a-zA-Z0-9-]+$/.test(part) && part !== "main.js") {
            throw invalid();
        }

        if (checkDirEntry(dir, process.getuid?.())) {
            throw invalid();
        }

        dir = join(dir, part);

        if (create && part !== "main.js" && checkDirEntry(dir, process.getuid?.()) === "missing") {
            mkdirSync(dir, { mode: 0o700 });
        }
    }

    return dir;
}

export function programSource(app: NadiApp, spec: ScheduledProgram) {
    const fd = openSync(
        file(app, spec),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );

    try {
        const stat = fstatSync(fd);

        if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || (stat.mode & 0o133) !== 0) {
            throw invalid();
        }

        const bytes = Buffer.alloc(limit + 1);
        const size = readSync(fd, bytes);
        const source = bytes.subarray(0, size).toString();

        if (
            size !== stat.size ||
            hashProgram(source) !== spec.sourceHash ||
            !bytes.subarray(0, size).equals(Buffer.from(source))
        ) {
            throw invalid();
        }

        return source;
    } finally {
        closeSync(fd);
    }
}

async function authority(
    app: NadiApp,
    turn: ToolTurnRef,
    anchor: ConversationId,
    ctx: Context,
    trigger?: ProgramGrant["trigger"],
) {
    const facts = await app.turnFacts(turn.conversationId, turn.taskId);
    const owner = ownerOf(app);
    const sender = await app.toolPolicies.allows(turn.conversationId, ctx);
    const bot = app.sessionMeta(anchor)?.bot;

    if (trigger && (!app.hooks.running || !sender("webhook"))) {
        throw invalid();
    }

    if (
        facts?.origin !== "direct-owner" ||
        !facts.written ||
        facts.call !== "model" ||
        !sender("routine")
    ) {
        throw invalid();
    }

    if (
        !owner ||
        !app.isOwnerPrivateSession(owner, anchor) ||
        !bot ||
        bot.main ||
        (bot.kind === "host") !== app.onHost(anchor)
    ) {
        throw invalid();
    }

    return {
        bot: bot.id,
        placement: bot.kind,
        anchorCwd: app.cwdOf(anchor),
        cwd: await effectiveProfileCwd(app, anchor),
    };
}

async function actionScope(
    app: NadiApp,
    actions: ProgramAction[],
    allow: (tool: string) => boolean,
    ctx: Context,
) {
    if (new Set(actions.map((a) => a.id)).size !== actions.length) {
        throw invalid();
    }

    for (const action of actions) {
        const { tool, args } = action;

        if (!allow(tool)) {
            throw invalid();
        }

        if (tool === "write") {
            if (!writeArgs.check(args) || !validPath(args.path)) {
                throw invalid();
            }
        } else {
            const pin = await app.mcp.programRead(tool, ctx, true);

            if (!pin) {
                throw invalid();
            }

            action.pin = pin;
        }
    }

    return actions;
}

async function scope(app: NadiApp, anchor: ConversationId, raw: unknown, ctx: Context) {
    const { source } = Object(raw) as { source?: unknown };

    // Too long says by how much, not that the program is invalid.
    checkProgramSize("source", typeof source === "string" ? source : "", limit);

    if (!config.check(raw) || !raw.source.trim() || raw.reads.length > 16) {
        throw invalid();
    }

    const allow = await app.toolPolicies.persistentTools(anchor, ctx);

    const required = raw.classify ? ["codemode", "classify"] : ["codemode"];

    if (!required.every(allow)) {
        throw invalid();
    }

    const reads: ProgramRead[] = [];

    for (const read of raw.reads) {
        if (!allow(read.tool)) {
            throw invalid();
        }

        if ("path" in read) {
            if (!validPath(read.path)) {
                throw invalid();
            }

            reads.push(read);
        } else {
            const pin = await app.mcp.programRead(read.tool, ctx);

            if (!pin) {
                throw invalid();
            }

            reads.push({ ...pin, args: read.args as JsonObject });
        }
    }

    if (
        reads.some((read, index) =>
            reads.slice(0, index).some((other) => isDeepStrictEqual(read, other)),
        )
    ) {
        throw new HttpError(400, "Duplicate program read; declare each exact input once.");
    }

    const actions = await actionScope(
        app,
        structuredClone(raw.actions ?? []) as ProgramAction[],
        allow,
        ctx,
    );

    return {
        actions,
        reads,
        source: raw.source,
        ...(raw.classify ? { classify: true as const } : {}),
    };
}

async function approve(app: NadiApp, turn: ToolTurnRef, text: string, ctx: Context) {
    const id = EVERY_TIME_APPROVAL + turn.taskId + ":" + hashProgram(text);
    const timeout = denyInTime(app.approvals, id);

    try {
        const answer = await app.approvals.request(
            {
                ...turn,
                id,
                tool: "routine",
                subject: "Program scope",
                ownerOnly: true,
                createdAt: app.now(),
                reason: "Authorize unattended reads and listed actions for future events",
                form: {
                    title: "Routine program",
                    text,
                    fields: [
                        {
                            name: "decision",
                            label: "Allow this scope, including future logic edits inside it?",
                            choices: [{ label: "Allow" }, { label: "Deny" }],
                        },
                    ],
                    submit: "Confirm",
                },
            },
            ctx,
        );

        if (!answer.allow || answer.values?.decision !== "Allow") {
            throw new HttpError(403, "Program scope declined.");
        }
    } finally {
        clearTimeout(timeout);
    }
}

export type PreparedProgram = { spec: ScheduledProgram; grant: ProgramGrant };

function needsApproval(old: ProgramGrant | undefined, grant: ProgramGrant) {
    return (
        !old ||
        !grant.actions?.every((a) => old.actions?.some((o) => isDeepStrictEqual(o, a))) ||
        old.trigger !== grant.trigger ||
        (grant.classify === true && old.classify !== true) ||
        old.bot !== grant.bot ||
        old.cwd !== grant.cwd ||
        old.placement !== grant.placement ||
        old.anchorCwd !== grant.anchorCwd ||
        !grant.reads.every((r) => old.reads.some((o) => isDeepStrictEqual(o, r)))
    );
}

function scopeDescription(grant: ProgramGrant, label: string, id: string, anchor: ConversationId) {
    return (
        JSON.stringify({ routine: label, id, anchor, ...grant }, null, 2) +
        "\nReports go to this routine. A private wake of this bot can repeat only these reads." +
        (grant.classify
            ? "\nExplicit ambiguity may send the program’s chosen state and questions to the current classifier provider and incur charges."
            : "")
    );
}

export async function prepareProgram(
    app: NadiApp,
    turn: ToolTurnRef,
    anchor: ConversationId,
    request: {
        program: unknown;
        label: string;
        previous?: ScheduledProgram;
        trigger?: ProgramGrant["trigger"];
    },
    ctx: Context,
): Promise<PreparedProgram> {
    const trigger = request.previous?.trigger ?? request.trigger;
    const identity = await authority(app, turn, anchor, ctx, trigger);
    const { source, ...access } = await scope(app, anchor, request.program, ctx);
    const { previous } = request;
    const id = previous?.id ?? (trigger ? "rp-" : "") + randomUUID();
    const old = (await app.harness.snapshot(ProgramGrantDoc, anchor, id, ctx))?.grant;
    const revision = (previous?.revision ?? 0) + 1;
    const grant = {
        ...identity,
        ...(trigger ? { trigger } : {}),
        ...access,
        revision,
        sourceHash: hashProgram(source),
    };
    const text = scopeDescription(grant, request.label, id, anchor);

    if (Buffer.byteLength(text) > 16000) {
        throw invalid();
    }

    if (needsApproval(old, grant)) {
        await approve(app, turn, text, ctx);
    }

    if (
        !isDeepStrictEqual(identity, await authority(app, turn, anchor, ctx, trigger)) ||
        !isDeepStrictEqual({ ...access, source }, await scope(app, anchor, request.program, ctx))
    ) {
        throw invalid();
    }

    const spec = {
        ...(trigger ? { trigger } : {}),
        id,
        anchor: Number(anchor),
        version: randomUUID(),
        grantHash: hashProgram(JSON.stringify(grant)),
        revision,
        sourceHash: grant.sourceHash,
    };

    writeFileSync(file(app, spec, true), source, { mode: 0o600, flag: "wx" });
    programSource(app, spec);

    return { spec, grant };
}

export async function bindProgram(tx: Tx, item: Schedule, { spec, grant }: PreparedProgram) {
    const scope = await tx.doc(ProgramGrantDoc, spec.anchor as ConversationId, spec.id, null);

    if ((scope.grant?.revision ?? 0) !== spec.revision - 1) {
        throw invalid();
    }

    if (spec.trigger) {
        const binding = (await tx.doc(HooksDoc)).items[spec.id]?.program;

        if (
            !binding ||
            binding.schedule !== item.id ||
            binding.version !== (item.program?.version ?? spec.version)
        ) {
            throw invalid();
        }

        binding.version = spec.version;
    }

    scope.grant = grant;
    item.program = spec;
}

export async function replaceProgram(
    app: NadiApp,
    turn: ToolTurnRef,
    home: ConversationId,
    args: Record<string, unknown>,
    ctx: Context,
) {
    const id = String(args.scheduleId);
    const previous = (await app.schedules.list(home)).find((s) => s.id === id)?.program;

    if (!previous || args.revision !== previous.revision) {
        throw invalid();
    }

    const prepared = await prepareProgram(
        app,
        turn,
        previous.anchor as ConversationId,
        { previous, program: args.program, label: "/s/" + home },
        ctx,
    );

    await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, home)).items[id];

        if (
            item?.program?.version !== previous.version ||
            item.programAttempt ||
            item.ended ||
            item.finished ||
            item.times === 0
        ) {
            throw invalid();
        }

        if ((await reconcileGatePending(tx, home, item, app.now())) === "active") {
            throw invalid();
        }

        await bindProgram(tx, item, prepared);
    }, ctx);

    return prepared.spec;
}

export function legacyOnly(item: Schedule) {
    if (item.program) {
        throw new HttpError(409, "Edit a program through routine set_program instead.");
    }
}
