import { type App, context, modelTexts, owner, work, root } from "../../helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { type ExecutionEnv, ok, err, FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { COMPUTER_ENV_ID } from "../../../src/server/nadi/computer/computer.ts";
import type { TestContext } from "node:test";
import {
    LiveDoc,
    ToolTask,
    NestedCallDoc,
    type ToolTaskInput,
    type ConversationId,
    type JsonObject,
} from "@earendil-works/pi-durable";
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode";
import {
    CodemodeStoreDoc as legacy,
    ProgramGrantDoc,
    McpCatalogDoc,
} from "../../../src/server/storage/docs.ts";
import { startProgram } from "../../../src/server/triggers/routine-program.ts";

const source = `if (ALL_TOOLS.some(t => !["read", "mcp__studio_hub__ga4_report"].includes(t.name))) {
    throw new Error("extra tool exposed");
}
const native = await tools.read({path: event.path});
const remote = await tools.mcp__studio_hub__ga4_report({query: native});
if (!remote.includes("upstream result") || load("sentinel") != null) throw new Error("bad input");
store("sentinel", "private");
if (event.invalid) return {kind: "action"};
if (event.large) return {kind:"report",reason:"large",text:"x".repeat(80000),state:{blob:"y".repeat(40000)}};
if (event.huge) return {kind:"report",reason:"huge",text:"x".repeat(600000)};
if (event.toolong) return {kind:"report",reason:"long",text:"x".repeat(1100000)};
if (event.quiet) return {kind:"skip", reason:"ok"};
return {kind: event.kind, reason: native, text: "delays", state: {seen:state.seen+1}};`;

// The Computer's ordinary provider is selected by Nadi. Only its remote storage is synthetic.
export function computerFiles(t: TestContext, app: App) {
    const disk = join(root, "computer-fixture");

    mkdirSync(disk, { recursive: true });
    const state = { disk, opened: [] as string[], offline: false, managed: false };

    const env = (cwd: string) => {
        const local = new NodeExecutionEnv({ cwd: disk });
        const remote = (path: string) => posix.resolve(cwd, path);
        const missing = () => err<never, FileError>(new FileError("not_found", "Computer offline"));

        const provider: Partial<ExecutionEnv> = {
            id: COMPUTER_ENV_ID,
            cwd,
            createDir: async () => ok(undefined),
            absolutePath: async (path) => ok(remote(path)),
            canonicalPath: async (path) => (state.offline ? missing() : ok(remote(path))),
            fileInfo: async (path, ctx) =>
                state.offline ? missing() : local.fileInfo(posix.basename(path), ctx),
            exists: async (path, ctx) =>
                state.offline ? missing() : local.exists(posix.basename(path), ctx),
            openBinaryReader: async (path, opts, ctx) => {
                state.opened.push(remote(path));

                if (state.offline) {
                    return missing();
                }

                return local.openBinaryReader(posix.basename(path), opts, ctx);
            },
            writeFile: (path, value, ctx) => local.writeFile(posix.basename(path), value, ctx),
            readTextFile: async () => missing(),
            openDirReader: async () => missing(),
            listDir: async () => ok([]),
            cleanup: async () => {},
        };

        return provider as ExecutionEnv;
    };

    t.mock.method(app.computer, "env", env);
    t.mock.method(app.computer, "managedWorkspaceReady", async () => state.managed);

    return state;
}

export function programFiles(t: TestContext, label: string) {
    const dir = join(root, label + "-temp");

    mkdirSync(dir);
    const previous = process.env.TMPDIR;

    process.env.TMPDIR = dir;
    t.after(() => {
        if (previous === undefined) {
            delete process.env.TMPDIR;
        } else {
            process.env.TMPDIR = previous;
        }
    });
    writeFileSync(join(work, "input.txt"), "native-first");
    writeFileSync(join(work, "elsewhere.txt"), "native-first");

    return dir;
}

