// Forks, sending a message again (edited, or to another model), new contexts, and instructions for Pi.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { FauxResponseStep, TranscriptContext } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxText,
    fauxThinking,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
    AgentDoc,
    type ConversationId,
    type EntryRecord,
    InboxDoc,
} from "@earendil-works/pi-durable";
import { ChatDoc, RequestSpeedDoc, SubagentsDoc } from "../../../../src/server/storage/docs.ts";
import { runningBoard, runningNow } from "../../../../src/server/sessions/runs/running.ts";
import { returnFromFork } from "../../../../src/server/sessions/lifecycle/fork-return.ts";
import {
    COLD_RESUME_ENTRY,
    NOTE_ENTRY,
} from "../../../../src/server/sessions/records/entry-format.ts";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

test("conversation inputs go through cold-resume admission", () => {
    const cwd = join(import.meta.dirname, "../../../../src/server");
    const sites: Record<string, string[]> = {};

    for (const path of globSync("**/*.{ts,js}", { cwd })) {
        const source = readFileSync(join(cwd, path), "utf8");

        for (const match of source.matchAll(/(\w+)?\.admit\s*\(/g)) {
            (sites[path] ??= []).push(match[1] ?? "unknown");
        }
    }

    // Count each receiver, including duplicates: a new bypass in a known file must fail too.
    assert.deepEqual(sites, {
        "nadi/context/cold-resume.ts": ["target"], // The shared raw admission.
        // Trial-only child and the reportTarget wrapper.
        "extensions/subagents.ts": ["child", "subagent"],
        // NadiApp.conversation proxies (including #roundConversation) and display-only writes.
        "nadi/bots/coordination/groups.ts": ["conversation"],
        "nadi/bots/coordination/intercom.ts": ["target"],
        "nadi/bots/coordination/delegations.ts": ["chat", "conversation", "source", "this"],
        "sessions/lifecycle/fork-return.ts": ["destination"],
        // admitOwnerBotInput also publishes a reserved profile's first input (no history).
        "sessions/submissions/commands.ts": [...Array(5).fill("conversation"), "destination"],
        "triggers/schedules.ts": ["conversation", "conversation"],
        // Not conversation handles: eval runners, trial budget, classification boundary.
        "extensions/nadi-evals.ts": ["runner", "runner"],
        "extensions/nadi-evals/trial-worker.ts": ["budget"],
        "nadi/function-models/classify.ts": ["boundary"],
    });
});

async function idleChat(t: TestContext, name: string) {
    let now = Date.now();
    const cold = await openApp(scriptedModel(), join(root, name), () => now);

    t.after(() => cold.close());
    const id = await newSession(cold);
    const chat = await cold.conversation(id);

    await cold.setLimits(owner(cold), { coldResumeMinTokens: 1 });
    await say(cold, id, "Pick Friday");
    await chat.waitForIdle(context);
    now += 90 * 60_000;

    return { cold, id, chat };
}

for (const count of [2, 128]) {
    test(`cold history keeps the last exchange behind ${count} script notes`, async (t) => {
        const { cold, id, chat } = await idleChat(t, `notes-${count}`);

        await cold.harness.commit(async (tx) => {
            for (let i = 1; i <= count; i++) {
                await tx.appendEntry(id, {
                    kind: NOTE_ENTRY,
                    data: { name: "Digest", text: "ran", scriptOutput: `Result ${i}.` },
                });
            }
        }, context);
        await say(cold, id, "Confirm");
        const view = await chat.context(context);

        assert.equal(view.head?.kind, COLD_RESUME_ENTRY);
        const history = String(view.messages.find(({ role }) => role === "user")?.content);

        assert.match(history, /Pick Friday[\s\S]*echo: Pick Friday/);
        assert.ok(history.includes(`Result ${count}.`));
    });
}

test("a background completion wakes an idle chat with refreshed context", async (t) => {
    const { cold, id, chat } = await idleChat(t, "background-wake");
    const job = await cold.background.start(id, { command: "echo ready", notify: true });

    await until(async () => {
        const texts = await modelTexts(cold, id);

        return texts.some((text) => text.includes(`Task ${job.id}`)) && !cold.isBusy(id);
    }, "background report delivered");
    const view = await chat.context(context);

    assert.equal(view.head?.kind, COLD_RESUME_ENTRY);
    assert.match(
        String(view.messages.find(({ role }) => role === "user")?.content),
        /echo: Pick Friday/,
    );
});

function recordingColdModel(renewed: TranscriptContext[], file: string) {
    return scriptedModel(
        (request) => {
            const last = lastText(request);

            if (last.role === "user" && last.text === "Correction: Friday") {
                return fauxAssistantMessage(
                    [fauxThinking("private reasoning"), fauxToolCall("read", { path: file })],
                    { stopReason: "toolUse" },
                );
            }

            if (last.text === "Yes, do it") {
                renewed.push(request);

                return fauxAssistantMessage(
                    [fauxToolCall("chat_search", { mode: "search", query: "zebra-quartz" })],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage(
                last.text.startsWith("Propose")
                    ? '<"\\\n'.repeat(3_000) + "Final proposal: Friday"
                    : "Noted",
            );
        },
        { pace: false },
    );
}

function assertColdRequest(request: TranscriptContext, id: ConversationId) {
    assert.ok(getCurrentTools(request.messages).some(({ name }) => name === "chat_search"));
    const dialogue = request.messages.filter(({ role }) => role !== "system");

    assert.deepEqual(
        dialogue.map(({ role }) => role),
        ["user", "user"],
    );
    const [history, fresh] = dialogue;

    assert.match(String(history?.content), new RegExp(`session #${id}\\b`));
    assert.match(
        String(history?.content),
        /Correction: Friday[\s\S]*Propose time[\s\S]*Final proposal: Friday/,
    );
    assert.doesNotMatch(String(history?.content), /zebra-quartz|private reasoning|<"/);
    assert.match(String(history?.content), /role="assistant"[^\n]*entryId="\d+">\n\[…\]/);
    assert.ok(String(history?.content).length < 14_000);
    assert.ok(request.messages[0]?.role === "system");
    assert.equal(fresh?.content, "Yes, do it");
}

async function checkColdContinuity(
    cold: App,
    id: ConversationId,
    renewed: TranscriptContext[],
    advance: () => void,
) {
    const chat = await cold.conversation(id);
    const cut = (await chat.context(context)).head?.id;

    await cold.setLimits(owner(cold), { coldResumeIdleMinutes: 0 });
    advance();
    await say(cold, id, "Keep the existing cut");
    assert.equal((await chat.context(context)).head?.id, cut);

    const forkPoint = (await cold.transcripts.allEntries(id, false)).at(-1)!;
    const { id: fork } = await cold.commands.fork(id, owner(cold), { entryId: forkPoint.id });

    await say(cold, fork, "Yes, do it");
    assert.match(
        String(renewed.at(-1)?.messages.find(({ role }) => role === "user")?.content),
        new RegExp(`session #${fork}\\b`),
    );

    await cold.commands.reset(id, owner(cold), undefined);
    await say(cold, id, "Yes, do it");
    const reset = await chat.context(context);

    assert.equal(reset.head?.kind, "pi.reset");
    assert.doesNotMatch(
        JSON.stringify(reset.messages.find(({ role }) => role === "toolResult")),
        /meant Thursday/,
    );

    await cold.setLimits(owner(cold), { coldResumeIdleMinutes: 90 });
    await cold.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, id)).modelTools = [];
    }, context);
    advance();
    await say(cold, id, "No recall, no cut");
    assert.equal((await chat.context(context)).head?.id, reset.head?.id);
}

