import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import {
    context,
    lastText,
    newSession,
    owner,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import { navigateOk, real, uiFixture } from "../../ui.ts";

const source = `<input aria-label="Your note" style="display:block;width:180px">
<details><summary>More info</summary>Native details work.</details>
<script>
const input = document.querySelector('input');
const report = () => {
    const box = input.getBoundingClientRect();
    parent.postMessage({
        visValue: input.value,
        visFocused: document.activeElement === input,
        visInput: { x: box.left + box.width / 2, y: box.top + box.height / 2 },
    }, '*');
};
input.addEventListener('input', report);
input.addEventListener('focus', report);
input.addEventListener('blur', report);
window.addEventListener('message', (event) => {
    if (event.source === parent && event.data === 'read-fixture-note') report();
});
const ready = () => requestAnimationFrame(() => requestAnimationFrame(report));
if (document.readyState === 'complete') ready();
else window.addEventListener('load', ready, { once: true });
</script>`;
const open = `A quick example\n\n\`\`\`html\n${source}\n`;
const closed = `${open}\`\`\`\n`;
const settled = `${closed}\nLater prose. See \`notes.md\`.\n\n~~~~html\n<p>Incomplete example</p>\n~~~`;
const changed = closed.replace("More info", "Replacement preview");
const groupRequest = "VIS_GROUP_STREAM: Show the example with `notes.md`";
const privateDraft = `${closed}\nUnposted tool preamble.`;
const closeFirst = Promise.withResolvers<void>();
const appendProse = Promise.withResolvers<void>();
const postChat = Promise.withResolvers<void>();
const postChanged = Promise.withResolvers<void>();
const finishGroupDraft = Promise.withResolvers<void>();
const model = scriptedModel(() => fauxAssistantMessage(settled), { pace: false });
const fallback = model.provider.streamSimple.bind(model.provider);

type FixtureStream = ReturnType<typeof createAssistantMessageEventStream>;

function streamText(stream: FixtureStream, text: string, delta = text) {
    stream.push({
        type: "text_delta",
        contentIndex: 0,
        delta,
        partial: fauxAssistantMessage(text),
    });
}

function finishReply(stream: FixtureStream, text: string) {
    const message = fauxAssistantMessage(text);

    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
}

function privateToolPreamble() {
    const stream = createAssistantMessageEventStream();

    streamText(stream, privateDraft);
    void finishGroupDraft.promise.then(() => {
        const message = fauxAssistantMessage(
            [fauxText(privateDraft), fauxToolCall("read", { path: "missing-vis-fixture.txt" })],
            { stopReason: "toolUse" },
        );

        stream.push({ type: "done", reason: "toolUse", message });
        stream.end(message);
    });

    return stream;
}

function chatReply(replace: boolean) {
    const stream = createAssistantMessageEventStream();

    void (async () => {
        if (replace) {
            streamText(stream, closed);
            await postChanged.promise;
            finishReply(stream, changed);

            return;
        }

        streamText(stream, open);
        await closeFirst.promise;
        streamText(stream, closed, closed.slice(open.length));
        await appendProse.promise;
        streamText(stream, settled, settled.slice(closed.length));
        await postChat.promise;
        finishReply(stream, settled);
    })();

    return stream;
}

model.provider.streamSimple = (m, input, opts) => {
    const { role, text } = lastText(input);

    if (role === "user" && text.includes(groupRequest)) {
        return privateToolPreamble();
    }

    if (text === "Stream the example" || text === "Replace the example") {
        return chatReply(text === "Replace the example");
    }

    return fallback(m, input, opts);
};

const ui = uiFixture({ model, open: { mainBot: true } });
const chat = ".reply";
const groupBot = ".group-message.bot";
const query = (sel: string) => `document.querySelector(${JSON.stringify(sel)})`;
const untilPage = (expression: string, description: string) =>
    until(
        () => ui.inPage<boolean>(`return JSON.stringify(Boolean(${expression}));`),
        description,
        5_000,
    );

async function openChat() {
    const id = await newSession(ui.app);

    await navigateOk(ui.page, `${ui.base}/s/${id}`);
    assert.ok(await ui.page.waitFor({ selector: ".composer textarea" }));

    return id;
}

async function preview(scope: string, label = "More info") {
    const frame = query(`${scope} .html-preview`);

    await untilPage(
        `${frame}?.contentDocument?.querySelector('summary')?.textContent === ${JSON.stringify(label)}`,
        `static preview: ${label}`,
    );
    assert.equal(await ui.page.evaluate(`${query(`${scope} .run-frame`)} === null`), "true");
    assert.equal(await ui.page.evaluate(`${frame}.contentDocument.scripts.length`), "0");
}

async function armRun(scope: string, immediate = false) {
    const frame = query(`${scope} .run-frame`);
    const run = query(`${scope} .rich-run`);

    await ui.page.evaluate(`if (window.visMessageListener) {
            window.removeEventListener('message', window.visMessageListener);
        }
        window.visValue = null;
        window.visFocused = false;
        window.visInput = null;
        window.visSized = false;
        window.visMessageListener = (event) => {
            if (event.source !== ${frame}?.contentWindow) return;
            if (event.data?.type === 'nadi-run-size') window.visSized = true;
            if (typeof event.data?.visValue === 'string') {
                window.visValue = event.data.visValue;
                window.visFocused = event.data.visFocused === true;
                window.visInput = event.data.visInput ?? null;
            }
        };
        window.addEventListener('message', window.visMessageListener);
        if (${immediate}) {
            const mounted = new MutationObserver(() => {
                const button = ${run};
                if (!button) return;
                mounted.disconnect();
                window.visFirstRunWasStatic = !!${query(`${scope} .html-preview`)} && !${frame};
                button.click();
            });
            mounted.observe(document.body, { childList: true, subtree: true });
        } else {
            ${run}.click();
        }`);
}

async function sandboxInputPoint() {
    return ui.inPage<{ x: number; y: number }>(`
        window.visFrame.scrollIntoView({ block: 'center' });
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const box = window.visFrame.getBoundingClientRect();
        return JSON.stringify({
            x: box.x + window.visFrame.clientLeft + window.visInput.x,
            y: box.y + window.visFrame.clientTop + window.visInput.y,
        });
    `);
}

async function runningExample(scope: string) {
    const frame = query(`${scope} .run-frame`);

    await untilPage(`${frame} !== null`, "run frame mounted");
    await ui.page.evaluate(`
        window.visFrame = ${frame};
        window.visFrame.scrollIntoView({ block: 'center' });
    `);
    await untilPage(
        "window.visValue === '' && window.visSized && window.visInput !== null",
        "script ran only after Run",
    );

    return sandboxInputPoint();
}

async function runExample(scope: string) {
    await armRun(scope);

    return runningExample(scope);
}

async function typeInSandbox(text: string) {
    await until(
        async () => {
            if (await ui.inPage<boolean>("return JSON.stringify(window.visFocused === true);")) {
                return true;
            }

            await ui.page.click(await sandboxInputPoint());

            return ui.inPage<boolean>(`
                await new Promise((done) =>
                    requestAnimationFrame(() => requestAnimationFrame(done)),
                );
                return JSON.stringify(window.visFocused === true);
            `);
        },
        "focused input in the sandbox",
        5_000,
    );
    await ui.page.type(undefined, text);
}

async function assertContinuedInput() {
    assert.equal(
        await ui.page.evaluate(`window.visFrame === ${query(`${chat} .run-frame`)}`),
        "true",
    );
    await ui.page.evaluate(`window.visValue = null;
        window.visFrame.contentWindow.postMessage('read-fixture-note', '*');`);
    await untilPage(
        "window.visValue === 'Keep this input'",
        "the running frame still holds the typed value",
    );
}

test(
    "a running chat example retains its DOM node and input through prose and posting",
    real,
    async () => {
        await ui.page.setViewport({ width: 390, height: 844, mobile: true, scale: 1 });
        const answer = say(ui.app, await openChat(), "Stream the example");

        try {
            assert.ok(await ui.page.waitFor({ selector: `${chat} .streaming .rich pre` }));
            assert.equal(
                await ui.page.evaluate(`${query(`${chat} .html-preview`)} === null`),
                "true",
            );
            closeFirst.resolve();
            await preview(chat);
            assert.equal(
                await ui.page.evaluate(`
            ${query(`${chat} .html-preview`)}.contentDocument.querySelector('summary').click();
            ${query(`${chat} .html-preview`)}.contentDocument.querySelector('details').open;
        `),
                "true",
            );
            await runExample(chat);
            await typeInSandbox("Keep this input");
            await untilPage("window.visValue === 'Keep this input'", "typed in the sandbox");
            appendProse.resolve();
            await untilPage(
                `${query(chat)}?.textContent.includes('Later prose.')`,
                "following prose before posting",
            );
            await assertContinuedInput();
            postChat.resolve();
            await answer;
            await untilPage(`${query(`${chat} .streaming`)} === null`, "answer posted");
            await assertContinuedInput();
            assert.equal(
                await ui.page.evaluate(
                    `document.querySelectorAll('${chat} .rich.html pre').length`,
                ),
                "1",
            );
            await ui.page.evaluate(`${query(`${chat} .rich-run`)}.click()`);
            await preview(chat);
            await ui.page.evaluate(
                `${query(`${chat} .rich.html [role=tab]:nth-child(2)`)}.click()`,
            );
            assert.equal(
                await ui.page.evaluate(
                    `${query(`${chat} .rich.html pre`)}.textContent.includes('Your note')`,
                ),
                "true",
            );
        } finally {
            closeFirst.resolve();
            appendProse.resolve();
            postChat.resolve();
            await answer;
        }
    },
);

test(
    "replacement HTML stops the old running frame without starting the replacement",
    real,
    async () => {
        const id = await openChat();

        await armRun(chat, true);
        const answer = say(ui.app, id, "Replace the example");

        try {
            await runningExample(chat);
            assert.equal(await ui.page.evaluate("window.visFirstRunWasStatic"), "true");
            postChanged.resolve();
            await answer;
            await preview(chat, "Replacement preview");
            assert.equal(await ui.page.evaluate("window.visFrame.isConnected"), "false");
        } finally {
            postChanged.resolve();
            await answer;
        }
    },
);

async function groupRoomHasDraft(groupId: string, botId: string) {
    const lineage = await ui.app.groups.lineageSnapshot(groupId);
    const room = lineage?.rooms.find((each) => each.botId === botId)?.room;

    if (room === undefined) {
        return false;
    }

    return ui.app.harness.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, room as ConversationId);

        return (
            live.generation?.message?.content.some(
                (part) => part.type === "text" && part.text === privateDraft,
            ) === true
        );
    }, context);
}