export async function grant(app: App, anchor: ConversationId) {
    const server = (await app.mcp.list()).servers[0]!;
    const row = await app.harness.snapshot(McpCatalogDoc, context);
    const digest = row!.entries[0]!.tools!.find((tool) => tool.name === "ga4-report")!.digest;
    const bot = app.sessionMeta(anchor)!.bot!.id;

    await app.harness.commit(async (tx) => {
        (await tx.doc(CodemodeStoreDoc, anchor)).values.sentinel = "original";
        (await tx.doc(legacy, anchor)).values.sentinel = "legacy";
        (await tx.doc(ProgramGrantDoc, anchor, "routine", null)).grant = {
            bot,
            placement: "host",
            anchorCwd: work,
            cwd: work,
            revision: 1,
            sourceHash: createHash("sha256").update(source).digest("hex"),
            reads: [
                { tool: "read", path: "input.txt" },
                {
                    tool: "mcp__studio_hub__ga4_report",
                    server: server.name,
                    operation: "ga4-report",
                    generation: server.generation,
                    digest,
                    args: { query: "native-first" },
                },
            ],
        };
    }, context);
}

export function launch(
    app: App,
    anchor: ConversationId,
    occurrence: string,
    extra = {},
    state: JsonObject = { seen: 2 },
) {
    return startProgram(
        app,
        anchor,
        {
            program: "routine",
            revision: 1,
            occurrence,
            source,
            event: { kind: "report", path: "input.txt", ...extra },
            state,
        },
        context,
    );
}

export function monitor(app: App, onRead?: () => void) {
    const calls: string[] = [];
    const receipts = new Map<string, string>();
    let cards = 0;
    const off = app.approvals.subscribe(() => {
        cards++;
    });
    const watcher = app.harness.observeCommits({
        advance({ changes }) {
            for (const c of changes) {
                if (
                    c.type === "document" &&
                    c.kind === "change" &&
                    c.value.result &&
                    c.record.kind === NestedCallDoc.definition.kind
                ) {
                    receipts.set(String(c.record.key), JSON.stringify(c.value.result));
                }

                if (
                    c.type !== "task" ||
                    c.value.kind !== ToolTask.definition.name ||
                    c.value.state.status !== "terminal"
                ) {
                    continue;
                }

                const input = c.value.input as ToolTaskInput;

                if (input.kind === "nested") {
                    calls.push(input.call.name);

                    if (input.call.name === "read") {
                        onRead?.();
                    }
                }
            }
        },
        end() {},
    });

    return () => {
        watcher.detach();
        off();
        assert.equal(cards, 0);

        return { calls, receipts };
    };
}

export async function checkRun(
    app: App,
    anchor: ConversationId,
    run: Awaited<ReturnType<typeof launch>>,
    dir: string,
) {
    const { id, taskId } = run;
    const h = app.harness;
    const { outcome } = (await h.waitForTask(taskId, context)).state;

    assert.equal(outcome.status, "completed");
    assert.notEqual(id, anchor);
    assert.equal(app.canOpen(owner(app), id), false);
    assert.ok(app.isRoutineRunReserved(id));
    assert.equal(app.sessionMeta(id)?.forkedFrom, undefined);
    assert.equal(app.isEvalConversation(id), false);
    assert.equal((await h.snapshot(LiveDoc, id, context))?.run, undefined);
    assert.deepEqual(await modelTexts(app, id), []);
    assert.deepEqual(await modelTexts(app, anchor), []);
    assert.deepEqual((await h.snapshot(CodemodeStoreDoc, anchor, context))?.values, {
        sentinel: "original",
    });
    assert.deepEqual((await h.snapshot(legacy, anchor, context))?.values, { sentinel: "legacy" });
    assert.deepEqual(
        readdirSync(dir).filter((p) => p.startsWith("pi-codemode-")),
        [],
    );
    assert.equal(app.approvals.all().length, 0);

    return outcome.result;
}
