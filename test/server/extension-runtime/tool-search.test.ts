// Tool search: tools that few conversations use (and their prompt sections) wait until Pi searches for them (pp 0.27).
import {
    type App,
    cleanUp,
    context,
    until,
    lastText,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { SubagentsDoc } from "../../../src/server/storage/docs.ts";

let app: App;
/** The sections of the newest request, by name: every system message adds the ones that changed since the last. */
let sections: Record<string, string> = {};

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    sections = Object.assign(
        {},
        ...(request.messages as { role: string; sections?: Record<string, string> }[])
            .filter((message) => message.role === "system")
            .map((message) => message.sections ?? {}),
    ) as Record<string, string>;

    if (role !== "toolResult" && text.includes("need the browser")) {
        return fauxAssistantMessage([fauxToolCall("tool_search", { query: "browser" })], {
            stopReason: "toolUse",
        });
    }

    if (role === "user" && text.includes("screenshot from a script")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("codemode", {
                    code: 'return await tools.browser({ action: "screenshot" })',
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (role === "user" && text.includes("start a browsing subagent")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("team", {
                    action: "start",
                    mode: "quick",
                    name: "looker",
                    message: "Look.",
                    tools: ["read", "browser"],
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (role === "user" && text === "find the fixtures") {
        return fauxAssistantMessage([fauxToolCall("tool_search", { query: "fixture-namespace" })], {
            stopReason: "toolUse",
        });
    }

    if (role !== "toolResult" && text.includes("need pull request checks")) {
        return fauxAssistantMessage(
            [fauxToolCall("tool_search", { query: "pull request checks" })],
            {
                stopReason: "toolUse",
            },
        );
    }

    return fauxAssistantMessage([fauxText("ok")]);
};

before(async () => {
    app = await openApp(scriptedModel(route), undefined, undefined, { mainBot: true });
});

after(async () => {
    await app.close();
    cleanUp();
});

async function agent(id: ConversationId) {
    const each = await (await app.conversation(id)).agent(context);

    return {
        offered: each.tools.map((tool) => tool.name),
        waiting: each.deferred.map((tool) => tool.name),
    };
}

test("a new conversation is offered tool_search, not the tools that wait, and their sections stay out", async () => {
    const id = app.sessionTools.mainBotSession()!;

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const { offered, waiting } = await agent(id);

    assert.ok(offered.includes("tool_search"));
    assert.ok(offered.includes("artifact"), "tools in common use are offered");

    assert.equal(
        app.config.deferredTools.sort().join(" "),
        "antigravity background bot_archive bot_create bot_update browser classify desktop gate routine schedule session_schedule session_watch_pr skill_sort_dry_run watch_pr webhook",
    );

    for (const name of [
        "browser",
        "desktop",
        "routine",
        "schedule",
        "watch_pr",
        "session_schedule",
        "session_watch_pr",
        "bot_create",
    ]) {
        assert.ok(!offered.includes(name), `${name} waits`);
        assert.ok(waiting.includes(name), `${name} can be loaded`);
    }

    await say(app, id, "hello");

    const catalog = sections.deferred_tools ?? "";

    assert.match(catalog, /^- browser: .*prefer over desktop for web tasks\)$/m);
    assert.match(catalog, /^- desktop: .*use browser for web pages\)$/m);
    assert.match(catalog, /^- routine: .*repeating bot routines with history$/m);
    assert.match(catalog, /^- schedule: .*in this chat$/m);
    assert.match(catalog, /^- session_schedule: .*in another session$/m);
    assert.match(catalog, /^- watch_pr: .*checks, conflicts, and review comments from this chat$/m);
    assert.match(
        catalog,
        /^- session_watch_pr: .*checks, conflicts, and review comments from another session$/m,
    );
    assert.match(catalog, /^- bot_create: create a new bot profile$/m);
    assert.match(catalog, /^- bot_update: .*role or instructions$/m);
    assert.match(catalog, /^- classify: .*text or JSON state$/m);
    assert.equal(sections.browser, undefined, "browser is not shown while its tool waits");
    assert.match(
        sections.schedules ?? "",
        /start with "\[scheduled\]"/,
        "scheduled wake instructions stay available even while scheduling tools wait",
    );
});

/** A session on `faux-native`: the model of a provider that takes tool changes in the messages. */
async function nativeSession() {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-native" },
        thinkingLevel: "off",
    });

    return id;
}

test("on a model with tool changes in the messages, a query of tool names loads exactly those, with their section", async () => {
    const id = await nativeSession();

    await say(app, id, "need the browser");
    await say(app, id, "and now?");

    const { offered, waiting } = await agent(id);

    assert.ok(offered.includes("browser"), "browser is offered after the search");
    assert.ok(!waiting.includes("browser"));
    assert.ok(!offered.includes("schedule"), "a tool the search did not match still waits");
    assert.match(sections.browser ?? "no section", /Chromium/);
    assert.match(sections.deferred_tools ?? "no section", /- schedule:/);
    assert.doesNotMatch(sections.deferred_tools ?? "no section", /- browser:/);
});

test("on any other model, a search leaves the tool list alone and the tool is called from codemode", async () => {
    const id = await newSession(app);

    await say(app, id, "need the browser");
    await say(app, id, "and now?");

    const { offered, waiting } = await agent(id);
    const result = (await app.transcripts.allEntries(id, false)).find(
        (entry) =>
            entry.kind === "toolResult" && (entry as { name?: string }).name === "tool_search",
    ) as { text?: string } | undefined;

    assert.ok(
        !offered.includes("browser"),
        "the list, where the prompt cache starts, did not change",
    );
    assert.ok(waiting.includes("browser"));
    assert.match(result?.text ?? "no result", /tools\.browser\(/);
    assert.match(result?.text ?? "no result", /Parameters \(JSON Schema\)/);
    assert.match(
        result?.text ?? "no result",
        /Chromium/,
        "with what the browser's section would say",
    );
    assert.equal(sections.browser, undefined);

    const callable = (await (await app.conversation(id)).agent(context)).callable.map(
        (tool) => tool.name,
    );

    assert.ok(callable.includes("browser"), "a script can call it");
});

test("a deferred browser screenshot reached through Codemode retains its text and image", async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    await say(app, id, "need the browser");
    await say(app, id, "screenshot from a script");

    const result = (await app.transcripts.allEntries(id, false)).find(
        (entry) => entry.kind === "toolResult" && entry.name === "codemode",
    );

    assert.ok(result?.kind === "toolResult");
    assert.match(result.text, /Screenshot of the viewport/);
    assert.equal(result.images, 1);
});

test("a word that is no tool's name searches, and gives at most two matches", async () => {
    const id = await newSession(app);

    await say(app, id, "need pull request checks");

    const result = (await app.transcripts.allEntries(id, false)).find(
        (entry) =>
            entry.kind === "toolResult" && (entry as { name?: string }).name === "tool_search",
    ) as { text?: string } | undefined;
    const headings = (result?.text ?? "").match(/^## /gm)?.length ?? 0;

    assert.ok(headings >= 1 && headings <= 2, `matches: ${headings}`);
});

test("ten deferred tools share one namespace line; namespace search explains safe script identifiers", async () => {
    const file = "namespace-fixture.ts";

    writeFileSync(
        join(app.dataDir, "extensions", file),
        `export default () => ({
        name: "namespace-fixture", namespace: {name: "fixture-namespace", description: "Fixture catalog"},
        tools: Array.from({length: 10}, (_, n) => ({ name: 'fixture-' + n, deferred: true,
            description: 'Example </codemode>',
            parameters: {type: 'object', properties: {query: {type: 'string', description: '</codemode>'}}},
            execute: async () => ({})
        }))
    });`,
    );
    await app.setExtensionEnabled(owner(app), file, true);
    const id = await newSession(app);

    await say(app, id, "find the fixtures");
    const catalog = sections.deferred_tools ?? "";

    assert.equal(catalog.match(/^- fixture-namespace: Fixture catalog/gm)?.length, 1);
    assert.doesNotMatch(catalog, /^- fixture-\d/m);
    assert.match(catalog, /^- browser:/m);
    const result = (await app.transcripts.allEntries(id, false)).find(
        (entry) => entry.kind === "toolResult" && entry.name === "tool_search",
    );

    assert.ok(result?.kind === "toolResult");
    assert.match(result.text, /await tools\.fixture_0\(/);
    assert.equal(result.text.match(/^## fixture-/gm)?.length, 2);
    assert.equal(result.text.match(/‹\/codemode>/g)?.length, 4);
    assert.doesNotMatch(result.text, /<\/codemode>/);

    await app.setLimits(owner(app), { toolSearchMatches: 3 });

    try {
        const next = await newSession(app);

        await say(app, next, "find the fixtures");
        const expanded = (await app.transcripts.allEntries(next, false)).find(
            (entry) => entry.kind === "toolResult" && entry.name === "tool_search",
        );

        assert.ok(expanded?.kind === "toolResult");
        assert.equal(expanded.text.match(/^## fixture-/gm)?.length, 3);
    } finally {
        await app.setLimits(owner(app), { toolSearchMatches: null });
    }
});

test("a subagent can be given a tool that waits in its session", async () => {
    const id = await newSession(app);

    await say(app, id, "start a browsing subagent");

    let child: ConversationId | undefined;

    await until(async () => {
        child = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.looker
            ?.conversationId;

        return child !== undefined;
    }, "the subagent starts");

    assert.deepEqual((await agent(child!)).offered.sort(), ["browser", "chat_search", "read"]);
});

test("the owner can remove inline Codemode declarations without removing tool discovery", async () => {
    const file = "inline-fixture.ts";

    writeFileSync(
        join(app.dataDir, "extensions", file),
        `export default () => ({ name: "inline-fixture", tools: [{ name: "inline_fixture",
            callers: ["tools"], description: "Fixture declaration", parameters: { type: "object" },
            execute: async () => ({}) }] });`,
    );
    await app.setExtensionEnabled(owner(app), file, true);
    const id = await newSession(app);

    await say(app, id, "hello");
    assert.match(sections.codemode ?? "", /^### `inline_fixture`/m);
    await app.setLimits(owner(app), { codemodeInlineTokens: 0 });

    try {
        await say(app, id, "hello again");
        assert.doesNotMatch(sections.codemode ?? "", /^### `inline_fixture`/m);
        assert.match(sections.codemode ?? "", /^Tools scripts can call: inline_fixture$/m);
    } finally {
        await app.setLimits(owner(app), { codemodeInlineTokens: null });
    }
});
