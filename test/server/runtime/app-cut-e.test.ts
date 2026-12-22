import { cleanUp, context, newSession, openApp, root, scriptedModel } from "../../helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { ExtensionLoader } from "../../../src/server/extension-runtime/reload.ts";
import { ConversationEnv } from "../../../src/server/runtime/conversation-env.ts";
import { ExtensionLifecycle } from "../../../src/server/runtime/extension-lifecycle.ts";
import { SettingsService } from "../../../src/server/runtime/settings-service.ts";
import { takeLock } from "../../../src/server/runtime/lock.ts";
import { Attribution } from "../../../src/server/sessions/submissions/attribution.ts";
import { SessionsDoc } from "../../../src/server/storage/docs.ts";

after(cleanUp);

test("the lock precedes config reads and harness boot, and a failed constructor releases it", async (t) => {
    const dir = join(root, "startup");
    const lock = join(dir, "harness.lock");
    const config = join(dir, "config.json");
    const open = () => openApp(scriptedModel(), dir);
    const boot = Harness.open;
    const theme = SettingsService.prototype.themeDefaultStillHere;
    const camofox = ExtensionLifecycle.prototype.recoverCamofox;
    const load = ExtensionLoader.prototype.loadAll;
    const trace: string[] = [];

    t.mock.method(
        SettingsService.prototype,
        "themeDefaultStillHere",
        async function (this: SettingsService) {
            await theme.call(this);
            trace.push("theme");
        },
    );
    t.mock.method(
        ExtensionLifecycle.prototype,
        "recoverCamofox",
        function (this: ExtensionLifecycle) {
            camofox.call(this);
            trace.push("camofox");
        },
    );
    t.mock.method(ExtensionLoader.prototype, "loadAll", async function (this: ExtensionLoader) {
        trace.push("loading");
        await load.call(this);
        trace.push("loaded");
    });
    t.mock.method(Harness, "open", (...args: Parameters<typeof boot>) => {
        assert.ok(existsSync(lock));
        trace.push("harness");

        return boot.apply(Harness, args);
    });
    mkdirSync(dir);
    writeFileSync(config, "{");
    const release = takeLock(lock);

    try {
        await assert.rejects(open(), /already running on this data directory/);
    } finally {
        release();
    }

    await assert.rejects(open(), SyntaxError);
    assert.ok(!existsSync(lock));
    rmSync(config);
    const first = open();

    t.after(async () => (await first).close());
    await assert.rejects(open(), /already running on this data directory/);
    await first;
    assert.deepEqual(trace, ["theme", "camofox", "loading", "loaded", "harness"]);
});

test("a restart repairs attribution before resuming the harness and signalling ready to extensions", async (t) => {
    const dir = join(root, "recovery");
    const first = await openApp(scriptedModel(), dir);
    const id = await newSession(first);

    await first.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[id]!.title = "Persisted";
    }, context);
    await first.close();

    const trace: string[] = [];
    const environments = ConversationEnv.prototype.isolatedEnvironments;
    const repair = Attribution.prototype.repair;
    const boot = Harness.open;

    t.mock.method(
        ConversationEnv.prototype,
        "isolatedEnvironments",
        function (this: ConversationEnv, ...args: Parameters<typeof environments>) {
            const host = environments.apply(this, args);

            void host.whenReady().then((reader) => trace.push(reader ? "ready" : "failed"));

            return host;
        },
    );
    t.mock.method(
        Attribution.prototype,
        "repair",
        async function (this: Attribution, ...args: Parameters<typeof repair>) {
            await repair.apply(this, args);
            trace.push("recovered");
        },
    );
    t.mock.method(Harness, "open", async (...args: Parameters<typeof boot>) => {
        const harness = await boot.apply(Harness, args);
        const resume = harness.resume.bind(harness);

        t.mock.method(harness, "resume", () => {
            trace.push("resume");

            return resume();
        });

        return harness;
    });
    const reopened = await openApp(scriptedModel(), dir);

    t.after(() => reopened.close());
    assert.deepEqual(trace, ["recovered", "resume", "ready"]);
    assert.equal(reopened.sessionMeta(id)?.title, "Persisted");
});

for (const fail of [false, true]) {
    test(`close keeps the lock through harness shutdown exactly once ${fail ? "after a cleanup error" : "on success"}`, async (t) => {
        const dir = join(root, fail ? "close-error" : "close");
        const lock = join(dir, "harness.lock");
        const app = await openApp(scriptedModel(), dir);
        const close = app.harness.close.bind(app.harness);
        const trace: string[] = [];

        if (fail) {
            const stop = app.cacheKeeper.close.bind(app.cacheKeeper);

            t.mock.method(app.cacheKeeper, "close", async () => {
                await stop();

                throw new Error("cache cleanup failed");
            });
        }

        t.mock.method(app.harness, "close", async (...args: Parameters<typeof close>) => {
            assert.ok(existsSync(lock));
            await close(...args);
            assert.ok(existsSync(lock));
            trace.push("closed");
        });
        const closing = app.close();

        assert.equal(app.close(), closing);

        if (fail) {
            await assert.rejects(closing, /cache cleanup failed/);
        } else {
            await closing;
        }

        assert.equal(app.close(), closing);
        assert.deepEqual(trace, ["closed"]);
        assert.ok(!existsSync(lock));
    });
}

test("a failed harness close does not hand its storage to a second app", async (t) => {
    const dir = join(root, "storage-error");
    const app = await openApp(scriptedModel(), dir);
    const close = app.harness.close.bind(app.harness);

    t.mock.method(app.harness, "close", async () => {
        throw new Error("storage still open");
    });

    try {
        await assert.rejects(app.close(), /storage still open/);
        await assert.rejects(
            openApp(scriptedModel(), dir),
            /already running on this data directory/,
        );
    } finally {
        await close(context);
    }
});
