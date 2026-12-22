import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegation-provenance.ts";
import { HarnessReentrancyError } from "../../../src/server/runtime/harness-reentrancy.ts";
import { FolderFavoritesDoc } from "../../../src/server/storage/docs.ts";
import { context, openApp, root, scriptedModel } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof openApp>> | undefined;
let dir: string | undefined;

afterEach(async () => {
    await app?.close();
    app = undefined;

    if (dir) {
        rmSync(dir, { recursive: true, force: true });
    }

    dir = undefined;
});

test("harness re-entrancy guard rejects nested snapshot/commit inside commit while allowing concurrent callers", async () => {
    dir = mkdtempSync(join(root, "nadi-reentrancy-"));
    app = await openApp(scriptedModel(), dir);
    const harness = app.harness;

    // Warm one document and leave FolderFavoritesDoc completely absent (cold miss -> previously deadlocked #enqueue).
    await harness.commit(async (tx) => {
        await tx.doc(DelegationsDoc);
    }, context);

    await assert.rejects(
        () =>
            harness.commit(async () => {
                await harness.snapshot(FolderFavoritesDoc, context);
            }, context),
        (err: unknown) => err instanceof HarnessReentrancyError && err.method === "snapshot",
        "cold snapshot inside commit must fail fast instead of deadlocking",
    );

    await assert.rejects(
        () =>
            harness.commit(async () => {
                await harness.snapshot(DelegationsDoc, context);
            }, context),
        (err: unknown) => err instanceof HarnessReentrancyError && err.method === "snapshot",
        "warm-cache snapshot inside commit must also fail fast so tests always catch it",
    );

    const nestedCommit = () => harness.commit(async () => {}, context);

    await assert.rejects(
        () => harness.commit(nestedCommit, context),
        (err: unknown) => err instanceof HarnessReentrancyError && err.method === "commit",
        "nested commit inside commit must fail fast",
    );

    // Concurrent sibling calls from outside the commit callback must still serialize and succeed.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });

    const first = harness.commit(async (tx) => {
        entered();
        await gate;
        const doc = await tx.doc(FolderFavoritesDoc);

        doc.users.owner = ["/tmp"];
    }, context);

    await started;
    const sibling = harness.snapshot(FolderFavoritesDoc, context);

    release();
    await first;
    assert.deepEqual((await sibling)?.users.owner, ["/tmp"]);

    // Fire-and-forget work started inside commit that runs after commit settles is allowed.
    let postCommit!: Promise<unknown>;

    await harness.commit(async () => {
        postCommit = new Promise((resolve) =>
            setTimeout(() => resolve(harness.snapshot(FolderFavoritesDoc, context)), 10),
        );
    }, context);
    assert.deepEqual(((await postCommit) as { users?: { owner?: string[] } })?.users?.owner, [
        "/tmp",
    ]);
});
