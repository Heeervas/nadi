import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { ToolCall } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import type { SanitizedFeedbackInput } from "../../../src/server/nadi/feedback/feedback-classifier.ts";
import { sanitizeFeedbackText } from "../../../src/server/nadi/feedback/feedback-redact.ts";
import { feedbackStore, TURN_ERROR } from "../../../src/server/nadi/feedback/feedback-store.ts";
import { REFERENCE_ERROR } from "../../../src/server/nadi/feedback/feedback-verify.ts";

const REPORT = "report_feedback";
const missingPath = join(work, "rf1-absent-fixture");
const readFailure = (id: string) => fauxToolCall("read", { path: `${missingPath}-${id}` }, { id });
const draft = {
    tool: "read",
    error: "ENOENT: file not found",
    context: "Could not read the input.",
};
const report = (patch: ToolCall["arguments"] = {}) => fauxToolCall(REPORT, { ...draft, ...patch });
const codemode = (id: string, code: string) => fauxToolCall("codemode", { code }, { id });
const manual: SanitizedFeedbackInput = {
    ...draft,
    sessionId: "1",
    fieldNames: [],
    route: "unknown",
    manual: true,
    verifiedCall: false,
};
const allow = async () => true;
const day = 86_400_000;

function newData() {
    return mkdtempSync(join(root, "feedback-"));
}

async function fixture(t: TestContext) {
    const scripts = new Map<string, ToolCall[]>();
    const prompts = new Map<string, string>();
    const dir = newData();
    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request);
            const key = text.replace(/^\[from: [^\]]+\] /, "");
            const calls = role === "user" ? scripts.get(key) : undefined;

            if (calls === undefined) {
                return fauxAssistantMessage("done");
            }

            prompts.set(
                key,
                JSON.stringify(request.messages.filter(({ role }) => role === "system")),
            );

            return fauxAssistantMessage(calls, { stopReason: "toolUse" });
        }),
        dir,
    );

    t.after(() => app.close());

    return {
        app,
        dir,
        prompts,
        scripts,
        store: feedbackStore(dir),
        async run(id: ConversationId, key: string, ...calls: ToolCall[]) {
            scripts.set(key, calls);
            await say(app, id, key);
        },
    };
}

after(cleanUp);

async function results(app: App, id: ConversationId, name: string) {
    const { entries } = await (await app.conversation(id)).context(context);

    return entries.flatMap((entry) => {
        const message = entry.model?.[0];

        return entry.conversationId === id &&
            entry.kind === "pi.tool-result" &&
            message?.role === "toolResult" &&
            message.toolName === name
            ? [message]
            : [];
    });
}

async function rejected(app: App, id: ConversationId, reason: string) {
    const result = (await results(app, id, REPORT)).at(-1);

    assert.equal(result?.isError, true);
    assert.equal(
        result.content.filter((item) => item.type === "text").at(-1)?.text,
        `<harness>\n[error] ${reason}\n</harness>`,
    );
}

test("real direct reports link settled calls, enrich one ID, and keep two manual reports independent", async (t) => {
    const f = await fixture(t);
    const id = await newSession(f.app);

    await loadTools(f.app, id, REPORT, "read");
    await f.run(id, "direct-fail", readFailure("call_rf1|fc_direct"));
    assert.equal((await results(f.app, id, "read")).at(-1)?.isError, true);
    await f.run(
        id,
        "attach direct failure",
        report({
            attachRecentFailure: true,
            route: "codemode",
            fieldNames: ["path", "opaque-fixture"],
        }),
    );
    assert.match(f.prompts.get("attach direct failure")!, /Redact secrets BEFORE calling/);
    const [before] = f.store.read().reports;

    assert.equal(before?.callId, "call_rf1|fc_direct");
    assert.equal(before.route, "direct");
    assert.deepEqual(before.fieldNames, ["path"]);
    await f.run(
        id,
        "enrich direct failure",
        report({ callId: "call_rf1|fc_direct", context: "Confirmed twice." }),
    );
    await f.run(id, "manual reports", report(), report());
    const { reports } = f.store.read();
    const attached = reports.find(({ id }) => id === before.id)!;

    assert.equal(reports.length, 3);
    assert.deepEqual(
        attached.updates.map(({ context }) => context),
        ["Confirmed twice."],
    );
    const manuals = reports.filter(({ manual }) => manual);

    assert.equal(manuals.length, 2);
    assert.notEqual(manuals[0]!.id, manuals[1]!.id);
    assert.ok(manuals.every((entry) => !entry.verifiedCall && entry.callId === undefined));
    assert.ok(reports.every(({ sessionLink }) => sessionLink === `/s/${id}`));
});