test(
    "Group hides a real private tool preamble, then previews and runs only the posted example",
    real,
    async () => {
        const { app, page } = ui;
        const me = owner(app);
        const bot = await app.bots.create(me, { name: "Visuals", kind: "host", folder: work });
        const main = app.bots.list().find(({ bot }) => bot.main)!;
        const group = await app.groups.create(me, {
            name: "Visual examples",
            members: [bot.bot.id, main.bot.id],
        });

        await page.setViewport({ width: 1280, height: 800, mobile: false, scale: 1 });
        await openChat();
        await page.evaluate(
            `(await import('/sessions/stream/store.js')).openTool('groups', { groupId: ${JSON.stringify(group.id)} });`,
        );
        assert.ok(await page.waitFor({ selector: ".group-compose textarea" }));
        await app.groups.send(me, group.id, { text: groupRequest, mentions: [bot.bot.id] });

        try {
            await until(
                () => groupRoomHasDraft(group.id, bot.bot.id),
                "closed fence in the active private Group room",
            );
            const view = await app.groups.get(me, group.id);

            assert.ok(view.answering);
            assert.doesNotMatch(JSON.stringify(view), /Unposted tool preamble/);
            assert.equal(
                await page.evaluate(`${query(`${groupBot} .html-preview`)} === null`),
                "true",
            );
        } finally {
            finishGroupDraft.resolve();
        }

        await preview(groupBot);
        const posted = await app.groups.get(me, group.id);

        assert.doesNotMatch(JSON.stringify(posted.messages), /Unposted tool preamble/);
        assert.equal(
            await page.evaluate(`${query(`${groupBot} .group-md`)}.hasAttribute('data-md-static')`),
            "true",
        );
        assert.deepEqual(
            await ui.inPage(`
                const code = ${query(`${groupBot} .group-md code`)};
                return JSON.stringify([code.textContent, code.hasAttribute('data-path')]);
            `),
            ["notes.md", false],
        );
        await runExample(groupBot);
        await page.evaluate(`${query(`${groupBot} .rich-run`)}.click()`);
        await preview(groupBot);
    },
);