test("a cold chat cuts and admits once, even after reopening, and recalls the original", async () => {
    let now = Date.now();

    const advance = () => {
        now += 90 * 60_000;
    };

    const data = join(root, "cold-resume");
    const renewed: TranscriptContext[] = [];
    const file = join(work, "cold-resume-fixture.txt");

    writeFileSync(file, "zebra-quartz raw tool data");
    const faux = recordingColdModel(renewed, file);
    let cold = await openApp(faux, data, () => now);

    try {
        const id = await newSession(cold);

        await say(cold, id, "zebra-quartz originally meant Thursday");
        now += 90 * 60_000;
        await say(cold, id, "Small despite inactivity");
        assert.equal((await (await cold.conversation(id)).context(context)).head, undefined);
        await cold.setLimits(owner(cold), { coldResumeMinTokens: 1 });
        now += 90 * 60_000 - 1;
        await say(cold, id, "Correction: Friday");
        assert.equal((await (await cold.conversation(id)).context(context)).head, undefined);
        await say(cold, id, "Propose time");
        await (await cold.conversation(id)).waitForIdle(context);
        await cold.close();
        now += 90 * 60_000;
        cold = await openApp(faux, data, () => now);
        const chat = await cold.conversation(id);
        const draft = { type: "input", requestId: "cold-reply", content: "Yes, do it" } as const;
        const sent = await chat.submit(draft, context);

        assert.equal((await chat.submit(draft, context)).id, sent.id);
        await sent.wait(context);

        assert.equal(renewed.length, 1);
        assertColdRequest(renewed[0]!, id);
        const view = await chat.context(context);

        assert.equal(view.head?.kind, COLD_RESUME_ENTRY);
        assert.equal(view.entries.filter(({ kind }) => kind === COLD_RESUME_ENTRY).length, 1);
        assert.match(
            JSON.stringify(view.messages.find(({ role }) => role === "toolResult")),
            /zebra-quartz originally meant Thursday/,
        );
        const earlier = await cold.transcripts.history(id, Number(view.head?.head));

        assert.ok(
            earlier.some((entry) => entry.kind === "user" && entry.text === "Correction: Friday"),
        );
        assert.ok(
            earlier.some(
                (entry) =>
                    entry.kind === "toolResult" &&
                    entry.text.includes("zebra-quartz raw tool data"),
            ),
        );

        await checkColdContinuity(cold, id, renewed, advance);
    } finally {
        await cold.close();
    }
});

