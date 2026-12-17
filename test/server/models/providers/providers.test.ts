// Provider sign-ins must not store an empty API key, even when a client bypasses the form.
import { cleanUp, fakeTab, openApp, owner, scriptedModel, until } from "../../../helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { HttpError } from "../../../../src/server/runtime/errors.ts";
import {
    loginFailureDetails,
    loginFailureMessage,
} from "../../../../src/server/models/providers/providers.ts";

after(cleanUp);

test("an empty API key is refused without consuming the prompt or storing a credential", async () => {
    const app = await openApp(scriptedModel());
    const user = owner(app);
    const tab = fakeTab(undefined, user);

    app.attach(tab.client);

    try {
        const flowId = app.providers.startLogin(user, "ant-ling", "api_key");

        await until(() => tab.last("auth")?.step === "prompt", "the API key prompt");
        const promptId = tab.last("auth")!.promptId as string;

        assert.throws(
            () => app.providers.answerLogin(user, flowId, promptId, " \t "),
            (error: unknown) => error instanceof HttpError && error.status === 400,
        );
        assert.equal(app.models.getProviderAuthStatus("ant-ling").source, undefined);
        app.providers.answerLogin(user, flowId, promptId, "test-key");
        await until(() => tab.last("auth")?.step === "done", "the sign-in to finish");
        assert.equal(tab.last("auth")?.ok, true);
        assert.equal(app.models.getProviderAuthStatus("ant-ling").source, "stored");
    } finally {
        await app.close();
    }
});

test("OAuth login failure separates server network reachability errors from rejected codes", () => {
    const blocked = new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect EACCES 104.18.32.47:443"), { code: "EACCES" }),
    });

    assert.match(
        loginFailureMessage("oauth", "manual_code", blocked),
        /could not reach the provider/i,
    );
    assert.match(loginFailureDetails(blocked), /fetch failed.*EACCES/);

    const certExpired = new Error("fetch failed", { cause: new Error("certificate has expired") });

    assert.match(
        loginFailureMessage("oauth", "manual_code", certExpired),
        /could not reach the provider/i,
    );
    assert.equal(
        loginFailureMessage("oauth", "manual_code", new Error("invalid_grant: bad code")),
        "That code was not accepted.",
    );
    assert.equal(
        loginFailureMessage("oauth", undefined, new Error("provider error")),
        "Sign-in did not finish. Try again.",
    );
});

test("restarting or logging out a provider cancels an abandoned login instead of deadlocking its queue", async () => {
    const app = await openApp(scriptedModel());
    const user = owner(app);
    const tab = fakeTab(undefined, user);

    await app.attach(tab.client);

    try {
        const authFor = (flowId: string) =>
            tab.events
                .filter((event) => event.event === "auth" && event.data.flowId === flowId)
                .map((event) => event.data);

        const first = app.providers.startLogin(user, "openai-codex", "oauth");

        await until(() => authFor(first).some((data) => data.step === "prompt"), "first prompt");

        const second = app.providers.startLogin(user, "openai-codex", "oauth");

        await until(() => authFor(second).some((data) => data.step === "prompt"), "second prompt");
        assert.ok(authFor(first).some((data) => data.step === "cancelled"));
        assert.equal(
            authFor(first).some((data) => data.step === "done"),
            false,
            "superseded flow does not emit a failure dialog",
        );

        await app.providers.logout("openai-codex");
        assert.ok(authFor(second).some((data) => data.step === "cancelled"));
    } finally {
        await app.close();
    }
});
