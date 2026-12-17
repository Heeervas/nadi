// The subagents in the docked lineage bar, in a real browser at phone size where this machine has Chromium: it says what
// works, Stop stops one, and a person's message that looks like a report stays theirs.
import { context, lastText, newSession, owner, root, scriptedModel, until } from "../../helpers.ts";
import { navigateOk, real, signInAs, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestListener } from "node:http";
import { before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { SubagentsDoc } from "../../../src/server/storage/docs.ts";
import { runningNow } from "../../../src/server/sessions/runs/running.ts";

/**
 * "quick" answers at once; "slow" runs a long `sleep` first. When `holdFile` is set, the parent waits for that file to
 * exist (up to 30 s) after starting them, so a test lets it go when it has seen what it needs.
 */
let holdFile = "";
/** "gate" works until this file exists (up to 30 s). */
let gateFile = "";

const route: FauxResponseStep = (request) => {
    const all = JSON.stringify((request as { messages: unknown[] }).messages);
    const { role, text } = lastText(request as never);
    const subagent = /You are the subagent \\"([^\\]+)\\"/.exec(all)?.[1];

    if (subagent?.startsWith("slow") && role !== "toolResult") {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], {
            stopReason: "toolUse",
        });
    }

    if (subagent === "gate" && role !== "toolResult") {
        const wait = `for i in $(seq 300); do [ -e ${gateFile} ] && break; sleep 0.1; done`;

        return fauxAssistantMessage([fauxToolCall("bash", { command: wait })], {
            stopReason: "toolUse",
        });
    }

    if (subagent !== undefined) {
        return fauxAssistantMessage([fauxText(`${subagent}: all good`)]);
    }

    if (text === "orchestrate" || text === "orchestrate gated") {
        return fauxAssistantMessage(
            (text === "orchestrate" ? ["quick", "slow"] : ["gate", "slow"]).map((name) =>
                fauxToolCall("team", {
                    action: "start",
                    mode: "quick",
                    name,
                    message: `Check ${name}, please.`,
                }),
            ),
            { stopReason: "toolUse" },
        );
    }

    if (text === "ask quick again") {
        return fauxAssistantMessage(
            [fauxToolCall("team", { action: "send", to: "quick", message: "Once more." })],
            { stopReason: "toolUse" },
        );
    }

    if (role === "toolResult" && text.includes("Started") && holdFile !== "") {
        const wait = `for i in $(seq 300); do [ -e ${holdFile} ] && break; sleep 0.1; done`;

        return fauxAssistantMessage([fauxToolCall("bash", { command: wait })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("noted")]);
};

const ui = uiFixture({ model: scriptedModel(route), signIn: false });
let { app, page, base } = ui;

/** The browser's time zone: one with a daylight saving change, that is not UTC. */
const ZONE = "America/New_York";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (script: string, what: string, timeoutMs?: number) =>
    until(async () => (await inPage<boolean>(script)) === true, what, timeoutMs);

