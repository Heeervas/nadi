// Trusting a folder of others' skills (`request_capability` kind skill-source) and giving them to bots: only the
// owner's yes writes, what is written is what the card showed, and Om's bot_update gives only trusted skills.
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    loadTools,
    modelTexts,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    agentFilePolicy,
    agentFrontmatter,
} from "../../../src/server/nadi/agent-files/agent-files.ts";
import { agentFileRevision } from "../../../src/server/nadi/agent-files/agent-file-edit.ts";
import { saveDownloadsFolder } from "../../../src/server/nadi/skills/skill-folders.ts";
import { placeSkillSource, scanSkillSource } from "../../../src/server/nadi/skills/skill-source.ts";

process.env.NOID_DOCKER = "false";

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool: ${text}`)]);
    }

    const call = /^call (\w+) (.*)$/s.exec(text);

    return call === null
        ? fauxAssistantMessage([fauxText("ok")])
        : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
              stopReason: "toolUse",
          });
};

let app: App;
let om: ConversationId;
const downloads = join(home, "external-skills");

before(async () => {
    const installed = join(home, ".agents", "skills", "notes");

    mkdirSync(installed, { recursive: true });
    writeFileSync(
        join(installed, "SKILL.md"),
        "---\nname: notes\ndescription: Notes\n---\nTake notes.\n",
    );
    app = await openApp(scriptedModel(route), join(root, "skill-trust"), undefined, {
        mainBot: true,
    });
    om = app.bots.list().find((each) => each.bot.main)!.conversationId;
    // Om works on the Computer; its Downloads folder is shared with the host one.
    app.computer.activeBindMounts = async () => [
        { source: join(home, "Downloads"), target: "/home/om/Downloads", mode: "rw" },
    ];
    await app.commands.configure(om, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    await loadTools(app, om, "request_capability", "bot_update");
});

after(async () => {
    await app.close();
    cleanUp();
});

/** How Om, on the Computer, sees a host folder under Downloads. */
const seen = (path: string) => path.replace(join(home, "Downloads"), "/home/om/Downloads");

/** A downloaded folder holding one skill per name. */
function source(name: string, skills: string[]): string {
    const folder = join(home, "Downloads", name);

    for (const skill of skills) {
        mkdirSync(join(folder, skill), { recursive: true });
        writeFileSync(
            join(folder, skill, "SKILL.md"),
            `---\nname: ${skill}\ndescription: ${skill} skill\n---\nDo it.\n`,
        );
    }

    return folder;
}

async function send(text: string) {
    const { submissionId } = await app.commands.submit(om, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);

    return (await modelTexts(app, om)).at(-1) ?? "";
}

/** Om asks to trust `path` (or batch `paths[]`); the owner answers `decision` on the card (after `meanwhile`, if any). */
async function ask(
    path: string | string[],
    decision: string,
    bots?: string[],
    meanwhile?: () => void,
) {
    const call = {
        kind: "skill-source",
        ...(Array.isArray(path) ? { paths: path.map(seen) } : { name: seen(path) }),
        reason: "Brand work",
        ...(bots && { bots }),
    };
    const turn = send(`call request_capability ${JSON.stringify(call)}`);

    await until(() => app.approvals.forConversation(om).length > 0, "trust card");
    const card = app.approvals.forConversation(om)[0]!;

    meanwhile?.();
    await app.answerApproval(card.id, true, owner(app), false, { decision });

    return { card, reply: await turn };
}

/** The skills a bot's agent file gives its new chats: `skills` (only these) or `excludeSkills` (all but these). */
function skillsOf(file: string) {
    const { skills, excludeSkills } = agentFilePolicy(
        agentFrontmatter(readFileSync(file, "utf8")).frontmatter,
    ).toolSelection;

    return { skills: skills && [...skills].sort(), excludeSkills };
}

async function fileBot(name: string, skills?: string[]) {
    const made = await app.bots.createWithFile(
        owner(app),
        { name, role: `${name} work`, kind: "host", folder: work },
        skills === undefined ? undefined : { skills },
    );

    return { id: made.id as ConversationId, file: made.file };
}

test("Reject writes nothing; Trust and give copies what the card showed and gives it to the bot", async () => {
    app.config.saveExternalSkillsDir(downloads);
    const designer = await fileBot("Designer", ["notes"]);
    const brand = source("brand-kit", ["brand", "palette"]);
    const rejected = await ask(brand, "Reject", ["Designer"]);

    assert.match(rejected.card.form!.text ?? "", /Skills \(2\): brand \(brand skill\), palette/);
    assert.match(rejected.card.form!.text ?? "", /Copied to: .*external-skills\/brand-kit/);
    assert.match(rejected.reply, /did not trust/);
    assert.equal(existsSync(join(downloads, "brand-kit")), false);
    assert.equal(app.config.trustedSkillSources.length, 0);

    const given = await ask(brand, "Trust and give to Designer", ["Designer"]);
    const copy = join(downloads, "brand-kit");

    assert.match(given.reply, /Gave them to Designer/);
    assert.equal(
        readFileSync(join(copy, "brand", "SKILL.md"), "utf8"),
        readFileSync(join(brand, "brand", "SKILL.md"), "utf8"),
    );
    assert.deepEqual(
        app.config.trustedSkillSources.map((each) => [each.path, each.skills]),
        [[copy, ["brand", "palette"]]],
    );
    assert.match(readFileSync(designer.file, "utf8"), /external-skills\/brand-kit/);
    assert.deepEqual(skillsOf(designer.file).skills, ["brand", "notes", "palette"]);
});

test("a folder that changes after the card, or holds a link, is never trusted; a taken name is not replaced", async () => {
    const kit = source("type-kit", ["type"]);
    const changed = await ask(kit, "Trust only", undefined, () =>
        writeFileSync(join(kit, "type", "SKILL.md"), "---\nname: type\n---\nSomething else.\n"),
    );

    assert.match(changed.reply, /changed after the owner saw it/);
    assert.equal(existsSync(join(downloads, "type-kit")), false);
    assert.equal(
        app.config.trustedSkillSources.some((each) => each.skills.includes("type")),
        false,
    );

    // Soft copied-import skipping: links are skipped with a card warning and excluded from copy; ignored dirs don't count.
    const linked = source("linked-kit", ["linked"]);

    symlinkSync("/etc/hostname", join(linked, "linked", "notes.txt"));
    mkdirSync(join(linked, ".git", "objects"), { recursive: true });
    writeFileSync(join(linked, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(linked, "__pycache__"), { recursive: true });
    writeFileSync(join(linked, "__pycache__", "x.pyc"), "bin");
    const copiedLink = await ask(linked, "Trust only");

    assert.match(
        copiedLink.card.form!.text ?? "",
        /⚠ Skipped links\/special files \(1\): linked\/notes\.txt/,
    );
    assert.match(copiedLink.reply, /Trusted .*linked-kit/);
    assert.equal(existsSync(join(downloads, "linked-kit", "linked", "notes.txt")), false);
    assert.equal(existsSync(join(downloads, "linked-kit", ".git")), false);
    assert.equal(existsSync(join(downloads, "linked-kit", "__pycache__")), false);

    // Strict in-place refusal: when trusting in place (downloads unset), symlinks are still refused with no card.
    app.config.saveExternalSkillsDir(undefined);
    assert.match(
        await send(
            `call request_capability ${JSON.stringify({ kind: "skill-source", name: seen(linked), reason: "in-place" })}`,
        ),
        /link or special file/,
    );
    assert.equal(app.approvals.forConversation(om).length, 0);
    app.config.saveExternalSkillsDir(downloads);

    // Another folder already called type-kit keeps its content: the copy takes the next name.
    mkdirSync(join(downloads, "type-kit"), { recursive: true });
    writeFileSync(join(downloads, "type-kit", "mine.txt"), "keep");
    const kept = await ask(kit, "Trust only");

    assert.match(kept.reply, /Trusted .*type-kit-2/);
    assert.equal(readFileSync(join(downloads, "type-kit", "mine.txt"), "utf8"), "keep");
});

test("bot_update gives trusted or installed skills without a card, never others, and keeps 'all skills' bots open", async () => {
    const writer = await fileBot("Writer");
    const refused = await send(
        `call bot_update ${JSON.stringify({ name: "Writer", addSkills: ["unknown-skill"] })}`,
    );

    assert.match(refused, /neither installed nor in a folder the owner trusted/);

    await send(`call bot_update ${JSON.stringify({ name: "Writer", addSkills: ["palette"] })}`);
    const file = readFileSync(writer.file, "utf8");

    assert.match(file, /external-skills\/brand-kit/);
    assert.doesNotMatch(
        file,
        /^\s*skills:/m,
        "a bot with every skill gets no list that would narrow it",
    );
    assert.equal(app.approvals.forConversation(om).length, 0);

    await send(`call bot_update ${JSON.stringify({ name: "Writer", removeSkills: ["palette"] })}`);
    assert.deepEqual(skillsOf(writer.file), { skills: undefined, excludeSkills: ["palette"] });
});

test("review guards: Computer symlink escape, symlinked target ancestor, non-string downloads, parent folder, Om target, root SKILL.md", async () => {
    // M1a: Computer bot tries to escape its rw bind through an intermediate symlink to a host dir outside the bind.
    const outside = join(home, "private-host");

    mkdirSync(join(outside, "secret-skill"), { recursive: true });
    writeFileSync(
        join(outside, "secret-skill", "SKILL.md"),
        "---\nname: secret-skill\n---\nPrivate.\n",
    );
    symlinkSync(outside, join(home, "Downloads", "jump"));
    assert.match(
        await send(
            `call request_capability ${JSON.stringify({ kind: "skill-source", name: "/home/om/Downloads/jump/secret-skill", reason: "escape" })}`,
        ),
        /not in a folder the Computer shares|crosses a link/,
    );
    assert.equal(app.approvals.forConversation(om).length, 0);

    // M1b: downloads dir symlinked into Nadi's data dir is refused even when the child target does not exist yet.
    const dataLink = join(home, "link-to-data");

    symlinkSync(app.dataDir, dataLink);
    app.config.saveExternalSkillsDir(dataLink);
    const plain = source("plain-kit", ["plain"]);

    assert.match(
        await send(
            `call request_capability ${JSON.stringify({ kind: "skill-source", name: seen(plain), reason: "copy" })}`,
        ),
        /Cannot copy .*Not Nadi's data folder/,
    );
    assert.equal(app.approvals.forConversation(om).length, 0);

    // M1b post-await: swapping downloads to a symlink during the approval wait aborts without writing.
    const swapped = join(home, "swap-downloads");

    mkdirSync(swapped, { recursive: true });
    app.config.saveExternalSkillsDir(swapped);
    const swapReply = await ask(plain, "Trust only", undefined, () => {
        rmSync(swapped, { recursive: true });
        symlinkSync(app.dataDir, swapped);
    });

    assert.match(swapReply.reply, /Nothing was trusted/);
    assert.equal(existsSync(join(app.dataDir, "plain-kit")), false);
    app.config.saveExternalSkillsDir(downloads);

    // M2: omitted or non-string folder in PUT /api/skill-folders/downloads rejects with 400 and keeps the setting.
    assert.throws(() => saveDownloadsFolder(app, {}), /Send folder as a string/);
    assert.throws(() => saveDownloadsFolder(app, { folder: null }), /Send folder as a string/);
    assert.equal(app.config.externalSkillsDir, downloads);

    // m2: naming Om in bots is refused before any card.
    assert.match(
        await send(
            `call request_capability ${JSON.stringify({ kind: "skill-source", name: seen(plain), reason: "self", bots: ["Om"] })}`,
        ),
        /Settings → Skill folders/,
    );
    assert.equal(app.approvals.forConversation(om).length, 0);

    // m5: root-level SKILL.md without frontmatter name uses the folder basename, never ".".
    const solo = join(home, "Downloads", "solo-skill");

    mkdirSync(solo, { recursive: true });
    writeFileSync(join(solo, "SKILL.md"), "Do solo work.\n");
    const soloReply = await ask(solo, "Trust only");

    assert.match(soloReply.reply, /Trusted .*solo-skill.*: solo-skill\./);

    // m1: bot already holding parent ~/external-skills gets the skill without duplicate-folder 400.
    const parentBot = await fileBot("ParentBot", ["notes"]);

    await app.toolPolicies.save(owner(app), parentBot.id, {
        revision: agentFileRevision(readFileSync(parentBot.file, "utf8")),
        skillFolders: ["~/external-skills"],
    });
    const gave = await send(
        `call bot_update ${JSON.stringify({ name: "ParentBot", addSkills: ["solo-skill"] })}`,
    );

    assert.match(gave, /Gave ParentBot solo-skill/);
    assert.deepEqual(skillsOf(parentBot.file).skills, ["notes", "solo-skill"]);
});

test("copied imports stay world-readable under umask 0077 and batch paths[] trusts multiple colliding basenames in one card", async () => {
    // P0 #3: copied dirs (0755), regular files (0644), and scripts (0755) defeat nadi.service umask 077.
    const umaskDownloads = join(home, "umask-skills");
    const kit = source("perm-kit", ["perm"]);
    const scriptPath = join(kit, "perm", "run.sh");

    writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
    chmodSync(join(kit, "perm", "SKILL.md"), 0o600);
    chmodSync(scriptPath, 0o700);
    app.config.saveExternalSkillsDir(umaskDownloads);

    const prevUmask = process.umask(0o077);

    try {
        const res = await ask(kit, "Trust only");

        assert.match(res.reply, /Trusted .*umask-skills\/perm-kit/);
    } finally {
        process.umask(prevUmask);
    }

    const copiedRoot = join(umaskDownloads, "perm-kit");

    assert.equal(statSync(umaskDownloads).mode & 0o777, 0o755);
    assert.equal(statSync(copiedRoot).mode & 0o777, 0o755);
    assert.equal(statSync(join(copiedRoot, "perm")).mode & 0o777, 0o755);
    assert.equal(statSync(join(copiedRoot, "perm", "SKILL.md")).mode & 0o777, 0o644);
    assert.equal(statSync(join(copiedRoot, "perm", "run.sh")).mode & 0o777, 0o755);

    // Batch paths[]: two folders both named `skills` allocate distinct targets (`skills` and `skills-2`) in one card.
    app.config.saveExternalSkillsDir(downloads);
    const first = source("repo-a/skills", ["alpha"]);
    const second = source("repo-b/skills", ["beta"]);
    const batchBot = await fileBot("BatchBot", ["notes"]);

    // Mid-wait mutation of second folder aborts atomically without writing either target.
    const aborted = await ask([first, second], "Trust only", undefined, () =>
        writeFileSync(join(second, "beta", "SKILL.md"), "---\nname: beta\n---\nChanged.\n"),
    );

    assert.match(aborted.reply, /Nothing was trusted:.*changed after the owner saw it/);
    assert.equal(existsSync(join(downloads, "skills")), false);
    assert.equal(existsSync(join(downloads, "skills-2")), false);

    // Approve batch: one card covers both, copies to `skills` and `skills-2`, and assigns both to BatchBot.
    const approved = await ask([first, second], "Trust and give to BatchBot", ["BatchBot"]);

    assert.match(approved.card.form!.title ?? "", /asks to trust 2 skill folders/);
    assert.match(approved.card.form!.text ?? "", /Copied to: .*external-skills\/skills\b/);
    assert.match(approved.card.form!.text ?? "", /Copied to: .*external-skills\/skills-2\b/);
    assert.match(approved.reply, /Gave them to BatchBot/);
    assert.equal(existsSync(join(downloads, "skills", "alpha", "SKILL.md")), true);
    assert.equal(existsSync(join(downloads, "skills-2", "beta", "SKILL.md")), true);
    assert.deepEqual(skillsOf(batchBot.file).skills, ["alpha", "beta", "notes"]);
});

test("strict in-place trust and destination replay do not ignore .git/node_modules, while copied import skips them", async () => {
    const strictKit = source("strict-ignored-kit", ["strict-one"]);

    mkdirSync(join(strictKit, ".git"), { recursive: true });
    writeFileSync(join(strictKit, ".git", "config"), "v1\n");

    const copiedScan = scanSkillSource(strictKit, { skipSpecial: true });
    const strictScan = scanSkillSource(strictKit, { skipSpecial: false });

    assert.notEqual(copiedScan.manifest, strictScan.manifest);

    // Strict in-place verification notices changes inside .git between card and approval.
    app.config.saveExternalSkillsDir(undefined);

    try {
        const mutated = await ask(strictKit, "Trust only", undefined, () =>
            writeFileSync(join(strictKit, ".git", "config"), "v2\n"),
        );

        assert.match(mutated.reply, /changed after the owner saw it/);
    } finally {
        app.config.saveExternalSkillsDir(downloads);
    }

    // Replayed destination check refuses a target that gained a node_modules entry after copy.
    const replayTarget = join(downloads, "replay-strict-check");

    placeSkillSource(strictKit, replayTarget, copiedScan.manifest);
    assert.equal(existsSync(join(replayTarget, ".git")), false);
    mkdirSync(join(replayTarget, "node_modules"), { recursive: true });
    writeFileSync(join(replayTarget, "node_modules", "planted.js"), "evil\n");
    assert.throws(
        () => placeSkillSource(strictKit, replayTarget, copiedScan.manifest),
        /is taken; ask again/,
    );
});