test("real Codemode verifies live shorthand and later settled receipts without using argument previews", async (t) => {
    const f = await fixture(t);
    const id = await newSession(f.app);

    await (
        await f.app.conversation(id)
    ).configure({ modelTools: [{ name: "codemode" }] } as never, context);
    const failure = `try { await tools.read({path: ${JSON.stringify(missingPath)}}); } catch {}`;
    const nestedReport = (ref: ToolCall["arguments"]) =>
        `await tools.report_feedback(${JSON.stringify({ ...draft, ...ref })});`;

    await f.run(
        id,
        "nested-fail",
        codemode("call_rf1|fc_code", `${failure}\n${nestedReport({ callId: "c1" })}`),
    );
    assert.match(f.prompts.get("nested-fail")!, /Redact secrets BEFORE calling/);
    const [before] = f.store.read().reports;

    assert.equal(before?.callId, "call_rf1|fc_code/c1");
    assert.equal(before.route, "codemode");
    assert.deepEqual(before.fieldNames, ["path"]);
    await f.run(
        id,
        "enrich nested failure",
        codemode("rf1-enrich", nestedReport({ callId: "call_rf1|fc_code/c1" })),
    );
    const [after] = f.store.read().reports;

    assert.equal(after?.id, before.id);
    assert.equal(after.updates.length, 1);
    assert.deepEqual(after.updates[0]!.fieldNames, []);
    assert.doesNotMatch(
        readFileSync(join(f.dir, "feedback", "reports.json"), "utf8"),
        /rf1-absent-fixture/,
    );
    await f.run(
        id,
        "attach live sibling",
        codemode("rf1-live", `${failure}\n${nestedReport({ attachRecentFailure: true })}`),
    );
    assert.ok(f.store.read().reports.some(({ callId }) => callId === "rf1-live/c1"));
    await f.run(id, "another nested failure", codemode("rf1-settled", failure));
    await f.run(
        id,
        "attach settled failure",
        codemode("rf1-later", nestedReport({ attachRecentFailure: true })),
    );
    assert.ok(f.store.read().reports.some(({ callId }) => callId === "rf1-settled/c1"));
    await f.run(
        id,
        "attach after discovery gap",
        codemode(
            "rf1-gap",
            `await searchTools("read");\n${failure}\n${nestedReport({ attachRecentFailure: true })}`,
        ),
    );
    assert.ok(f.store.read().reports.some(({ callId }) => callId === "rf1-gap/c2"));
});

test("unknown, mismatched, cross-session and inherited IDs fail with the same diagnostic", async (t) => {
    const f = await fixture(t);
    const source = await newSession(f.app);
    const other = await newSession(f.app);

    await loadTools(f.app, source, "read", REPORT);
    await loadTools(f.app, other, REPORT);
    await f.run(source, "original", readFailure("rf1-origin"));
    const ancestor = await f.app.conversation(source);
    const { entries } = await ancestor.context(context);
    const { id: fork } = await f.app.commands.fork(source, owner(f.app), {
        entryId: entries.at(-1)!.id,
    });
    const visible = await (await f.app.conversation(fork)).entries({}, 40, undefined, context);

    assert.ok(
        visible.items.some(
            (entry) => entry.conversationId === source && entry.kind === "pi.tool-result",
        ),
    );

    for (const [id, args] of [
        [source, { callId: "rf1-missing" }],
        [source, { callId: "rf1-origin", tool: "write" }],
        [other, { callId: "rf1-origin" }],
        [fork, { callId: "rf1-origin" }],
    ] as const) {
        await f.run(id, "invalid-reference", report(args));
        await rejected(f.app, id, REFERENCE_ERROR);
    }

    await f.run(other, "invalid-session", report({ sessionId: String(source) }));
    await rejected(f.app, other, "sessionId does not match the current session.");
    await f.run(
        source,
        "invalid-options",
        report({ callId: "rf1-origin", attachRecentFailure: true }),
    );
    await rejected(f.app, source, "Pass callId or attachRecentFailure, not both.");
    await f.run(
        source,
        "two failures",
        readFailure("rf1-ambiguous-a"),
        readFailure("rf1-ambiguous-b"),
    );
    await f.run(source, "ambiguous", report({ attachRecentFailure: true }));
    await rejected(
        f.app,
        source,
        "Multiple recent failed calls found for this tool (rf1-ambiguous-a, rf1-ambiguous-b). Pass the exact callId, or omit attachRecentFailure for a manual report.",
    );
    assert.deepEqual(f.store.read().reports, []);
});