/** What each model request saw: the model, the system prompt's sections, and the newest message. */
const requests: { model: string; sections: Record<string, string>; text: string }[] = [];

const route: FauxResponseStep = (request, _options, _state, model) => {
    const { role, text } = lastText(request as never);
    // Pi Durable sends the system prompt as positional system messages with sections by name: each one changes the
    // sections it names, and null removes one.
    const sections: Record<string, string> = {};

    for (const message of (
        request as { messages: { role: string; sections?: Record<string, string | null> }[] }
    ).messages) {
        if (message.role !== "system") {
            continue;
        }

        for (const [name, value] of Object.entries(message.sections ?? {})) {
            if (value === null) {
                delete sections[name];
            } else {
                sections[name] = value;
            }
        }
    }

    requests.push({ model: model.id, sections, text });

    if (role === "user" && text.endsWith("list the files")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;

before(async () => {
    app = await openApp(scriptedModel(route));
});

after(async () => {
    await app?.close();
    cleanUp();
});

async function entries(id: ConversationId): Promise<EntryRecord[]> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        256,
        undefined,
        context,
    );

    return [...page.items].reverse();
}

const texts = async (id: ConversationId) => (await modelTexts(app, id)).join("\n");
const ofKind = async (id: ConversationId, kind: string) =>
    (await entries(id)).filter((entry) => entry.kind === kind);

/** A guest with steering rights, signed in as `name`. */
const guest = (name: string, sessions?: string[]) =>
    app.config.addUser(name, "guest", sessions).user;

test("a fork keeps the history through the chosen message, then goes its own way", async () => {
    const id = await newSession(app);

    await say(app, id, "first question");
    await say(app, id, "second question");
    const [firstAnswer, secondAnswer] = await ofKind(id, "pi.assistant");
    const { id: fork } = await app.commands.fork(id, owner(app), {
        entryId: Number(firstAnswer!.id),
    });

    assert.match(await texts(fork), /first question/);
    assert.doesNotMatch(await texts(fork), /second question/);

    await say(app, fork, "a different second question");
    assert.match(await texts(fork), /a different second question/);
    assert.doesNotMatch(
        await texts(id),
        /a different second question/,
        "the original does not change",
    );

    // Inherited messages are the fork's own to load; the original's later ones are not.
    assert.equal(
        (await app.transcripts.fullEntry(fork, Number(firstAnswer!.id)))?.kind,
        "assistant",
    );
    assert.equal(await app.transcripts.fullEntry(fork, Number(secondAnswer!.id)), undefined);

    // A fork of the fork inherits through both.
    const forkAnswer = (await ofKind(fork, "pi.assistant")).at(-1)!;
    const { id: grandchild } = await app.commands.fork(fork, owner(app), {
        entryId: Number(forkAnswer.id),
    });

    assert.equal(
        (await app.transcripts.fullEntry(grandchild, Number(firstAnswer!.id)))?.kind,
        "assistant",
    );
    assert.equal(
        (await app.transcripts.fullEntry(grandchild, Number(forkAnswer.id)))?.kind,
        "assistant",
    );
    assert.equal(await app.transcripts.fullEntry(grandchild, Number(secondAnswer!.id)), undefined);
});

