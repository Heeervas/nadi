import { cleanUp, openApp, owner, root, scriptedModel } from "../../helpers.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { HttpError } from "../../../src/server/runtime/errors.ts";

after(cleanUp);

test("batch and individual settings store the same choices and reject the same invalid model setting", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(() => app.close());
    const user = owner(app);
    const stored = () => JSON.parse(readFileSync(app.config.file, "utf8"));
    const before = stored();
    const batch = { approvalRule: "others", visionTimeoutSec: 45 };

    await app.setApprovalRule(user, batch.approvalRule);
    await app.setFunctionModel(user, "visionTimeoutSec", batch.visionTimeoutSec);
    const individual = stored();

    assert.deepEqual(individual, { ...before, approvals: "others", visionTimeoutSec: 45 });

    await app.setApprovalRule(user, "anyone");
    await app.setFunctionModel(user, "visionTimeoutSec", null);
    assert.deepEqual(stored(), before);
    const error = await app
        .setFunctionModel(user, "visionTimeoutSec", 999)
        .catch((e: unknown) => e);

    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 400);
    assert.match(error.message, /whole seconds/);
    await assert.rejects(app.updateSettings(user, { ...batch, visionTimeoutSec: 999 }), {
        status: error.status,
        message: error.message,
        field: "visionTimeoutSec",
    });
    assert.deepEqual(stored(), before);
    assert.equal(app.config.approvalRule, "anyone");
    await app.updateSettings(user, batch);
    assert.deepEqual(stored(), individual);
});

test("a batch waiting on title readiness keeps a concurrent save, including other function models", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "concurrent"));

    t.after(() => app.close());
    const user = owner(app);
    const waiting = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();

    t.mock.method(app.titles, "readyForModel", () => {
        waiting.resolve();

        return ready.promise;
    });
    const first = { titleModel: "faux/faux-1", visionTimeoutSec: 45 };
    const second = { sharedPromptCache: false, visionFallback: "none" };
    const stored = () => JSON.parse(readFileSync(app.config.file, "utf8"));
    const before = stored();
    const saving = app.updateSettings(user, first);

    await waiting.promise;

    try {
        await app.updateSettings(user, second);
        assert.deepEqual(stored(), { ...before, ...second });
    } finally {
        ready.resolve();
        await saving;
    }

    assert.deepEqual(stored(), { ...before, ...first, ...second });
});

test("a second extension waits for the first apply and proceeds after it throws", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "toggles"));

    t.after(() => app.close());
    const user = owner(app);
    const first = "nadi-external-history.ts";
    const second = "browser.ts";

    assert.equal(app.loader.enabled(first), false);
    assert.equal(app.loader.enabled(second), true);
    const applying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const apply = app.loader.apply.bind(app.loader);
    const events: string[] = [];

    t.mock.method(app.loader, "apply", async (file: string) => {
        events.push(file);

        if (file === first) {
            applying.resolve();
            await release.promise;
            events.push("failed");

            throw new Error("fixture load failure");
        }

        await apply(file);
    });

    const failed = assert.rejects(app.setExtensionEnabled(user, first, true), {
        status: 500,
        message: /fixture load failure/,
    });
    const next = app.setExtensionEnabled(user, second, false);

    await applying.promise;
    const stillEnabled = app.loader.enabled(second);

    release.resolve();
    await Promise.all([failed, next]);
    assert.equal(stillEnabled, true);
    assert.deepEqual(events, [first, "failed", second]);
    assert.equal(app.config.extensionChoice(second), false);
    assert.equal(app.loader.enabled(second), false);
});
