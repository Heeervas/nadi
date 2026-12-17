import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";
import {
    appendOutputFooter,
    formatBudgetStatus,
    formatDuration,
} from "../../../src/server/nadi/tools/resource-signals.ts";

after(cleanUp);

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for condition.");
        }

        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

test("formatDuration, formatBudgetStatus, and appendOutputFooter shape compact signals", () => {
    assert.equal(formatDuration(-500), "0s");
    assert.equal(formatDuration(14_200), "14s");
    assert.equal(formatDuration(134_000), "2m14s");
    assert.equal(formatDuration(3_900_000), "1h05m");

    assert.equal(
        formatBudgetStatus({ kind: "session", unit: "cost", spent: 0.42, limit: 2 }),
        "[Budget: $0.42 / $2.00 spent]",
    );
    assert.equal(
        formatBudgetStatus({ kind: "routine", unit: "tokens", spent: 12400, limit: 50000 }),
        "[Routine budget: 12,400 / 50,000 tok spent]",
    );

    const withText = appendOutputFooter(
        { output: [{ type: "text", text: "ok" }] },
        "[Budget: $0.10 / $1.00 spent]",
    );

    assert.deepEqual(withText.output, [
        { type: "text", text: "ok\n\n[Budget: $0.10 / $1.00 spent]" },
    ]);

    const empty = appendOutputFooter({ output: [] }, "[Eval: elapsed 5s / 60s]");

    assert.deepEqual(empty.output, [{ type: "text", text: "[Eval: elapsed 5s / 60s]" }]);
});

test("capped sessions append budget footers on tool results without altering system prompts", async (t) => {
    const file = join(work, "resource-signal-probe.txt");

    writeFileSync(file, "hello");

    const seenToolResults: string[] = [];
    const seenSystems: string[] = [];
    const app = await openApp(
        scriptedModel((request) => {
            const system = JSON.stringify(request.messages.filter(({ role }) => role === "system"));
            const { role, text } = lastText(request);

            if (role === "toolResult") {
                seenToolResults.push(text);
                seenSystems.push(system);

                return fauxAssistantMessage([fauxText("done")]);
            }

            seenSystems.push(system);

            return fauxAssistantMessage([fauxToolCall("read", { path: file })], {
                stopReason: "toolUse",
            });
        }),
    );

    t.after(() => app.close());

    const uncapped = await newSession(app);

    await say(app, uncapped, "check uncapped");
    assert.equal(seenToolResults.length, 1);
    assert.doesNotMatch(seenToolResults[0]!, /\[Budget:/);

    const capped = await newSession(app);

    await app.spend.setSessionBudget(owner(app), capped, 5);
    seenToolResults.length = 0;
    seenSystems.length = 0;

    await say(app, capped, "check capped");
    assert.equal(seenToolResults.length, 1);
    assert.match(seenToolResults[0]!, /\[Budget: \$0\.00 \/ \$5\.00 spent\]$/);
    assert.equal(seenSystems[0], seenSystems[1]);
});

test("budgeted routines include their cap on wakes and subagent reports include elapsed time", async (t) => {
    const userMessages: string[] = [];
    let spawned = false;
    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request);

            if (role === "user") {
                userMessages.push(text);
            }

            if (role === "user" && text.includes("spawn helper") && !spawned) {
                spawned = true;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("team", {
                            action: "start",
                            mode: "quick",
                            name: "scout",
                            message: "reply ok",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    t.after(() => app.close());

    const routineChat = await newSession(app);

    await app.spend.setSessionBudget(owner(app), routineChat, 2.5);
    const added = await app.schedules.add(routineChat, {
        text: "daily check",
        when: "every 1h",
        by: owner(app),
    });

    await app.schedules.runNow(routineChat, added.id, { owner: true });
    await waitUntil(() => userMessages.some((msg) => msg.includes("daily check")));
    const wake = userMessages.find((msg) => msg.includes("daily check"))!;

    assert.match(wake, /\[Routine budget: \$0\.00 \/ \$2\.50 spent\]$/);

    const parent = await newSession(app);

    await say(app, parent, "spawn helper");
    await waitUntil(() =>
        userMessages.some((msg) =>
            /\[subagent scout answered after \d+s, no reply needed\]/.test(msg),
        ),
    );
});