test("a message can be edited and sent again in a fork that ends just before it", async () => {
    const id = await newSession(app);

    await say(app, id, "hello one");
    await say(app, id, "hello two");
    const [, second] = await ofKind(id, "pi.user");
    const { id: fork } = await app.commands.resend(id, owner(app), {
        entryId: Number(second!.id),
        text: "hello TWO, edited",
    });

    await until(
        async () => (await ofKind(fork, "pi.assistant")).length === 2,
        "the edit to be answered",
    );
    const sent = (await ofKind(fork, "pi.user")).map((entry) => JSON.stringify(entry.model));

    assert.equal(sent.length, 2, "the inherited first message and the edit");
    assert.match(sent[0]!, /hello one/);
    assert.match(sent[1]!, /hello TWO, edited/);
});

test("a resend that has not submitted before shutdown is sent once after restart", async () => {
    const data = join(root, "resend-restart");
    const first = await openApp(scriptedModel(route), data);
    const id = await newSession(first);

    await say(first, id, "hello once");
    const message = (await first.transcripts.allEntries(id, false)).find(
        ({ kind }) => kind === "user",
    )!;
    const conversation = first.conversation.bind(first);
    const close = first.harness.close.bind(first.harness);
    const gate = Promise.withResolvers<void>();
    let fork: ConversationId | undefined;

    first.conversation = async (cid) => {
        if (cid !== id && first.sessionMeta(cid)?.forkedFrom?.id === Number(id)) {
            fork = cid;
            await gate.promise;
        }

        return conversation(cid);
    };

    first.harness.close = (ctx) => {
        const closing = close(ctx);

        gate.resolve();

        return closing;
    };

    const edit = {
        entryId: message.id,
        text: "hello again",
        model: { provider: "faux", modelId: "faux-2" },
        speed: "fast",
        attempt: "restart",
    };
    const request = first.commands.resend(id, owner(first), edit);

    // Both immediate and durable send share the destination lookup, before any submission.
    void request.catch(() => {});

    try {
        await until(() => fork !== undefined, "the resend to reach the destination");
    } finally {
        await first.close();
    }

    await assert.rejects(request);
    const second = await openApp(scriptedModel(route), data);

    try {
        await until(
            async () =>
                (await second.transcripts.allEntries(fork!, false)).some(
                    ({ kind }) => kind === "assistant",
                ),
            "the resumed resend's answer",
        );
        const sent = (await second.transcripts.allEntries(fork!, false)).filter(
            ({ kind }) => kind === "user",
        );

        assert.equal(sent.length, 1);
        assert.match(JSON.stringify(sent), /hello again/);
        assert.equal((await second.agentState(fork!))?.model?.modelId, "faux-2");
        assert.equal(
            (await second.harness.snapshot(RequestSpeedDoc, fork!, context))?.speed,
            "fast",
        );
        assert.equal((await second.commands.resend(id, owner(second), edit)).id, fork);
    } finally {
        await second.close();
    }
});

test("return refuses a shared origin before inference and rechecks sharing before writing", async () => {
    const id = await newSession(app);

    await say(app, id, "initial question");
    const answer = (await ofKind(id, "pi.assistant")).at(-1)!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: Number(answer.id) });

    await say(app, fork, "private finding");
    await until(() => !app.isBusy(fork) && !app.isBusy(id), "fork and origin idle");
    const viewer = app.config.addUser("Origin guest", "viewer", [String(id)]).user;
    const calls = requests.length;

    try {
        await assert.rejects(returnFromFork(app, fork, owner(app)), /origin is shared/);
        assert.equal(requests.length, calls);
        assert.deepEqual(await ofKind(id, "pocket.note"), []);
    } finally {
        app.config.removeUser(viewer.id);
    }

    const complete = app.models.completeSimple;
    let joined: string | undefined;

    app.models.completeSimple = (...args) => {
        joined = app.config.addUser("New origin guest", "viewer", [String(id)]).user.id;

        return complete.apply(app.models, args);
    };

    try {
        await assert.rejects(returnFromFork(app, fork, owner(app)), /origin is shared/);
        assert.ok(joined, "sharing changed while the summary was in flight");
        assert.deepEqual(await ofKind(id, "pocket.note"), []);
    } finally {
        app.models.completeSimple = complete;

        if (joined !== undefined) {
            app.config.removeUser(joined);
        }
    }
});