/** The text of the first element `selector` finds, or null. */
const textOf = (selector: string) =>
    inPage<string | null>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim() ?? null)`,
    );

/** Wait until the first `selector` says something that `pattern` matches; a timeout says what it said last. */
async function says(selector: string, pattern: RegExp, timeoutMs?: number) {
    let last: string | null = null;

    await until(
        async () => pattern.test((last = await textOf(selector)) ?? ""),
        `${selector} to say ${pattern}`,
        timeoutMs,
    ).catch((error: Error) => {
        throw new Error(`${error.message} (last said: ${JSON.stringify(last)})`);
    });
}

/** When a person's tap last landed: only a tap makes the app hold back the next one (`back.js`, 280 ms). */
let lastTap = 0;

/** A tap, as a person's: a real click. */
async function tap(target: Parameters<typeof page.click>[0]) {
    await page.click(target);
    lastTap = Date.now();
}

/** Past what a tap made slide in, as a person's next tap is (`back.js` lets go of a tap that lands on something just moved). */
const settled = () =>
    new Promise((resolve) => setTimeout(resolve, Math.max(0, 500 - (Date.now() - lastTap))));

/** A session at phone size whose parent starts "quick" and "slow". */
async function started(hold = false): Promise<ConversationId> {
    const id = await newSession(app);

    holdFile = hold ? join(root, `release-${id}`) : "";

    // These taps exercise subagent controls, not the warning for the fixture's unavailable title model.
    await app.commands.updateSession(id, owner(app), { title: "Subagent controls" });
    await page.setViewport(VIEWPORTS.mobile);
    await navigateOk(page, `${base}/s/${id}`);
    await see(
        `return JSON.stringify(location.pathname === "/s/${id}" && document.querySelector(".composer textarea") !== null)`,
        "the session",
    );
    await app.commands.submit(id, owner(app), { text: "orchestrate", requestId: `go-${id}` });

    return id;
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ app, base } = ui);
    // The browser's clock is New York's, not this machine's (often UTC): the Running now board's ticks follow it.
    const zone = process.env.TZ;

    // The fixture's Chrome began in this machine's zone: one that starts now has New York's.
    await ui.browsers.closeAll();
    process.env.TZ = ZONE;
    page = await ui.browsers.open(1);

    if (zone === undefined) {
        delete process.env.TZ;
    } else {
        process.env.TZ = zone;
    }

    await signInAs(page, base, app.config.ownerToken);
});

const STRIP = '[data-part="lineage-strip"]';

/** The subagent rows the docked bar's popover shows: name and state, in order. */
const agentRows = () =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".lineage-popover .agent-row")].map((row) => row.querySelector(".lineage-node-title").textContent.trim() + ":" + ["working", "waiting", "failed", "stopped", "done"].find((state) => row.classList.contains(state))))`,
    );

async function rowsAre(expected: string[], timeoutMs?: number) {
    let last: string[] = [];

    await until(
        async () => JSON.stringify((last = await agentRows())) === JSON.stringify(expected),
        `subagent rows ${expected.join(", ")}`,
        timeoutMs,
    ).catch((error: Error) => {
        throw new Error(`${error.message} (last: ${last.join(", ")})`);
    });
}

