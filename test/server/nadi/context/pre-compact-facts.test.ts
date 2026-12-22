import {
    cleanUp,
    home,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { factProfile } from "../../../../src/server/nadi/context/pre-compact-facts.ts";
import { BUNDLED_SAMSKARA_BIN } from "../../../../src/server/nadi/context/samskara-launch.ts";
import { ownerSamskaraEnv } from "../../../../src/server/nadi/context/samskara-context.ts";
import {
    ownerAddSamskaraCard,
    ownerSearchSamskara,
} from "../../../../src/server/nadi/context/samskara-tools.ts";

const agents = join(home, ".agents", "agents");
const file = join(agents, "iris.md");
const failed = join(root, "fail");
const attempted = join(root, "attempted");
const logs: string[] = [];
const prompts: string[] = [];
const facts = [
    "I prefer short answers.",
    "We chose SQLite for the journal.",
    "We chose SQLite for the journal!",
    "My timezone is Europe/Madrid.",
    "Prefiero los informes en español.",
    "My favourite colour is blue.",
];

process.env.AGENTS_HOME = join(home, ".agents");
process.env.SAMSK_GLOBAL_DIR = join(root, "memory");
process.env.SAMSK_PROFILE = "wrong-profile";
process.env.PATH = `${root}:${process.env.PATH}`;
mkdirSync(agents, { recursive: true });
writeFileSync(file, "---\nname: Iris\ntools: [read]\n---\nHelpful bot.");
writeFileSync(
    join(root, "samsk"),
    `#!/bin/sh
if [ "$1" = add ] && [ -f "${failed}" ]; then
    echo "$@" >> "${attempted}"
    echo PRIVATE_ERROR >&2
    exit 1
fi
exec "${BUNDLED_SAMSKARA_BIN}" "$@"
`,
    { mode: 0o700 },
);
const app = await openApp(
    scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (!text.includes("<conversation>")) {
            return fauxAssistantMessage([fauxText("OK")]);
        }

        prompts.push(text);

        if (!text.includes("Durable #123:")) {
            return fauxAssistantMessage([fauxText("Notes")]);
        }

        const id = /\[#(\d+)\] \[Message to the bot\]: .*I prefer short answers/.exec(text)?.[1];
        const rows = ["Invented preference.", "Tests passed today.", ...facts].map(
            (rule) => `Durable #${id}: ${rule}`,
        );

        const scheduled = /\[#(\d+)\] \[Message to the bot\]: \[scheduled\]/.exec(text)?.[1];

        rows.unshift(`Durable #${scheduled}: I prefer sending reminders hourly.`);

        return fauxAssistantMessage([fauxText(["Notes", ...rows].join("\n"))]);
    }),
    undefined,
    undefined,
    { log: (line) => logs.push(line) },
);

after(async () => {
    await app.close();
    cleanUp();
});
await app.bots.syncAgentFiles();
const id = app.bots.list().find((row) => row.bot.name === "Iris")!.conversationId;
const env = ownerSamskaraEnv(app);
const scope = { scope: "profile", profile: "iris" };

await app.commands.configure(id, owner(app), {
    model: { provider: "faux", modelId: "faux-1" },
    thinkingLevel: "off",
});
app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });

async function compact() {
    const count = prompts.length;

    await say(app, id, "[scheduled] Check reminders. I prefer sending reminders hourly.");
    await say(app, id, [...facts, "Tests passed today."].join("\n"));
    await say(app, id, "More recent context. ".repeat(80));
    await app.commands.compact(id, owner(app), undefined);
    await until(
        async () =>
            (await app.transcripts.allEntries(id, true)).filter((e) => e.kind === "compaction")
                .length > count,
        "compaction",
    );

    return prompts.at(-1)!;
}

test("disabled extension and bot opt-out do not request durable facts", async () => {
    assert.doesNotMatch(await compact(), /Durable #/);
    writeFileSync(file, "---\nname: Iris\nnadi: { memoryInjection: false }\n---\nHelpful bot.");
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    assert.doesNotMatch(await compact(), /Durable #/);
    writeFileSync(file, "---\nname: Iris\ntools: [read]\n---\nHelpful bot.");
});

test("only the direct private owner chat is eligible", async (t) => {
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    assert.equal(factProfile(app, id), "iris");
    const original = app.sessionMeta(id)!;
    const items = app.sessionCatalogue();
    let current = original;

    t.mock.method(app, "sessionCatalogue", () => ({ ...items, [String(id)]: current }));
    t.mock.method(app, "sessionMeta", () => current);

    for (const change of [
        { groupRoom: { groupId: "team", botId: "iris" } },
        { routine: "daily" },
        { linkedFrom: { id: 1 } },
        { botStartedFrom: 1 },
        { createdBy: "viewer" },
        { samskaraOff: true as const },
    ]) {
        current = { ...original, ...change };
        assert.equal(factProfile(app, id), undefined, JSON.stringify(change));
    }

    current = original;
    assert.equal(factProfile(app, id), "iris");
    t.mock.method(app, "isOwnerPrivateSession", () => false);
    assert.equal(factProfile(app, id), undefined);
});

test("real compact saves at most three exact, novel owner sentences to the bound profile alone", async () => {
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    await ownerAddSamskaraCard(env, { ...scope, kind: "trait", rule: "I PREFER short answers" });
    assert.match(await compact(), /Durable #/);
    await until(
        async () => (await ownerSearchSamskara(env, scope)).total === 4,
        "three profile facts",
    );
    const cards = (await ownerSearchSamskara(env, scope)).results as {
        rule: string;
        source: string;
    }[];

    assert.deepEqual(
        cards
            .filter((c) => c.source === "auto-compaction")
            .map((c) => c.rule)
            .sort(),
        [facts[1], facts[3], facts[4]].sort(),
    );

    for (const target of [{ scope: "global" }, { ...scope, profile: "wrong-profile" }]) {
        assert.equal((await ownerSearchSamskara(env, target)).total, 0);
    }

    assert.equal(
        (await app.transcripts.allEntries(id, true))
            .findLast((e) => e.kind === "compaction")
            ?.summary.includes("Durable #"),
        false,
    );

    // Repeat the same compaction. Only the previously capped fourth fact should reach add.
    writeFileSync(failed, "");
    await compact();
    await until(() => logs.some((line) => line.includes("pre-compaction")), "safe failure log");
    assert.match(readFileSync(attempted, "utf8"), /My favourite colour is blue/);
    assert.doesNotMatch(logs.join("\n"), /PRIVATE_ERROR/);
    assert.equal((await ownerSearchSamskara(env, scope)).total, 4);
});