async function summarizePlacedNote(name: string, text: string, newerEntries = 0) {
    const id = await newSession(app);
    const user = owner(app);

    await say(app, id, "Seed a result fork");
    const reply = (await ofKind(id, "pi.assistant")).at(-1)!;
    const { id: fork } = await app.commands.fork(id, user, { entryId: Number(reply.id) });

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(fork, {
            kind: "pocket.note",
            data: { by: "bot", name, text, requestedResult: true },
        });

        for (let i = 0; i < newerEntries; i++) {
            await tx.appendEntry(fork, { kind: "fixture.tool", data: { i } });
        }
    }, context);
    const before = requests.length;

    assert.deepEqual(await returnFromFork(app, fork, user), { id });

    return requests.slice(before).find(({ text }) => text.startsWith("Summarize what this fork"))!
        .text;
}

test("return redacts synthetic tokens in placed result names and text before inference", async () => {
    const prompt = await summarizePlacedNote(
        "Requested result · ghp_SyntheticNameToken",
        "Found a match. Bearer syntheticBodyToken",
    );

    assert.match(prompt, /Requested result · \[REDACTED\]/);
    assert.match(prompt, /Found a match\. \[REDACTED\]/);
    assert.doesNotMatch(prompt, /SyntheticNameToken|syntheticBodyToken/);
});

test("return finds a placed result outside the dialogue tail", async () => {
    const prompt = await summarizePlacedNote("Requested result", "The sample matched.", 80);

    assert.match(prompt, /The sample matched\./);
});

test("an edited message keeps the files attached to the original", async () => {
    const id = await newSession(app);
    const path = join(app.workspace.uploadDirectory(id), "notes.txt");

    writeFileSync(path, "some notes");
    await say(app, id, "read my notes", [
        { path, name: "notes.txt", mime: "text/plain", size: 10 },
    ]);
    const [message] = await ofKind(id, "pi.user");
    const { id: fork } = await app.commands.resend(id, owner(app), {
        entryId: Number(message!.id),
        text: "summarize my notes",
    });

    await until(
        async () => (await ofKind(fork, "pi.assistant")).length === 1,
        "the edit to be answered",
    );
    const [edited] = await ofKind(fork, "pi.user");
    const text = JSON.stringify(edited!.model);

    assert.match(text, /summarize my notes/);
    assert.doesNotMatch(text, /read my notes/);
    assert.ok(text.includes(path), "the attachment list comes along");
});

test("an edit of a message of files alone from before 0.14.0 keeps its files", async () => {
    const id = await newSession(app);

    // What 0.13 stored: the heading without the blank line before it.
    await say(
        app,
        id,
        "Attached files (saved on the server):\n- /tmp/x/a.txt (a.txt, text/plain, 3 bytes)",
    );
    const [message] = await ofKind(id, "pi.user");
    const { id: fork } = await app.commands.resend(id, owner(app), {
        entryId: Number(message!.id),
        text: "summarize it",
    });

    await until(
        async () => (await ofKind(fork, "pi.assistant")).length === 1,
        "the edit to be answered",
    );
    const [edited] = await ofKind(fork, "pi.user");

    assert.ok(JSON.stringify(edited!.model).includes("/tmp/x/a.txt"), "the files come along");
});

test("sending a message again to another model forks before it and switches the fork's model", async () => {
    const id = await newSession(app);

    await say(app, id, "which model are you");
    const [message] = await ofKind(id, "pi.user");
    const before = requests.length;
    const { id: fork } = await app.commands.resend(id, owner(app), {
        entryId: Number(message!.id),
        model: { provider: "faux", modelId: "faux-2" },
    });
    const agent = await app.agentState(fork);

    assert.deepEqual(agent?.model, { provider: "faux", modelId: "faux-2" });
    await until(
        () =>
            requests
                .slice(before)
                .some(
                    (each) => each.model === "faux-2" && each.text.endsWith("which model are you"),
                ),
        "the other model to answer",
    );
    assert.equal(
        (await app.agentState(id))?.model?.modelId,
        "faux-1",
        "the original keeps its model",
    );
});

test("a message sent again with the same model takes the model the session runs on now", async () => {
    const id = await newSession(app);

    await say(app, id, "first, on the old model");
    await say(app, id, "which model are you");
    const [, message] = await ofKind(id, "pi.user");

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-2" },
    });
    const before = requests.length;
    const { id: fork } = await app.commands.resend(id, owner(app), {
        entryId: Number(message!.id),
    });

    assert.equal((await app.agentState(fork))?.model?.modelId, "faux-2");
    await until(
        () =>
            requests
                .slice(before)
                .some(
                    (each) => each.model === "faux-2" && each.text.endsWith("which model are you"),
                ),
        "the current model to answer the message again",
    );
    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
});