test("the docked bar says what works; Stop stops one; Hide, put away and Held", real, async () => {
    const id = await started();

    await says(STRIP, /2 subagents.*1 working/);
    // Docked under the top bar, outside the conversation's scroller and the message box.
    assert.equal(
        await inPage<string>(
            `const bar = document.querySelector('[data-part~="subagents-bar"]'); return JSON.stringify(bar === null ? "none" : bar.closest(".scroller, .composer-wrap") ? "inside" : bar.previousElementSibling?.matches(".topbar, .peek-strip") ? "docked" : "elsewhere")`,
        ),
        "docked",
    );
    // The folded line's live peek: what the slow one does now.
    await says(".lineage-strip-lead", /^slow: .*sleep 30/, 20_000);
    // The top bar's count unfolds it: a row each.
    await settled();
    await tap({ selector: '.topbar [title="Subagents working"]' });
    await see(
        `return JSON.stringify(document.querySelectorAll(".lineage-popover .agent-row").length === 2)`,
        "a row each",
    );
    // The working row's own live peek.
    await see(
        `return JSON.stringify([...document.querySelectorAll(".lineage-popover .agent-row.working .lineage-node-sub")].some((line) => line.textContent.includes("sleep 30")))`,
        "the working row says what it does",
        20_000,
    );
    // Each row says the model it runs on: the session's own, so with no "↗".
    const models = await inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".agent-row .agent-model")].map((tag) => tag.textContent.trim()))`,
    );

    assert.equal(models.length, 2, "a model on each row");
    assert.ok(
        models.every((text) => text !== "" && !text.startsWith("↗")),
        `the session's own model: ${models.join(", ")}`,
    );
    await settled();
    await tap({ label: "Stop slow" });
    await rowsAre(["slow:stopped", "quick:done"], 15_000);
    assert.doesNotMatch((await textOf(STRIP)) ?? "", /working/);
    // The subagent itself: its run ended (the parent had not been working since it started them).
    const slow = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.slow!;

    assert.equal(app.isBusy(slow.conversationId), false, "the subagent stopped");

    const quick = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.quick!
        .conversationId;

    await see(
        `return JSON.stringify(!!document.querySelector('[aria-label="Hide quick"]'))`,
        "Hide after reporting",
    );
    await settled();
    await tap({ label: "Hide quick" });
    await rowsAre(["slow:stopped"]);
    await says(STRIP, /· 1 subagent$/);
    await page.navigate(`${base}/s/${id}`);
    await says(STRIP, /· 1 subagent$/);

    await page.setViewport(VIEWPORTS.desktop);
    await settled();
    await tap({ selector: ".rail-agents" });
    const cell = `.board-cell[data-agent="${quick}"]`;

    await see(
        `return JSON.stringify(!!document.querySelector(${JSON.stringify(cell)}))`,
        "hidden subagent still on the board",
    );
    await settled();
    await tap({ selector: cell });
    await says(".board-detail-name", /^quick$/);
    await settled();
    await tap({ selector: ".board-detail .board-actions .primary" });
    await see(
        `return JSON.stringify(location.pathname === "/s/${quick}")`,
        "the hidden subagent opens",
    );
    await page.navigate(`${base}/s/${id}`);
    await says(STRIP, /· 2 subagents$/);

    // Only finished subagents keep the bar: put away in this browser, it stays away after a reload…
    await settled();
    await tap({ label: "Put the subagents bar away in this browser" });
    await see(`return JSON.stringify(document.querySelector('${STRIP}') === null)`, "put away");
    await page.navigate(`${base}/s/${id}`);
    await see(
        `return JSON.stringify(document.querySelector(".composer textarea") !== null && document.querySelector('${STRIP}') === null)`,
        "still away after a reload",
    );
    // …until a subagent does something newer: then it shows again, with only that one.
    await app.commands.submit(id, owner(app), {
        text: "ask quick again",
        requestId: `again-${id}`,
    });
    await says(STRIP, /· 1 subagent$/, 20_000);

    // Reports a spend limit holds back: the strip says so, and its popover offers the owner the way to raise it.
    await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        store.set((state) => ({ view: { ...state.view, subagentsHeld: "the session's spend limit" } }));
        1
    `);
    await says(".lineage-strip-held", /^Reports wait$/);
    await settled();
    await tap({ selector: STRIP });
    await says(
        ".lineage-popover .agents-held",
        /^Reports wait: the session's spend limit\.\s*Raise it$/,
    );
    await settled();
    await tap({ selector: ".lineage-popover .agents-held .link" });
    await see(
        `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.settings?.page === "spend" && document.querySelector('[data-part="lineage-popover"]') === null)`,
        "Raise it opens the spend settings and closes the popover",
    );
});

test("a subagent that finishes leaves the other's live peek going", real, async () => {
    const id = await newSession(app);

    gateFile = join(root, `gate-${id}`);
    await app.commands.updateSession(id, owner(app), { title: "Subagent peeks" });
    await page.setViewport(VIEWPORTS.mobile);
    await navigateOk(page, `${base}/s/${id}`);
    await see(
        `return JSON.stringify(location.pathname === "/s/${id}" && document.querySelector(".composer textarea") !== null)`,
        "the session",
    );
    // Every list of peeks this page asks for, and how the server answered.
    await page.evaluate(`
        window.__peeks = [];
        const real = window.fetch;
        window.fetch = async (input, init) => {
            const response = await real(input, init);
            if (String(input).endsWith("/api/peeks")) {
                window.__peeks.push({ ids: JSON.parse(init.body).ids, status: response.status });
            }
            return response;
        };
        1
    `);
    await app.commands.submit(id, owner(app), {
        text: "orchestrate gated",
        requestId: `gated-${id}`,
    });
    await says(STRIP, /2 subagents.*2 working/, 20_000);
    await settled();
    await tap({ selector: STRIP });
    await see(
        `return JSON.stringify(document.querySelectorAll(".lineage-popover .agent-row.working[data-peek]").length === 2)`,
        "both rows watched",
    );
    const agents = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents;
    const slow = agents.slow!.conversationId;

    writeFileSync(gateFile, "");
    await rowsAre(["slow:working", "gate:done"], 20_000);
    // Its row stays without an id: the next list (it asks itself, and again for a tab shown again here) holds only the
    // working one, and the server takes it.
    await page.evaluate(`document.dispatchEvent(new Event("visibilitychange")); 1`);
    await see(
        `return JSON.stringify(window.__peeks.at(-1)?.status === 200 && JSON.stringify(window.__peeks.at(-1).ids) === "[${slow}]")`,
        "the working one's peek asked again",
    );
    const sent = await inPage<{ ids: unknown[]; status: number }[]>(
        `return JSON.stringify(window.__peeks)`,
    );

    assert.ok(
        sent.every(
            ({ ids, status }) =>
                status === 200 && ids.every((each) => Number.isInteger(each) && Number(each) > 0),
        ),
        `every list valid and taken: ${JSON.stringify(sent)}`,
    );
    assert.deepEqual(sent.at(-1)!.ids, [slow]);
    // The next tests count the work at hand: this one's is done.
    await settled();
    await tap({ label: "Stop slow" });
    await until(() => !app.isBusy(slow), "slow stopped");
});

test("the board shows a sub-tile for each subagent at work, with what it does", real, async () => {
    await started();
    await page.setViewport(VIEWPORTS.desktop);
    await settled();
    await tap({ selector: ".rail-agents" });
    await see(
        `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.board === "subagents")`,
        "the board",
    );
    await see(
        `return JSON.stringify([...document.querySelectorAll(".board-live .agent-tile")].some((tile) =>
            tile.textContent.includes("slow") && tile.textContent.includes("sleep 30")))`,
        "the slow subagent's sub-tile",
        20_000,
    );

    const said = await inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".board-live .agent-tile")].map((tile) => tile.textContent.replace(/\\s+/g, " ").trim()))`,
    );

    assert.ok(
        said.some((text) => text.includes("slow") && text.includes("sleep 30")),
        "the working subagent's sub-tile says what it does",
    );

    // A sub-tile picks the subagent where it is; the board stays open.
    await page.evaluate(`
        [...document.querySelectorAll(".board-live .agent-tile")]
            .find((tile) => tile.textContent.includes("slow"))
            .click();
    `);
    await see(
        `return JSON.stringify(document.querySelector(".board-detail-name")?.textContent === "slow" && (await import("/sessions/stream/store.js")).store.state.board === "subagents")`,
        "the selected subagent's detail, on the board",
    );

    const slow = await inPage<number>(
        `return JSON.stringify(Number([...document.querySelectorAll(".board-live .agent-tile")].find((tile) => tile.textContent.includes("slow")).dataset.peek))`,
    );

    // A double click opens it: the first click picks it, the second leaves the board for its conversation.
    await settled();
    await page.evaluate(`
        const tile = [...document.querySelectorAll(".board-live .agent-tile")].find((tile) => tile.textContent.includes("slow"));
        tile.click();
        tile.click();
    `);
    await see(
        `return JSON.stringify(location.pathname === "/s/${slow}" && (await import("/sessions/stream/store.js")).store.state.board === false)`,
        "a double click to open the subagent",
    );
});