async function submitAs(
    app: App,
    id: ConversationId,
    user: ReturnType<typeof owner>,
    text: string,
    requestId: string,
) {
    const { submissionId } = await app.commands.submit(id, user, { text, requestId });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

test("guest-visible, guest-authored, routine and subagent turns cannot write", async (t) => {
    const f = await fixture(t);
    const id = await newSession(f.app);
    const shared = await newSession(f.app);
    const guest = f.app.config.addUser("Guest", "guest", [String(shared)]).user;

    await loadTools(f.app, id, REPORT, "subagent");
    await loadTools(f.app, shared, REPORT);
    assert.equal(f.app.canSee(guest, shared), true);
    await f.run(shared, "shared-owner", report());
    await rejected(f.app, shared, TURN_ERROR);
    f.scripts.set("shared-guest", [report()]);
    await submitAs(f.app, shared, guest, "shared-guest", "guest-fixture");
    await rejected(f.app, shared, TURN_ERROR);
    f.scripts.set("routine input", [report()]);
    await submitAs(f.app, id, owner(f.app), "routine input", "schedule-123-fixture");
    await rejected(f.app, id, TURN_ERROR);
    f.scripts.set("child fixture", [report()]);
    await f.run(
        id,
        "spawn child",
        fauxToolCall("subagent", {
            action: "spawn",
            name: "rf1-witness",
            message: "child fixture",
            tools: [REPORT],
        }),
    );
    const spawn = (await results(f.app, id, "subagent")).at(-1);
    const childId = (spawn?.details as { conversationId?: ConversationId } | undefined)
        ?.conversationId;

    assert.ok(childId, JSON.stringify(spawn?.content));
    assert.equal(f.app.parentOf(childId), id);
    await (await f.app.conversation(childId)).waitForIdle(context);
    await rejected(f.app, childId, TURN_ERROR);
    assert.deepEqual(f.store.read().reports, []);
});

async function reportsUrl(t: TestContext, app: App) {
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer((req, res) => void handle(req, res));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/nadi-feedback/reports`;
}

const cases = [
    {
        tool: "bot_delegate",
        route: "direct",
        error: "[error] Give a brief to start or an ID to check, not both.",
    },
    {
        tool: "eval_draft",
        route: "codemode",
        error: "Error: Evals tools require a direct message from the owner.",
    },
    {
        tool: "eval_draft",
        route: "direct",
        error: "[error] Invalid/duplicate fields in nadi-eval JSON",
    },
];

test("owner GET exposes only the saved, redacted fixtures and is private/no-store", async (t) => {
    const f = await fixture(t);
    const id = await newSession(f.app);
    const url = await reportsUrl(t, f.app);
    const { token } = f.app.config.addUser("Guest", "guest", [String(await newSession(f.app))]);

    assert.equal(
        f.app.loader.list().find(({ file }) => file === "nadi-feedback.ts")?.enabled,
        true,
    );

    await loadTools(f.app, id, REPORT);
    await f.run(
        id,
        "synthetic fixtures",
        ...cases.map((args) =>
            report({ ...args, context: "Synthetic fixture.\nCookie: fixtureA=one; fixtureB=two" }),
        ),
    );
    const ownerHeaders = { Authorization: `Bearer ${f.app.config.ownerToken}` };
    const ownerResponse = await fetch(url, { headers: { ...ownerHeaders, "X-Pocket": "1" } });

    assert.equal(ownerResponse.status, 200);
    assert.equal(ownerResponse.headers.get("cache-control"), "no-store");
    const view = (await ownerResponse.json()) as ReturnType<typeof f.store.read>;

    assert.deepEqual(
        view.reports.map(({ tool, route, error }) => ({ tool, route, error })),
        cases,
    );
    assert.ok(
        view.reports.every(
            ({ classification, context, callId }) =>
                classification.status === "pending" &&
                context === "Synthetic fixture.\nCookie: [REDACTED]" &&
                callId === undefined,
        ),
    );
    assert.deepEqual(Object.keys(view).sort(), [
        "maxBytes",
        "maxReports",
        "reports",
        "retentionDays",
        "stats",
    ]);
    assert.equal(
        (await fetch(url, { headers: { "X-Pocket": "1", Authorization: `Bearer ${token}` } }))
            .status,
        404,
    );
    assert.equal((await fetch(url, { headers: ownerHeaders })).status, 403);
    const bytes = readFileSync(join(f.dir, "feedback", "reports.json"), "utf8");

    assert.doesNotMatch(bytes, /fixtureA|fixtureB/);
    t.diagnostic(`Saved RF1 example: ${JSON.stringify(JSON.parse(bytes).reports[0])}`);
    await f.run(
        id,
        "unsafe sanitizer residual",
        report({ error: "-----BEGIN PRIVATE  KEY-----\nsynthetic material" }),
    );
    await rejected(f.app, id, "Feedback sanitization failed; report was not saved.");
    assert.equal(readFileSync(join(f.dir, "feedback", "reports.json"), "utf8"), bytes);
});

test("queue is shared across store instances and rechecks a waiting writer before writing", async () => {
    const dir = newData();
    const first = feedbackStore(dir);
    const second = feedbackStore(dir);
    const gate = Promise.withResolvers<boolean>();
    const entered = Promise.withResolvers<void>();
    let active = true;
    let secondEntered = false;
    const a = first.save(manual, () => {
        entered.resolve();

        return gate.promise;
    });

    await entered.promise;
    const b = second.save({ ...manual, context: "second one" }, async () => {
        secondEntered = true;

        return true;
    });
    const denied = assert.rejects(
        second.save(manual, async () => active),
        { message: TURN_ERROR },
    );

    await Promise.resolve();
    assert.equal(secondEntered, false, "the second instance must wait for the first writer");
    active = false;
    gate.resolve(true);
    await Promise.all([a, b, denied]);
    assert.deepEqual(
        first.read().reports.map(({ context }) => context),
        [manual.context, "second one"],
    );
    assertPrivateMode(join(dir, "feedback"), 0o700);
    assertPrivateMode(join(dir, "feedback", "reports.json"), 0o600);
});

test("expiry renews on enrichment, counts on read/write, caps oldest, and records omitted updates", async () => {
    const dir = newData();
    let now = 0;
    const store = feedbackStore(dir, { now: () => now, maxReports: 2, maxBytes: 2500 });
    const linked = {
        ...manual,
        manual: false,
        verifiedCall: true,
        route: "direct",
        callId: "fixture-1",
    } as const;
    const a = await store.save(linked, allow);

    await store.save(manual, allow);
    now = 29 * day;

    for (let n = 0; n < 11; n++) {
        assert.equal((await store.save({ ...linked, context: `Update ${n}` }, allow)).id, a.id);
    }

    now = 30 * day;
    const [kept] = store.read().reports;

    assert.equal(kept?.updates.length, 10);
    assert.equal(kept.updates[0]?.context, "Update 1");
    assert.equal(kept.updatedAt, 29 * day);
    assert.deepEqual(store.read().stats, { prunedExpired: 1, droppedByCap: 0, omittedUpdates: 1 });
    const b = await store.save(manual, allow);
    const c = await store.save({ ...manual, error: "🧪".repeat(400) }, allow);
    const path = join(dir, "feedback", "reports.json");
    const bytes = readFileSync(path, "utf8");

    assert.ok(Buffer.byteLength(bytes) <= 2500);
    assert.deepEqual(
        store.read().reports.map(({ id }) => id),
        [b.id, c.id],
    );
    assert.deepEqual(store.read().stats, { prunedExpired: 1, droppedByCap: 1, omittedUpdates: 1 });
    await assert.rejects(
        store.save({ ...manual, error: "a".repeat(3000) }, allow),
        /exceeds the store limit/,
    );
    assert.equal(readFileSync(path, "utf8"), bytes);
    const countOnly = feedbackStore(newData(), { maxReports: 1 });

    await countOnly.save(manual, allow);
    const newest = await countOnly.save(manual, allow);

    assert.deepEqual(
        countOnly.read().reports.map(({ id }) => id),
        [newest.id],
    );
    assert.equal(countOnly.read().stats.droppedByCap, 1);
});

test("corrupt ledgers and symlinked reports are never replaced", async () => {
    const dir = newData();
    const store = feedbackStore(dir);
    const path = join(dir, "feedback", "reports.json");
    const bad = '{"version":1,"reports":[{"id":"fixture"}]}';

    mkdirSync(join(dir, "feedback"), { mode: 0o700 });
    writeFileSync(path, bad, { mode: 0o600 });
    await assert.rejects(store.save(manual, allow), {
        message: "Feedback store is unreadable or corrupt; report was not saved.",
    });
    assert.throws(() => store.read(), /unreadable or corrupt/);
    assert.equal(readFileSync(path, "utf8"), bad);
    const other = newData();
    const linked = feedbackStore(other);

    mkdirSync(join(other, "feedback"), { mode: 0o700 });
    symlinkSync(path, join(other, "feedback", "reports.json"));
    await assert.rejects(linked.save(manual, allow), /unreadable or corrupt/);
    assert.equal(readFileSync(path, "utf8"), bad);
});

test("only sanitized evidence reaches a classifier; pending is saved before classifier completion", async () => {
    const dir = newData();
    const start = Promise.withResolvers<SanitizedFeedbackInput>();
    const verdict = Promise.withResolvers<{ verdict: "corregir"; reason: string }>();
    const store = feedbackStore(dir, {
        classifier: async (input) => {
            start.resolve(input);

            return verdict.promise;
        },
    });
    const raw =
        "ENOENT\nAuthorization: Basic syntheticA\nclient_secret=syntheticB\nBearer " +
        "x".repeat(4500) +
        "\nEND";

    await assert.rejects(
        store.save({ ...manual, error: "password=syntheticBeforeSanitizing" }, allow),
        /unreadable or corrupt/,
    );
    const error = sanitizeFeedbackText(raw, 4000);
    const saving = store.save({ ...manual, error }, allow);

    assert.equal(
        (await start.promise).error,
        "ENOENT\nAuthorization: [REDACTED]\n[REDACTED]\n[REDACTED]\nEND",
    );
    assert.deepEqual(store.read().reports[0]?.classification, { status: "pending" });
    verdict.resolve({ verdict: "corregir", reason: "Actionable. password=syntheticC" });
    await saving;
    assert.deepEqual(store.read().reports[0]?.classification, {
        status: "classified",
        verdict: "corregir",
        reason: "Actionable. [REDACTED]",
    });

    for (const classifier of [
        async () => {
            throw new Error("private fixture failure");
        },
        async () => undefined,
        async () => ({ verdict: "no_corregir" as const, reason: "   " }),
    ]) {
        const failing = feedbackStore(newData(), { classifier });

        await failing.save(manual, allow);
        assert.deepEqual(failing.read().reports[0]?.classification, {
            status: "pending",
            reason: "classifier unavailable",
        });
    }
});

test("redaction removes sensitive pairs, headers, credentials, key material and bidi controls before clipping", () => {
    const cases = [
        "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----",
        "Proxy-Authorization: Basic synthetic plus tail",
        "Set-Cookie: id=synthetic; browser=synthetic",
        "X-Api-Key: synthetic",
        "X-Auth-Token: synthetic",
        'problem: {"password":"synthetic \\" tail"}',
        "https://fixture:synthetic@host.invalid/path?sig=synthetic&mode=ok",
        "sk-proj-synthetic ghp_synthetic github_pat_synthetic xoxb-synthetic npm_synthetic pypi-synthetic",
        "AIza123456789012345678901234 AKIA0123456789ABCDEF eyJexample.payload.sig",
        "Bear\u202eer synthetic",
        "Basic synthetic",
        'api_key="synthetic unterminated value',
    ];

    for (const raw of cases) {
        const clean = sanitizeFeedbackText(raw, 1000);

        assert.match(clean, /\[REDACTED\]/);
        assert.doesNotMatch(clean, /synthetic|tail|AIza|AKIA|eyJ|\u202e/);
    }

    const clipped = sanitizeFeedbackText("row\n".repeat(1200), 1000);

    assert.equal(clipped.length, 1000);
    assert.ok(clipped.endsWith("… [truncated]"));
});

test("candidate review regressions: structured set-cookie arrays and no-tool turn boundaries", async (t) => {
    const seen: SanitizedFeedbackInput[] = [];
    const dir = newData();
    const store = feedbackStore(dir, {
        classifier: async (input) => {
            seen.push(input);

            return { verdict: "no_corregir", reason: "Expected fixture." };
        },
    });
    const rawCookies =
        '{"set-cookie": ["session=cookie-alpha-secret; HttpOnly", "csrf=cookie-beta-secret"], "ok": false}';
    const cleanCookies = sanitizeFeedbackText(rawCookies, 1000);

    assert.match(cleanCookies, /\[REDACTED\]/);
    assert.doesNotMatch(cleanCookies, /cookie-alpha-secret|cookie-beta-secret/);
    await store.save({ ...manual, error: cleanCookies }, allow);
    assert.doesNotMatch(
        readFileSync(join(dir, "feedback", "reports.json"), "utf8"),
        /cookie-alpha-secret|cookie-beta-secret/,
    );
    assert.doesNotMatch(seen[0]?.error ?? "", /cookie-alpha-secret|cookie-beta-secret/);

    // No-tool user turn separates an older failure from attachRecentFailure.
    const f = await fixture(t);
    const id = await newSession(f.app);

    await loadTools(f.app, id, "read", REPORT);
    await f.run(id, "old-fail", readFailure("rf1-stale"));
    await say(f.app, id, "just chatting without tools");
    await f.run(id, "try-stale-attach", report({ attachRecentFailure: true }));
    await rejected(
        f.app,
        id,
        "No recent failed call found for this tool. Pass callId if known, or omit attachRecentFailure for a manual report.",
    );
});

test("candidate review regressions: cancelled Codemode rows and aborted calls never attach", async (t) => {
    const id = 1 as unknown as ConversationId;
    const { prepareFeedback } =
        await import("../../../src/server/nadi/feedback/feedback-verify.ts");
    const fakeEntries = [
        {
            id: 1,
            conversationId: id,
            kind: "pi.assistant",
            model: [
                {
                    role: "assistant",
                    content: [
                        { type: "toolCall", id: "cm-1", name: "codemode", arguments: { code: "" } },
                        { type: "toolCall", id: "ab-1", name: "read", arguments: { path: "x" } },
                    ],
                },
            ],
        },
        {
            id: 2,
            conversationId: id,
            kind: "pi.tool-result",
            model: [
                {
                    role: "toolResult",
                    toolCallId: "cm-1",
                    toolName: "codemode",
                    isError: false,
                    details: {
                        calls: [{ id: 1, name: "read", args: "", status: "cancelled" }],
                    },
                    content: [],
                },
            ],
        },
        {
            id: 3,
            conversationId: id,
            kind: "pi.tool-result",
            data: { diagnostics: [{ code: "aborted", severity: "error", message: "aborted" }] },
            model: [
                {
                    role: "toolResult",
                    toolCallId: "ab-1",
                    toolName: "read",
                    isError: true,
                    content: [],
                },
            ],
        },
    ];
    const fakeHost = { recentConversationEntries: async () => fakeEntries.toReversed() as never };
    const fakeApi = {
        conversationId: id,
        taskId: 999 as never,
        callId: "rf-check",
        getTask: async () => ({ input: { kind: "model" } }),
        agent: async () => ({ tools: [], callable: [], deferred: [] }),
    } as never;

    await assert.rejects(
        prepareFeedback(fakeHost, fakeApi, { ...draft, callId: "cm-1/c1" }, context),
        { message: REFERENCE_ERROR },
    );
    await assert.rejects(
        prepareFeedback(fakeHost, fakeApi, { ...draft, attachRecentFailure: true }, context),
        /No recent failed call found/,
    );

    // Blank optional sessionId/callId normalize to omitted, and retries in the current turn still
    // attach a unique failure from the previous turn.
    const f = await fixture(t);
    const session = await newSession(f.app);

    await loadTools(f.app, session, "read", REPORT);
    await f.run(session, "previous-fail", readFailure("rf1-prev-turn"));
    await f.run(
        session,
        "retry-then-attach",
        report({ sessionId: "999999" }),
        report({ sessionId: "", callId: "", attachRecentFailure: true }),
    );
    const saved = f.store.read().reports;

    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.verifiedCall, true);
    assert.equal(saved[0]?.callId, "rf1-prev-turn");
});

function assertPrivateMode(path: string, mode: number) {
    if (process.platform !== "win32") {
        assert.equal(statSync(path).mode & 0o777, mode);
    }
}

test("Windows reads and writes feedback without Unix mode bits; Linux still requires them", async (t) => {
    const { chmodSync } = await import("node:fs");
    const dir = newData();
    const store = feedbackStore(dir);
    const reports = join(dir, "feedback", "reports.json");
    const native = process.platform;
    const windows = t.mock.property(process, "platform", "win32");

    await store.save(manual, allow);

    if (native !== "win32") {
        chmodSync(reports, 0o644);
    }

    assert.equal(store.read().reports.length, 1);
    windows.mock.restore();

    if (native === "linux") {
        assert.throws(() => store.read(), /unreadable or corrupt/);
        chmodSync(reports, 0o600);
        chmodSync(join(dir, "feedback"), 0o755);
        assert.throws(() => store.read(), /unreadable or corrupt/);
    }
});

test(
    "Windows refuses a linked otherwise valid feedback ledger",
    { skip: process.platform === "win32" },
    async (t) => {
        const dir = newData();
        const other = newData();
        const path = join(dir, "feedback", "reports.json");
        const linked = feedbackStore(other);

        await feedbackStore(dir).save(manual, allow);
        mkdirSync(join(other, "feedback"));
        symlinkSync(path, join(other, "feedback", "reports.json"));
        t.mock.property(process, "platform", "win32");
        assert.throws(() => linked.read(), /unreadable or corrupt/);
    },
);

test("report_feedback allows manual environment/blocker reports with secret redaction", async (t) => {
    const fx = await fixture(t);
    const id = await newSession(fx.app);

    await fx.run(
        id,
        "env blocker",
        report({
            tool: "environment",
            error: "Missing input file; Authorization: Bearer sk-secret-token-12345",
            context: "Unattended run blocked on missing file and broken auth.",
        }),
    );

    const saved = fx.store.read().reports;

    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.tool, "environment");
    assert.equal(saved[0]?.manual, true);
    assert.equal(saved[0]?.verifiedCall, false);
    assert.doesNotMatch(saved[0]!.error, /sk-secret-token/);
    assert.match(
        fx.prompts.get("env blocker") ?? "",
        /environment\/credential\/silent-tool blockers/,
    );
});

test("attachRecentFailure lists up to 5 verified callIds from the newest failing round when ambiguous", async () => {
    const id = 1 as unknown as ConversationId;
    const { prepareFeedback } =
        await import("../../../src/server/nadi/feedback/feedback-verify.ts");
    const calls = Array.from({ length: 7 }, (_, i) => ({
        type: "toolCall" as const,
        id: `call-${i + 1}`,
        name: "read",
        arguments: { path: "x" },
    }));
    const entries = [
        {
            id: 1,
            conversationId: id,
            kind: "pi.assistant",
            model: [{ role: "assistant", content: [calls[0]] }],
        },
        {
            id: 2,
            conversationId: id,
            kind: "pi.tool-result",
            model: [
                {
                    role: "toolResult",
                    toolCallId: "call-1",
                    toolName: "read",
                    isError: true,
                    content: [],
                },
            ],
        },
        {
            id: 3,
            conversationId: id,
            kind: "pi.assistant",
            model: [{ role: "assistant", content: calls.slice(1) }],
        },
        ...calls.slice(1).map((c, idx) => ({
            id: 4 + idx,
            conversationId: id,
            kind: "pi.tool-result",
            model: [
                {
                    role: "toolResult",
                    toolCallId: c.id,
                    toolName: "read",
                    isError: true,
                    content: [],
                },
            ],
        })),
    ];
    const fakeHost = { recentConversationEntries: async () => entries.toReversed() as never };
    const fakeApi = {
        conversationId: id,
        taskId: 999 as never,
        callId: "rf-multi",
        getTask: async () => ({ input: { kind: "model" } }),
        agent: async () => ({ tools: [], callable: [], deferred: [] }),
    } as never;

    await assert.rejects(
        prepareFeedback(fakeHost, fakeApi, { ...draft, attachRecentFailure: true }, context),
        /Multiple recent failed calls found for this tool \(call-2, call-3, call-4, call-5, call-6, \+1 more\)\./,
    );
});