test("forks need a steering person with access to every session, and an existing message", async () => {
    const id = await newSession(app);

    await say(app, id, "something to fork");
    const [answer] = await ofKind(id, "pi.assistant");
    const viewer = app.config.addUser("Vera", "viewer").user;

    await assert.rejects(app.commands.fork(id, viewer, { entryId: Number(answer!.id) }), {
        status: 403,
    });
    await assert.rejects(
        app.commands.fork(id, guest("Scoped", [String(id)]), { entryId: Number(answer!.id) }),
        { status: 403 },
    );
    await say(app, id, "list the files");
    const calling = (await ofKind(id, "pi.assistant")).find((entry) =>
        JSON.stringify(entry.model).includes('"toolUse"'),
    )!;

    await assert.rejects(
        app.commands.fork(id, owner(app), { entryId: Number(calling.id) }),
        { status: 400 },
        "its tool calls would have no results",
    );
});

test("a new context hides earlier messages from Pi but keeps them for people, with an optional handoff note", async () => {
    const id = await newSession(app);

    await say(app, id, "remember the word apricot");
    await app.commands.reset(id, owner(app), "We were talking about fruit.");
    await say(app, id, "what now");
    const said = await texts(id);

    assert.doesNotMatch(said, /apricot/);
    assert.match(said, /We were talking about fruit\./);
    assert.equal((await ofKind(id, "pi.user")).length, 2, "the transcript keeps everything");
});

test("instructions for Pi go into every request of a session and can be cleared", async () => {
    const id = await newSession(app);

    await app.commands.setInstructions(id, owner(app), "Always answer in French.");
    assert.equal((await app.agentState(id))?.instructions, "Always answer in French.");
    // With several people on the server, messages start with who sent them: match the end.
    const sentWith = (text: string) => requests.findLast((each) => each.text.endsWith(text));

    await say(app, id, "asked under the rules");
    assert.match(
        sentWith("asked under the rules")!.sections.instructions ?? "",
        /Always answer in French\./,
    );
    await app.commands.setInstructions(id, owner(app), "  ");
    assert.equal((await app.agentState(id))?.instructions, undefined);
    await say(app, id, "asked after clearing them");
    assert.equal(sentWith("asked after clearing them")!.sections.instructions, undefined);
});

test("a session exports as Markdown with its whole history, inherited messages included", async () => {
    const id = await newSession(app);

    await say(app, id, "the first word");
    await app.commands.reset(id, owner(app), undefined);
    await say(app, id, "after the reset");
    const [, answer] = await ofKind(id, "pi.assistant");
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: Number(answer!.id) });
    const { markdown } = await app.transcripts.exportMarkdown(fork, owner(app));

    assert.match(
        markdown,
        new RegExp(
            `\\*\\*${owner(app).name}\\*\\*\\n\\nthe first word[\\s\\S]*_New context\\._[\\s\\S]*after the reset`,
        ),
    );
    const viewer = app.config.addUser("Scoped viewer", "viewer", [String(id)]).user;

    await assert.rejects(app.transcripts.exportMarkdown(fork, viewer), { status: 404 });
});

test("the folder picker makes a new folder, nested ones too, for people who may browse folders", async () => {
    const { existsSync, statSync } = await import("node:fs");
    const { root } = await import("../../../helpers.ts");
    const made = join(root, "picked", "new app");

    assert.equal(app.workspace.makeFolder(owner(app), made), made);
    assert.ok(statSync(made).isDirectory());
    assert.throws(
        () => app.workspace.makeFolder(app.config.addUser("Vic", "viewer").user, join(root, "v")),
        { status: 403 },
    );
    assert.throws(() => app.workspace.makeFolder(guest("Scoped Sam", ["1"]), join(root, "s")), {
        status: 403,
    });
    assert.ok(!existsSync(join(root, "v")) && !existsSync(join(root, "s")));
});

