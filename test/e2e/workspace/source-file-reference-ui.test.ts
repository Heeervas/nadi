import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ConversationId } from "@earendil-works/pi-durable";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { GroupsDoc } from "../../../src/server/nadi/bots/coordination/groups.ts";
import { context, lastText, owner, say, scriptedModel, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";

const folder = "reports";
const file = "Área (check).md";
const relative = `${folder}/${file}`;
const legacy = `${folder}/neighbor.txt`;
const encoded = encodeURIComponent(relative).replaceAll("(", "%28").replaceAll(")", "%29");
const callerRoot = join(work, "file-reference-caller");
const workerRoot = join(work, "file-reference-worker");
const outsideRoot = join(work, "file-reference-outside");
const outsideFile = join(outsideRoot, "preview.html");
const text = (value: string) => fauxAssistantMessage([fauxText(value)]);
let workerId: ConversationId;
let taskEnvelope = "";
let relayEnvelope = "";

function fileReply(input: string) {
    if (input === "Delegate the report") {
        return fauxAssistantMessage(
            [
                fauxToolCall("bot_delegate", {
                    profile: "File Worker",
                    chat: String(workerId),
                    brief: "Return the report file you checked.",
                    reason: "The file is in that bot's own chat.",
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (input.includes("<bot-message kind=delegated-task>")) {
        taskEnvelope = input;
        const source = /\/s\/(\d+)\?file=reports%2Fsample%20notes\.md/.exec(input);

        return text(
            source
                ? `[Report from worker](/s/${source[1]}?file=${encoded})`
                : "No source guidance.",
        );
    }

    if (input.startsWith("Result of request ")) {
        relayEnvelope = input;
        const message = /\[Report from worker\]\(\/s\/\d+\?file=[^\s)]+\)/.exec(input)?.[0];

        return text(`Relayed: ${message ?? "no file reference"}`);
    }

    if (input.startsWith("Owner file links: ")) {
        return text(input);
    }

    return text("Done.");
}

const ui = uiFixture({
    model: scriptedModel((request) => fileReply(lastText(request as never).text)),
});
const js = JSON.stringify;
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify((${condition}) === true);`), label);

async function click(selector: string, pointer = false) {
    await see(`document.querySelector(${js(selector)})?.checkVisibility() === true`, selector);

    if (pointer) {
        await ui.page.click({ selector });
    } else {
        // As in the mobile shell journey, activate visible controls without CDP coordinate loss in the fixed sheet.
        await ui.page.evaluate(`document.querySelector(${js(selector)}).click()`);
    }
}

const composer = ".composer textarea";
const viewer = ".file-viewer";
const showButton = `.sheet:has(${viewer}) .sheet-head button.button.small`;
const fileLink = (href: string) => `.reply .md a[href=${js(href)}]`;
const linkTo = (id: ConversationId | number, path: string) =>
    `/s/${id}?file=${encodeURIComponent(path)}`;

function writeReports() {
    for (const root of [callerRoot, workerRoot]) {
        mkdirSync(join(root, folder), { recursive: true });
    }

    writeFileSync(join(callerRoot, relative), "receiver report bytes");
    writeFileSync(join(callerRoot, legacy), "receiver neighbor bytes");
    writeFileSync(
        join(workerRoot, relative),
        "# Worker report\n\n[Neighbor](neighbor.txt)\n\n![Image](pixel.png)",
    );
    writeFileSync(join(workerRoot, folder, "neighbor.txt"), "worker neighbor bytes");
    mkdirSync(outsideRoot);
    writeFileSync(outsideFile, "<h1>Worker HTML</h1>");
    const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";

    writeFileSync(join(workerRoot, folder, "pixel.png"), Buffer.from(png, "base64"));
}

async function checkNeighbor(href: string) {
    await click(fileLink(href), true);
    await see(
        `document.querySelector('${viewer}')?.textContent.includes('Worker report')`,
        "worker Markdown preview",
    );
    await see(
        `document.querySelector('${viewer} img')?.src.includes('/api/c/${workerId}/file?') &&
        document.querySelector('${viewer} img')?.naturalWidth === 1`,
        "worker image bytes",
    );
    await click(`${viewer} a[data-path]`);
    await see(
        `document.querySelector('${viewer}')?.textContent.includes('worker neighbor bytes')`,
        "worker Markdown neighbor",
    );
    const download = await ui.inPage<{ path: string; bytes: string }>(`
        const { href } = document.querySelector('${viewer} a[download]');
        const response = await fetch(href, { headers: { 'X-Nadi': '1' } });
        return JSON.stringify({ path: new URL(href).pathname, bytes: await response.text() });
    `);

    assert.deepEqual(download, {
        path: `/api/c/${workerId}/download`,
        bytes: "worker neighbor bytes",
    });
    await checkStandaloneDownload(workerId);
    assert.equal(
        await ui.inPage(
            `return JSON.stringify(document.querySelector('${viewer} [title="Mention it in the message box"]') === null);`,
        ),
        true,
    );
}

async function checkStandaloneDownload(expectedWorkerId: ConversationId) {
    const beforeUrl = await ui.inPage<string>(`return JSON.stringify(location.href);`);

    await ui.inPage(`
        window.__sharedDownload = null;
        Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
        navigator.canShare = ({ files }) => Array.isArray(files) && files.length === 1;
        navigator.share = async ({ files }) => {
            const file = files[0];
            window.__sharedDownload = {
                name: file.name,
                type: file.type,
                text: await file.text(),
            };
        };
        return 'null';
    `);

    try {
        await click(`${viewer} a[download]`);
        await see(
            `document.querySelector('[data-part="download-toast"]')?.dataset.phase === 'ready'`,
            "iOS standalone download reaches Ready without navigating away",
        );
        assert.equal(await ui.inPage<string>(`return JSON.stringify(location.href);`), beforeUrl);
        await click('[data-part="download-share"]');
        await see(`!document.querySelector('[data-part="download-toast"]')`, "share clears toast");
        const shared = await ui.inPage<{ name: string; type: string; text: string }>(
            `return JSON.stringify(window.__sharedDownload);`,
        );

        assert.deepEqual(shared, {
            name: "neighbor.txt",
            type: "text/plain",
            text: "worker neighbor bytes",
        });
        assert.ok(expectedWorkerId > 0);
    } finally {
        await ui.inPage(`
            delete navigator.standalone;
            delete navigator.canShare;
            delete navigator.share;
            (await import('/shell/downloads.js')).clearDownload();
            return 'null';
        `);
    }
}

async function checkDenials(caller: ConversationId, groupFile: string) {
    const absentOrigin = linkTo(9_000_000, relative);
    const missingFile = linkTo(workerId, `${folder}/missing.md`);

    await say(
        ui.app,
        caller,
        `Owner file links: [Missing origin](${absentOrigin}) [Hidden group](${groupFile}) [Missing file](${missingFile})`,
    );

    for (const href of [absentOrigin, groupFile, missingFile]) {
        await click(fileLink(href));
        await see(
            `document.querySelector('${viewer} [role="alert"]')?.textContent.includes('This file is unavailable.')`,
            "same error, no fallback",
        );
        assert.equal(
            await ui.inPage(
                `return JSON.stringify(Boolean(document.querySelector('${viewer} a[download], ${showButton}')));`,
            ),
            false,
        );
        await click(`${viewer} [role="alert"] button`);
        await see(
            `document.querySelector('${viewer} [role="alert"]')?.textContent.includes('This file is unavailable.')`,
            "retry preserves origin",
        );
        await ui.page.press("Escape");
        await see(`!document.querySelector('${viewer}')`, "back from failed link");
    }
}

test(
    "a real delegation wake relays a source link into the sheet and tree without moving the draft",
    real,
    async (t) => {
        await ui.ready;
        writeReports();
        const { app } = ui;
        const user = owner(app);
        const caller = await app.bots.create(user, {
            name: "File Caller",
            kind: "host",
            folder: callerRoot,
        });
        const worker = await app.bots.create(user, {
            name: "File Worker",
            kind: "host",
            folder: workerRoot,
        });

        for (const id of [caller.id, worker.id]) {
            await app.commands.configure(id, user, {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });
        }

        workerId = worker.id;
        await app.toolPolicies.save(user, caller.id, { delegates: ["file worker"] });
        await say(app, caller.id, "Delegate the report");
        await until(
            () => relayEnvelope !== "" && !app.isBusy(caller.id),
            "requested result wake settled",
        );
        assert.match(taskEnvelope, new RegExp(`/s/${workerId}\\?file=`));
        const href = `/s/${workerId}?file=${encoded}`;

        assert.ok(
            relayEnvelope.includes(`](${href})`),
            "the worker's reference reached the caller verbatim",
        );

        const roomId = await hiddenOrigin(caller.bot.id, worker.bot.id);

        // Exercise both server code paths. The Computer-side ExecutionEnv is local and simulated, never the live container.
        const originalHost = app.onHost.bind(app);
        const originalEnv = app.envFor.bind(app);
        const env = new Map([
            [caller.id, new NodeExecutionEnv({ cwd: callerRoot })],
            [workerId, new NodeExecutionEnv({ cwd: workerRoot })],
        ]);
        let simulatedComputer = workerId;

        t.mock.method(
            app,
            "onHost",
            (id: ConversationId) => id !== simulatedComputer && originalHost(id),
        );
        t.mock.method(app, "envFor", (id: ConversationId) =>
            id === simulatedComputer ? env.get(id)! : originalEnv(id),
        );

        await checkSheet(caller.id, href, roomId);

        simulatedComputer = caller.id;
        await checkTree(caller.id, href);
    },
);

async function hiddenOrigin(callerBot: string, workerBot: string) {
    const { app } = ui;
    const user = owner(app);
    const group = await app.groups.create(user, {
        name: "Internal file room",
        members: [callerBot, workerBot],
    });

    await app.groups.send(user, group.id, {
        text: "Set up a hidden group room",
        mentions: [callerBot],
    });
    const room = async () =>
        (await app.harness.snapshot(GroupsDoc, context))?.groups[group.id]?.rooms?.[callerBot];

    await until(async () => Boolean(await room()), "hidden room allocated");
    const id = (await room()) as ConversationId;

    assert.equal(
        app.canOpen(user, id),
        true,
        "owner route exception exists but is not a Files grant",
    );

    return id;
}

async function checkSheet(callerId: ConversationId, href: string, roomId: ConversationId) {
    const { page } = ui;

    // Keep the unrelated install hint from reflowing the link when the draft loses focus.
    await page.evaluate(
        `(await import('/sessions/composer/install-hint.js')).dismissInstallHint()`,
    );
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${ui.base}/s/${callerId}`);
    await see(`!!document.querySelector(${js(composer)})`, "caller composer");
    await page.type({ selector: composer }, "keep this draft");
    await checkNeighbor(href);
    const path = join(workerRoot, legacy);

    await showInFiles();
    await seeTreeRow(workerRoot, path);
    await see(
        `document.querySelector('.ft-row.dir[aria-expanded="true"]')?.dataset.path === ${js(join(workerRoot, folder))}`,
        "ancestor is expanded",
    );
    await click(`.ft-row[data-path=${js(path)}]`);
    await see(
        `document.querySelector('${viewer}')?.textContent.includes('worker neighbor bytes')`,
        "open the revealed row",
    );
    await click('.ft-view-head button[aria-label="Back to the files"]');
    await seeTreeRow(workerRoot, path);
    await click('.panel-tabs button[aria-label="Back to the conversation"]');
    await see(`!document.querySelector('[data-part="files-panel"]')`, "back to conversation");
    await checkDenials(callerId, linkTo(roomId, relative));
    assert.equal(
        await ui.inPage(`return JSON.stringify(document.querySelector(${js(composer)}).value);`),
        "keep this draft",
    );
}

async function checkTree(callerId: ConversationId, href: string) {
    const { app, page } = ui;

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${ui.base}/s/${callerId}`);
    await see(`!!document.querySelector(${js(composer)})`, "Computer receiver composer");
    await checkNeighbor(href);
    await showInFiles();
    await seeTreeRow(workerRoot, join(workerRoot, legacy));
    await click('.panel-tabs button[aria-label="Close the files"]');
    const htmlLink = `${linkTo(workerId, outsideFile)}&line=1`;
    const plain = [
        "git add STATE.md",
        "node --check web/shell/ui.js",
        "/usr/bin/env node",
        "// TODO",
        "//x",
    ];
    const paths = [
        legacy,
        "docs/Área.md",
        String.raw`C:\work\notes.md`,
        String.raw`\\host\share\notes.md`,
    ];
    const code = [...plain, ...paths].map((value) => `\`${value}\``).join(" ");

    await say(
        app,
        callerId,
        `Owner file links: [Worker HTML](${htmlLink}) [Spaced](docs/%C3%81rea%20de%20trabalho.md) ${code}`,
    );
    await click(fileLink(htmlLink));
    assert.deepEqual(
        await ui.inPage(`
            const md = document.querySelector(${js(fileLink(htmlLink))}).closest('.md');
            return JSON.stringify({
                code: [...md.querySelectorAll('code')].map(node => [node.textContent, node.dataset.path ?? null, node.getAttribute('role')]),
                spaced: md.querySelector('a[href*="trabalho.md"]').dataset.path,
            });`),
        {
            code: [
                ...plain.map((value) => [value, null, null]),
                ...paths.map((value) => [value, value, "button"]),
            ],
            spaced: "docs/Área de trabalho.md",
        },
    );
    await see(
        `!!document.querySelector('${viewer} .file-line.on[data-line="1"]')`,
        "first line of worker HTML",
    );
    await click(`${viewer} .file-tools button.button.small`);
    await see(
        `document.querySelector('${viewer}')?.textContent.includes('The files it links to')`,
        "worker HTML preview",
    );
    assert.equal(
        await ui.inPage(`return JSON.stringify(![...document.querySelectorAll('${viewer} button')].some((button) =>
        button.textContent.includes('Open it in the browser')));`),
        true,
    );
    await showInFiles();
    await seeTreeRow(outsideRoot, outsideFile);
    await switchWhileWorkerReadWaits(htmlLink);
    assert.equal(await ui.inPage(`return JSON.stringify(location.pathname);`), `/s/${callerId}`);
}

async function showInFiles() {
    await see(
        `document.querySelector(${js(showButton)})?.textContent.trim() === 'Show in Files'`,
        "Show in Files action",
    );
    await click(showButton);
}

async function seeTreeRow(root: string, filePath: string) {
    const row = `.ft-pane:not([inert]) .ft-row[aria-selected="true"][data-path=${js(filePath)}]`;

    await see(
        `document.querySelector('.files-root')?.title === ${js(root)} &&
        document.querySelector(${js(row)})?.checkVisibility() === true &&
        !document.querySelector('${viewer}')`,
        "the source folder and selected row, without a viewer covering them",
    );
}

async function switchWhileWorkerReadWaits(href: string) {
    await ui.inPage(`
        const fetchFile = window.fetch;
        const gate = Promise.withResolvers();
        window.releaseFileRead = gate.resolve;
        window.fetch = async (input, options) => {
            const response = await fetchFile(input, options);
            if (!String(input).startsWith('/api/c/${workerId}/view?') || !input.endsWith('preview.html')) {
                return response;
            }
            window.fetch = fetchFile;
            const bytes = await response.text();
            window.heldFileRead = true;
            await gate.promise;
            return new Response(bytes);
        };
        return 'null';
    `);
    await click(fileLink(href));
    await see(`window.heldFileRead === true`, "a source response held across a source change");

    try {
        await click(`.md code[data-path=${js(legacy)}]`);
    } finally {
        await ui.inPage(
            `window.releaseFileRead(); await new Promise(requestAnimationFrame); return 'null';`,
        );
    }

    await see(
        `document.querySelector('${viewer}')?.textContent.includes('receiver neighbor bytes')`,
        "legacy path still uses receiver after the old read finishes",
    );
}