// the conversation menu lists only the subagents at work, a group per run; the board has the rest.
test("the menu lists the subagents at work, under their run", real, async () => {
    await started();
    await says(STRIP, /2 subagents.*1 working/);
    await settled();
    assert.ok(await page.waitFor({ selector: ".title-open" }));
    await tap({ selector: ".title-open" });
    await says(".pop-heading", /^1 subagent working · since .*\p{Decimal_Number}/u);
    assert.deepEqual(
        await inPage<string[]>(
            `return JSON.stringify([...document.querySelectorAll('[data-row^="subagent:"]')].map((row) => row.textContent.trim()))`,
        ),
        ["slow"],
    );
});

test(
    "a person's message that looks like a report is theirs: a steer in the queue, a message in the conversation",
    real,
    async () => {
        const id = await started(true);
        const lookalike = "[subagent zed answered, no reply needed] this is my own message";

        await says(".queued-mode", /^Report/);
        await app.commands.submit(id, owner(app), {
            text: lookalike,
            requestId: `own-${id}`,
            mode: "steer",
        });
        await see(
            `return JSON.stringify([...document.querySelectorAll(".queued")].some((row) => row.textContent.includes("this is my own message") && row.querySelector(".queued-mode").textContent.trim().startsWith("Steer")))`,
            "the look-alike as a steer",
        );
        // The parent has been held back until now: Pi takes the steer when it goes on.
        writeFileSync(holdFile, "");
        // Once Pi has it, it shows as the person's message, not as a report card.
        await see(
            `return JSON.stringify([...document.querySelectorAll(".prompt")].some((prompt) => prompt.textContent.includes("this is my own message")))`,
            "the look-alike as a message",
            20_000,
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify([...document.querySelectorAll(".report-name")].some((name) => name.textContent === "zed"))`,
            ),
            false,
        );
    },
);

test(
    "Back to main session goes up: back from the main session does not open the subagent again",
    real,
    async () => {
        const id = await started();
        const other = await newSession(app);

        await until(
            async () =>
                (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.quick !== undefined,
            "the quick subagent",
        );

        const quick = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.quick!
            .conversationId;
        const at = (path: string, what: string) =>
            see(
                `return JSON.stringify(location.pathname === "${path}" && document.querySelector(".composer textarea") !== null)`,
                what,
            );
        const go = (to: ConversationId) =>
            page.evaluate(
                `(await import("/sessions/stream/store.js")).navigate(${Number(to)}); return "true"`,
            );

        const up = async () => {
            await see(
                `return JSON.stringify(document.querySelector(".parent-session") !== null)`,
                "Back to main session",
            );
            await settled();
            await tap({ selector: ".parent-session" });
            await at(`/s/${id}`, "the main session");
            await settled();
        };

        const back = () => page.evaluate(`history.back(); return "true"`);

        // Phones and wide screens alike: history is the same on both.
        for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
            await page.setViewport(viewport);

            // Back alone, untouched: from the subagent to the session it was opened from.
            await page.navigate(`${base}/s/${other}`);
            await at(`/s/${other}`, "another session");
            await go(id);
            await at(`/s/${id}`, "the main session");
            await go(quick);
            await at(`/s/${quick}`, "the subagent");
            await back();
            await at(`/s/${id}`, "back from the subagent, to the main session");
            await back();
            await at(`/s/${other}`, "back again, to the session before");

            // Opened from the main session: up is back to its entry.
            await go(id);
            await at(`/s/${id}`, "the main session");
            await go(quick);
            await at(`/s/${quick}`, "the subagent");
            await up();
            await back();
            await at(`/s/${other}`, "back from the main session, past the subagent");

            // Reached another way: the main session takes the subagent's place.
            await go(quick);
            await at(`/s/${quick}`, "the subagent, from another session");
            await up();
            await back();
            await at(`/s/${other}`, "back from the main session, where the subagent was");
        }
    },
);

/** Open Running now as the launcher does. */
const openRunningBoard = (target = page) =>
    target.evaluate(
        `(await import("/sessions/list/sessions.js")).toggleBoard("running"); return "true"`,
    );

test(
    "Back closes the launcher first when Running now finishes loading beneath it",
    real,
    async (t) => {
        const [handle] = ui.server.listeners("request") as RequestListener[];
        const release = Promise.withResolvers<void>();

        const intercept: RequestListener = (request, response) => {
            if (request.url?.startsWith("/sessions/list/running-board.js?")) {
                void release.promise.then(() => handle!(request, response));
            } else {
                handle!(request, response);
            }
        };

        ui.server.off("request", handle!).on("request", intercept);
        t.after(async () => {
            release.resolve();
            ui.server.off("request", intercept).on("request", handle!);
            await ui.browsers.close(2);
        });
        const phone = await ui.browsers.open(2);

        await phone.setViewport(VIEWPORTS.mobile);
        await signInAs(phone, base, app.config.ownerToken);
        assert.ok(await phone.waitFor({ selector: '[data-part="app"]' }));
        await openRunningBoard(phone);
        assert.ok(await phone.waitFor({ selector: ".board .board-empty" }));
        await phone.press("Control+K");
        assert.ok(await phone.waitFor({ selector: ".launcher-overlay" }));

        release.resolve();
        assert.ok(await phone.waitFor({ selector: ".running-board h2" }));
        await phone.evaluate("history.back()");
        await until(
            async () =>
                (await phone.evaluate('!document.querySelector(".launcher-overlay")')) === "true",
            "Back to close the launcher",
        );
        assert.equal(await phone.evaluate('!!document.querySelector(".running-board")'), "true");
    },
);

test(
    "Running now can recover from a failed module, and a late module does not reopen it",
    real,
    async (t) => {
        const [handle] = ui.server.listeners("request") as RequestListener[];
        const requested = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let fail = true;

        const intercept: RequestListener = (request, response) => {
            if (!request.url?.startsWith("/sessions/list/running-board.js?")) {
                handle!(request, response);
            } else if (fail) {
                response.writeHead(503, { "cache-control": "no-store" }).end();
            } else {
                requested.resolve();
                void release.promise.then(() => handle!(request, response));
            }
        };

        ui.server.off("request", handle!).on("request", intercept);
        t.after(() => {
            release.resolve();
            ui.server.off("request", intercept).on("request", handle!);
        });
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(base);
        assert.ok(await page.waitFor({ selector: '[data-part="app"]' }));
        await openRunningBoard();
        await says(".board-empty", /Could not load Running now/);
        fail = false;
        await page.click({ label: "Reload app" });
        assert.ok(await page.waitFor({ selector: '[data-part="app"]' }));
        await openRunningBoard();
        await requested.promise;
        await says(".board.phone .board-empty", /Loading/);
        await page.press("Escape");
        await see(
            'return JSON.stringify(!document.querySelector(".board"))',
            "the loading board closed",
        );
        release.resolve();
        await page.evaluate('await import("/sessions/list/running-board.js"); return "true"');
        assert.equal(await textOf(".board h2"), null);
        await openRunningBoard();
        await says(".running-board h2", /Running now/);
    },
);

test(
    "Running now is a board in the conversation's place: a timeline, the sessions with what runs and what is scheduled, and Cancel",
    real,
    async () => {
        const id = await started();
        const schedule = await app.commands.schedule(id, owner(app), {
            when: "every 2h look at the queue",
            zone: "UTC",
        });

        await page.setViewport(VIEWPORTS.desktop);
        await settled();
        await openRunningBoard();
        await see(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.board === "running" && document.querySelector(".running-board") !== null)`,
            "the Running now board",
        );
        await see(
            `return JSON.stringify(document.querySelectorAll(".rb-timeline .rb-pin.repeat").length > 1)`,
            "the repeat's times on the timeline",
        );
        await says(".rb-sched", /look at the queue.*every 2 hours/);

        // A schedule picked shows at the side, with its next times; Cancel ends it.
        await settled();
        await tap({ selector: ".rb-sched" });
        await says("[data-part='running-schedule'] .rb-message", /look at the queue/);
        assert.ok(
            (await inPage<number>(
                `return JSON.stringify(document.querySelectorAll("[data-part='running-schedule'] .rb-upcoming span").length)`,
            )) > 1,
        );
        await settled();
        await tap({ selector: "[data-part='running-schedule'] .button.danger" });
        await see(
            `return JSON.stringify(document.querySelector(".rb-sched") === null)`,
            "the schedule gone",
        );
        assert.equal(
            (await app.schedules.list(id)).some((each) => each.id === schedule.id),
            false,
        );

        // Esc goes back to the conversation; the old sheet's name opens the board too, and so does Settings' row.
        await page.evaluate(
            `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return "true"`,
        );
        await see(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.board === false)`,
            "the board closed",
        );
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSheet({ type: "running" }); return "true"`,
        );
        await see(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.board === "running" && (await import("/sessions/stream/store.js")).store.state.sheet === null)`,
            "the board, for the old sheet",
        );
        await page.evaluate(
            `const s = await import("/sessions/stream/store.js"); s.store.set({ board: false }); s.openSettings("spend"); return "true"`,
        );
        await settled();
        // Running now is in the launcher, not the Settings nav.
        await page.press("Control+K");
        assert.ok(await page.waitFor({ selector: ".launcher-overlay" }));
        await page.evaluate(
            `[...document.querySelectorAll(".launcher-item")].find((item) => item.textContent.includes("Running now")).click(); return "true"`,
        );
        await see(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.board === "running" && (await import("/sessions/stream/store.js")).store.state.settings === null)`,
            "the board, from Settings",
        );
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).store.set({ board: false }); return "true"`,
        );
        await see(
            `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 0)`,
            "board history settled",
        );
    },
);

test(
    "Running now: a repeat past its last time listed goes on as a dashed line, and only its first time is a tab stop",
    real,
    async () => {
        const id = await newSession(app);
        const schedule = await app.commands.schedule(id, owner(app), {
            when: "every 30m check the build",
            zone: "UTC",
        });

        await page.setViewport(VIEWPORTS.desktop);
        await navigateOk(page, `${base}/s/${id}`);
        await settled();
        await openRunningBoard();
        await see(
            `return JSON.stringify(document.querySelectorAll(".rb-timeline .rb-pin.repeat").length > 1)`,
            "the repeat's times on the timeline",
        );
        // The server lists 24 times, 12 hours of them: the 7-day range goes on past the last one.
        await tap({ selector: ".rb-range button:last-child" });
        await see(
            `return JSON.stringify(document.querySelectorAll(".rb-timeline .rb-pin-tail").length === 1)`,
            "the dashed line after the last time",
        );
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll(".rb-timeline button.rb-pin:not([tabindex='-1'])").length)`,
            ),
            1,
        );
        await app.schedules.cancel(id, schedule.id);
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).store.set({ board: false }); return "true"`,
        );
        await see(
            `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 0)`,
            "board history settled",
        );
    },
);

test(
    "Running now: the timeline's ticks fall on the browser's own hours and midnights, across a clock change too",
    real,
    async () => {
        const id = await newSession(app);

        await page.setViewport(VIEWPORTS.desktop);
        await navigateOk(page, `${base}/s/${id}`);
        await settled();
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(Intl.DateTimeFormat().resolvedOptions().timeZone)`,
            ),
            ZONE,
        );

        // An hour after New York's clocks went back, so the 24 hours before and after hold the change.
        await page.evaluate(`
            const real = Date.now.bind(Date);
            const shift = Date.parse("2026-11-01T02:00:00-05:00") - real();

            globalThis.realNow = real;
            Date.now = () => real() + shift;
            return "true"`);
        await openRunningBoard();

        const ticks = async (range: string) => {
            await tap({ selector: `.rb-range button:nth-child(${range})` });
            await settled();

            return inPage<{ label: string; day: boolean }[]>(
                `return JSON.stringify([...document.querySelectorAll(".rb-tick")].map((tick) => ({ label: tick.textContent.trim(), day: tick.classList.contains("day") })))`,
            );
        };

        await see(
            `return JSON.stringify(document.querySelectorAll(".rb-tick").length > 0)`,
            "the timeline's ticks",
        );

        try {
            const day = await ticks("1");
            const hours = day.filter((tick) => !tick.day).map((tick) => tick.label);

            assert.ok(
                hours.every((label) => /^(00|03|06|09|12|15|18|21):00$/.test(label)),
                `every three hours, on the hour: ${hours.join(" ")}`,
            );
            assert.deepEqual(
                day.filter((tick) => tick.day).map((tick) => tick.label),
                [
                    await inPage<string>(
                        `return JSON.stringify(new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date("2026-11-01T00:00:00-04:00")))`,
                    ),
                ],
                "midnight, as its local weekday",
            );

            const three = (await ticks("2")).filter((tick) => !tick.day).map((tick) => tick.label);

            assert.ok(
                three.every((label) => /^(06|12|18):00$/.test(label)),
                `every six hours: ${three.join(" ")}`,
            );

            const week = await ticks("3");

            assert.equal(week.length, 7, "a tick a day");
            assert.ok(
                week.every((tick) => tick.day),
                `each at midnight: ${week.map((tick) => tick.label).join(" ")}`,
            );
        } finally {
            await page.evaluate(
                `Date.now = globalThis.realNow; (await import("/sessions/stream/store.js")).store.set({ board: false }); return "true"`,
            );
            await see(
                `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 0)`,
                "board history settled",
            );
        }
    },
);