test("titles require an explicit model; clearing it leaves titles and manual controls intact", async () => {
    const naming = await openApp(
        scriptedModel((request) =>
            fauxAssistantMessage(
                lastText(request).text.includes("Name the main task")
                    ? "🟢 Name A Synthetic Session"
                    : "A regular answer.",
            ),
        ),
        join(root, "title-model-settings"),
    );

    try {
        const user = owner(naming);
        const id = await newSession(naming);

        assert.equal((await naming.hello(user)).server.titleModel, null);
        await say(naming, id, "No title model has been selected.");
        await until(() => naming.sessionMeta(id)?.autoTitle === "attempted", "off answer consumed");
        await assert.rejects(naming.titles.name(id), /Choose a title model/);
        await naming.setTitleModel(user, "faux/faux-2");
        assert.equal((await naming.hello(user)).server.titleModel, "faux/faux-2");
        assert.equal(await naming.titles.name(id), "🟢 Name A Synthetic Session");
        await naming.setTitleModel(user, null);
        assert.equal((await naming.hello(user)).server.titleModel, null);
        assert.equal(naming.sessionMeta(id)?.title, "🟢 Name A Synthetic Session");
        assert.equal(await naming.titles.name(id, "close"), "✅ Name A Synthetic Session");
        await naming.commands.updateSession(id, user, { title: "Manual name" });
        assert.equal(naming.sessionMeta(id)?.title, "Manual name");
        await assert.rejects(naming.titles.name(id), /Choose a title model/);
    } finally {
        await naming.close();
    }
});

test("title opt-in does not recover answers from when naming was off", async (t) => {
    const named: string[] = [];
    const model = scriptedModel((request) => {
        const { text } = lastText(request);

        if (text.startsWith("Name the main task")) {
            named.push(text);

            return fauxAssistantMessage("🟢 Recover A Synthetic Title");
        }

        return fauxAssistantMessage("A complete synthetic answer.");
    });
    const data = join(root, "title-model-recovery");
    const first = await openApp(model, data);

    t.after(() => first.close());
    const manual = await newSession(first);
    const off = await newSession(first);

    await first.commands.updateSession(manual, owner(first), { title: "My manual title" });
    await say(first, manual, "Manual control stays unchanged.");
    await say(first, off, "This synthetic answer finished with naming off.");
    // Opt in as soon as the answer settles, not after waiting for the deferred background callback.
    await first.setTitleModel(owner(first), "faux/faux-2");
    assert.equal(first.sessionMeta(off)?.autoTitle, "attempted");
    assert.deepEqual(named, []);
    const interrupted = await newSession(first);
    const listener = t.mock.method(first.titles, "settled", () => {});

    // Persist the enabled answer but simulate losing its observer callback before the task was enqueued.
    await say(first, interrupted, "This synthetic answer finished with naming enabled.");
    assert.equal(first.sessionMeta(interrupted)?.autoTitle, "seeded");
    listener.mock.restore();
    await first.close();
    const reopened = await openApp(model, data);

    t.after(() => reopened.close());
    await until(
        () => reopened.sessionMeta(interrupted)?.title === "🟢 Recover A Synthetic Title",
        "enabled naming recovered",
    );
    assert.equal(reopened.sessionMeta(off)?.autoTitle, "attempted");
    assert.equal(reopened.sessionMeta(manual)?.title, "My manual title");
    assert.equal(reopened.sessionMeta(manual)?.autoTitle, "manual");
    assert.equal(named.length, 1);
    assert.match(named[0]!, /finished with naming enabled/);
});

test("Scratch forks only the settled turn of a busy origin and discard leaves it untouched", async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const file = join(root, "scratch-read.txt");

    writeFileSync(file, "Scratch read fixture");
    const copy = await openApp(
        scriptedModel(async (request) => {
            const { text } = lastText(request as never);

            if (text === "busy main turn") {
                entered.resolve();
                await release.promise;
            }

            if (text === "read the fixture") {
                return fauxAssistantMessage([fauxToolCall("read", { path: file })], {
                    stopReason: "toolUse",
                });
            }

            const answer =
                text === "recall the word" && JSON.stringify(request).includes("word: amber")
                    ? "The word was amber"
                    : text;

            return fauxAssistantMessage([fauxText(answer)]);
        }),
        join(root, "scratch-busy"),
    );

    t.after(async () => {
        release.resolve();
        await copy.close();
    });
    const main = await newSession(copy);
    const user = owner(copy);

    await assert.rejects(copy.scratch.open(main, user), { status: 409 });
    await say(copy, main, "word: amber");
    const running = say(copy, main, "busy main turn");

    await entered.promise;
    const original = async () => ({
        transcript: await modelTexts(copy, main),
        inbox: await copy.harness.snapshot(InboxDoc, main, context),
        chat: await copy.harness.snapshot(ChatDoc, main, context),
    });
    const before = await original();
    const scratch = await copy.scratch.open(main, user);

    await assert.rejects(copy.scratch.open(scratch, user), { status: 409 });
    await say(copy, scratch, "recall the word");
    assert.match((await modelTexts(copy, scratch)).join("\n"), /The word was amber/);
    assert.doesNotMatch((await modelTexts(copy, scratch)).join("\n"), /busy main turn/);
    assert.equal(copy.isBusy(main), true);
    assert.ok(!copy.sessions(user).some(({ id }) => id === Number(scratch)));
    const lineage = await copy.sessionLineage(main, user);

    assert.equal(lineage.counts.forks, 0);
    assert.deepEqual(lineage.root.children, []);
    await say(copy, scratch, "read the fixture");
    assert.match((await modelTexts(copy, scratch)).slice(-2).join("\n"), /Scratch read fixture/);
    const status = await copy.scratch.status(scratch, user);

    assert.ok("effects" in status && status.effects === false);
    await copy.scratch.discard(scratch, user);
    assert.equal(copy.sessionMeta(scratch)?.scratch?.ended, "discarded");
    assert.equal(copy.canSee(user, scratch), false);
    await assert.rejects(
        copy.commands.submit(scratch, user, { text: "late input", requestId: "late" }),
        { status: 404 },
    );
    assert.deepEqual(await original(), before);
    release.resolve();
    await running;
    assert.equal((await modelTexts(copy, main)).length, before.transcript.length + 1);
});

test("Scratch cannot Return or Discard with a working helper or a waiting report", async (t) => {
    const release = Promise.withResolvers<void>();
    const app = await openApp(
        scriptedModel(async (request) => {
            const { text } = lastText(request as never);

            if (text === "start helper") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("team", {
                            action: "start",
                            mode: "quick",
                            name: "helper",
                            message: "helper task",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (text === "helper task") {
                await release.promise;
            }

            return fauxAssistantMessage([fauxText("done")]);
        }),
        join(root, "scratch-helper"),
    );

    t.after(async () => {
        release.resolve();
        await app.close();
    });
    const user = owner(app);
    const main = await newSession(app);

    await say(app, main, "settled main turn");
    const scratch = await app.scratch.open(main, user);

    await loadTools(app, scratch, "team");
    await say(app, scratch, "start helper");
    const child = (await app.harness.snapshot(SubagentsDoc, scratch, context))!.agents.helper!
        .conversationId;

    await until(() => app.isBusy(child), "helper is working");
    const wait = { status: 409, message: "Wait for Scratch helpers and their reports." };

    const refusesEnd = async () => {
        await assert.rejects(returnFromFork(app, scratch, user), wait);
        await assert.rejects(app.scratch.discard(scratch, user), wait);
    };

    await refusesEnd();
    assert.equal(app.canSee(user, child), true, "the owner can still open the helper");
    assert.ok(!(await runningNow(app, user)).some(({ id }) => id === Number(scratch)));
    assert.ok(!(await runningBoard(app, user)).sessions.some(({ id }) => id === Number(scratch)));
    assert.ok(!app.subagents(user).some(({ id }) => id === Number(scratch)));

    release.resolve();
    await until(
        async () => {
            const state = await app.harness.snapshot(SubagentsDoc, scratch, context);

            return state?.batches === 1 && state.sending === undefined && !app.isBusy(scratch);
        },
        "the real helper report has arrived",
        10_000,
    );
    assert.equal(app.isBusy(child), false);

    // Model a report still in the durable outbox, without relying on the courier's timing.
    await app.harness.commit(async (tx) => {
        (await tx.doc(SubagentsDoc, scratch)).outbox = [{ name: "helper", text: "Waiting report" }];
    }, context);
    await refusesEnd();
    assert.equal(app.sessionMeta(scratch)?.scratch?.ended, undefined);

    await app.harness.commit(async (tx) => {
        delete (await tx.doc(SubagentsDoc, scratch)).outbox;
    }, context);
    assert.deepEqual(await returnFromFork(app, scratch, user), { id: main });
});

test("Scratch Return needs a finished answer of its own", async (t) => {
    const app = await openApp(
        scriptedModel((request) =>
            lastText(request as never).text === "fail here"
                ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "Model boom" })
                : fauxAssistantMessage([fauxText("done")]),
        ),
        join(root, "scratch-unfinished"),
    );

    t.after(() => app.close());
    const user = owner(app);
    const main = await newSession(app);

    await say(app, main, "settled main turn");
    const scratch = await app.scratch.open(main, user);

    await say(app, scratch, "fail here");
    await assert.rejects(returnFromFork(app, scratch, user), {
        status: 409,
        message: /finished answer/,
    });
});