test(
    "Running now: a board opened again counts from now, not from when its last answer came",
    real,
    async () => {
        const id = await newSession(app);

        await page.setViewport(VIEWPORTS.desktop);
        await navigateOk(page, `${base}/s/${id}`);
        await settled();
        await openRunningBoard();
        await see(
            `return JSON.stringify(document.querySelector(".rb-now span") !== null)`,
            "the board",
        );
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).store.set({ board: false }); return "true"`,
        );
        // Three hours pass, and the next answer is slow to come: the board shows the last one meanwhile.
        await page.evaluate(`
            const real = Date.now.bind(Date);

            globalThis.realNow = real;
            globalThis.realFetch = window.fetch;
            Date.now = () => real() + 3 * 3600e3;
            window.fetch = (url, init) =>
                String(url).includes("running/board") ? new Promise(() => {}) : globalThis.realFetch(url, init);
            return "true"`);

        const minute = () =>
            inPage<string>(
                `return JSON.stringify(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(Date.now()))`,
            );

        try {
            // The minute may turn between the board drawing its time and reading the clock.
            const before = await minute();

            await openRunningBoard();
            await see(
                `return JSON.stringify(document.querySelector(".rb-now span") !== null)`,
                "the board again",
            );
            await settled();
            const shown = await textOf(".rb-now span");
            const after = await minute();

            assert.ok(
                shown !== null && [before, after].includes(shown),
                `${shown} is now, ${before} to ${after}`,
            );
        } finally {
            await page.evaluate(
                `Date.now = globalThis.realNow; window.fetch = globalThis.realFetch; (await import("/sessions/stream/store.js")).store.set({ board: false }); return "true"`,
            );
            await see(
                `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 0)`,
                "board history settled",
            );
        }
    },
);

test("Running now asks the server nothing until it is opened", real, async () => {
    const id = await newSession(app);

    await page.setViewport(VIEWPORTS.desktop);
    await navigateOk(page, `${base}/s/${id}`);
    await see(
        `return JSON.stringify(location.pathname === "/s/${id}" && document.querySelector(".composer textarea") !== null)`,
        "the session",
    );
    // Past the page's idle time, when the board used to be asked for ahead.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.deepEqual(
        await inPage<string[]>(
            `return JSON.stringify(performance.getEntriesByType("resource").map((each) => each.name).filter((name) => name.includes("running/board") || name.includes("running-board.js")))`,
        ),
        [],
    );
});

/** GitHub as a fake gh tells it: acme/api, which it can push to, where nothing has happened yet. */
async function github(args: string[]): Promise<string> {
    const path = args.filter((arg) => !arg.startsWith("-") && arg !== "api").at(-1) ?? "";

    if (path === "repos/acme/api") {
        return JSON.stringify({
            full_name: "acme/api",
            default_branch: "main",
            private: true,
            permissions: { push: true, admin: false },
        });
    }

    return path.includes("/actions/runs") ? JSON.stringify({ workflow_runs: [] }) : "[]";
}

test(
    "Running now: a session whose watch only sleeps until its next look is not at work",
    real,
    async () => {
        const id = await newSession(app);

        app.watches.gh = github;
        const watch = await app.repoWatches.add(owner(app), {
            repo: "acme/api",
            events: ["ci"],
            target: id,
            byPi: false,
        });

        try {
            await until(
                async () =>
                    (await runningNow(app, owner(app))).some((each) =>
                        each.tasks.some(
                            (task) =>
                                task.kind === "pocket.repo-watch" && task.status === "sleeping",
                        ),
                    ),
                "the watch asleep until its next look",
            );
            await page.setViewport(VIEWPORTS.desktop);
            await page.navigate(`${base}/s/${id}`);
            await settled();
            await openRunningBoard();
            await says(".board-sub", /at work/);
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.rb-row[data-row="${id}"]') !== null)`,
                ),
                false,
                "nothing runs there, and nothing is scheduled",
            );
        } finally {
            await app.repoWatches.remove(owner(app), watch.id);
            await page.evaluate(
                `(await import("/sessions/stream/store.js")).store.set({ board: false }); return "true"`,
            );
        }
    },
);
