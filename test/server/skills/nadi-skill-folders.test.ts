// Extra skill folders without an app: precedence, the add-time refusals, the Computer translation and scan.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ComputerSkills } from "../../../src/server/nadi/skills/computer-skills.ts";
import { skillsIn } from "../../../src/server/work/files/env-files.ts";
import {
    checkFolderList,
    computerFolders,
    detectSkillFolders,
    FOLDER_LIMITS,
    folderStatus,
    usableFolders,
} from "../../../src/server/nadi/skills/skill-folders.ts";
import { loadSessionSkills } from "../../../src/server/nadi/skills/skills.ts";

const dir = mkdtempSync("/tmp/sk2a.");
const home = join(dir, "home");
const places = { home, dataDir: join(home, ".noid"), agentDir: join(home, ".pi", "agent") };
const defaults = [join(places.agentDir, "skills"), join(home, ".agents", "skills")];

after(() => {
    chmodSync(join(dir, "locked"), 0o700);
    rmSync(dir, { recursive: true, force: true });
});

function skill(folder: string, name: string): string {
    const file = join(folder, name, "SKILL.md");

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `---\nname: ${name}\ndescription: ${name} from ${folder}\n---\n`);

    return file;
}

const botFolder = join(dir, "bot-skills");
const globalFolder = join(dir, "global-skills");
const homeShared = skill(join(home, ".agents", "skills"), "shared");

skill(botFolder, "only-bot");
skill(globalFolder, "only-global");
const botWins = skill(botFolder, "shared");
const globalLoses = skill(globalFolder, "shared");

test("a bot folder beats ~/.agents/skills and a global folder loses to it; a missing one loads nothing", () => {
    const sources = {
        agentDir: places.agentDir,
        home,
        settingsPaths: [],
        defaultProjectTrust: "never" as const,
    };
    const file = (folders: object) =>
        loadSessionSkills(join(dir, "cwd"), { ...sources, ...folders }).find(
            ({ name }) => name === "shared",
        )?.filePath;
    const missing = join(dir, "not-there");

    assert.equal(file({}), homeShared);
    assert.equal(file({ botFolders: [missing, botFolder], globalFolders: [missing] }), botWins);
    assert.equal(file({ globalFolders: [globalFolder] }), homeShared);
    assert.notEqual(file({ globalFolders: [globalFolder] }), globalLoses);
    assert.deepEqual(
        loadSessionSkills(join(dir, "cwd"), { ...sources, globalFolders: [globalFolder] })
            .map(({ name }) => name)
            .sort(),
        ["only-global", "shared"],
    );
});

test("adding refuses home, Om's and Pi's folders, loaded places, files and folders past the scan bound", () => {
    // A directory named SKILL.md is not a skill: Pi's loader looks past it, so the bound must too.
    const masked = join(dir, "masked");
    const big = join(masked, "big");
    const plain = join(dir, "plain.md");

    mkdirSync(join(masked, "SKILL.md"), { recursive: true });
    mkdirSync(big);
    writeFileSync(plain, "x");

    for (let index = 0; index <= FOLDER_LIMITS.entries; index++) {
        writeFileSync(join(big, `f${index}`), "");
    }

    const refused = (path: string, why: RegExp) =>
        assert.throws(
            () => checkFolderList([path], places, defaults, 8),
            (
                error: Error & {
                    path?: string;
                },
            ) => why.test(error.message) && error.path === path,
        );

    refused("~", /home folder/);
    refused("/", /home folder/);
    refused("relative/skills", /absolute path/);
    refused(`${dir}/../x`, /absolute path/);
    refused("~/.noid/skills", /data folder/);
    refused("~/.pi/agent", /Pi's own folder/);
    refused("/etc", /system folder/);
    refused("~/.agents/skills/team", /already loaded/);
    refused(plain, /a file/);
    refused(big, /Too large/);
    refused(masked, /Too large/);
    assert.throws(() => checkFolderList([botFolder, botFolder], places, defaults, 8), /already/);
    // A parent after its child overlaps as much as a child after its parent.
    assert.throws(
        () =>
            checkFolderList(
                [join(dir, "profile-skills", "builder"), join(dir, "profile-skills")],
                places,
                defaults,
                8,
            ),
        /already/,
    );
    assert.throws(
        () => checkFolderList(Array(9).fill(botFolder), places, defaults, 8),
        /at most 8/,
    );
    assert.deepEqual(checkFolderList(["/opt/not-yet"], places, defaults, 8), ["/opt/not-yet"]);
    // A hand-edited list is checked again when it is loaded, and a file there is never a folder.
    assert.deepEqual(usableFolders(["~", botFolder, 3, "~/.noid", plain], places, 8), [botFolder]);
});

test("Computer folders go through the longest bind; an unbound or unreadable one is skipped, the rest load", async () => {
    const profiles = join(dir, "profile-skills");
    const builder = join(profiles, "builder");
    const locked = join(dir, "locked");

    skill(builder, "coaching");
    skill(join(profiles, "reviewer"), "taxes");
    mkdirSync(locked, { mode: 0o000 });
    chmodSync(locked, 0o000);

    const binds = [
        { source: profiles, target: "/opt/profile-skills" },
        { source: builder, target: "/opt/builder" },
    ];

    assert.deepEqual(computerFolders({ bot: [builder, join(dir, "unbound")], global: [] }, binds), {
        bot: ["/opt/builder"],
        global: [],
    });

    // The container's paths are the host's here: the scan itself is what is checked.
    const env = new NodeExecutionEnv({ cwd: dir });
    const names = async (folders: string[], optional = new Set(folders)) =>
        (await skillsIn(env, folders, context, optional)).map(({ name, filePath }) => [
            name,
            filePath,
        ]);

    assert.deepEqual(await names([locked, builder]), [
        ["coaching", join(builder, "coaching", "SKILL.md")],
    ]);
    await assert.rejects(names([locked, builder], new Set()));

    // Two bots in one folder: the cache is keyed by their folders. An unreadable one is recorded for its row.
    const skills = new ComputerSkills(async () => [{ source: dir, target: dir }]);
    const of = async (bot: string[]) =>
        (await skills.resources(env, join(dir, "cwd"), { bot, global: [] }).skills()).map(
            ({ name }) => name,
        );

    assert.deepEqual(await of([builder, locked]), ["coaching"]);
    assert.deepEqual([...skills.unreadable], [locked]);
    assert.deepEqual(await of([join(profiles, "reviewer")]), ["taxes"]);
});

function detectMockApp(saved: string[]) {
    return {
        config: {
            skillFolders: { revision: 1, folders: saved },
            saveSkillFolders: () => {},
            externalSkillsDir: undefined,
            saveExternalSkillsDir: () => {},
            trustedSkillSources: [],
        },
        skillSources: () => ({
            agentDir: places.agentDir,
            home,
            settingsPaths: [],
            defaultProjectTrust: "never" as const,
        }),
        skillFolderPlaces: () => places,
        defaultSkillDirs: () => defaults,
        computerSkillBinds: async () => [],
        computerSkillsUnreadable: () => new Set<string>(),
        checkSkillFolders: () => [],
        invalidateSkillPickers: () => {},
    };
}

test("detectSkillFolders finds known harness libraries, skips symlinks and __pycache__ overflow, and marks built-in/saved", () => {
    skill(join(home, ".hermes", "skills"), "hermes-a");
    skill(join(home, ".claude", "skills"), "claude-a");
    mkdirSync(join(home, ".claude", "skills", "__pycache__"), { recursive: true });

    for (let i = 0; i <= FOLDER_LIMITS.entries; i++) {
        writeFileSync(join(home, ".claude", "skills", "__pycache__", `m${i}.pyc`), "");
    }

    assert.equal(folderStatus(join(home, ".claude", "skills")), "ok");

    // Symlinked harness folder is ignored by detectSkillFolders.
    const outside = join(dir, "codex-target");

    skill(outside, "codex-a");
    mkdirSync(join(home, ".codex"), { recursive: true });
    symlinkSync(outside, join(home, ".codex", "skills"));

    const first = detectSkillFolders(detectMockApp([])).candidates;

    assert.deepEqual(
        first.map(({ path, label, skills, builtin, alreadyConfigured }) => ({
            path,
            label,
            skills,
            builtin,
            alreadyConfigured,
        })),
        [
            {
                path: "~/.hermes/skills",
                label: "Hermes skills",
                skills: 1,
                builtin: false,
                alreadyConfigured: false,
            },
            {
                path: "~/.claude/skills",
                label: "Claude Code skills",
                skills: 1,
                builtin: false,
                alreadyConfigured: false,
            },
            {
                path: "~/.agents/skills",
                label: "Shared agent skills",
                skills: 1,
                builtin: true,
                alreadyConfigured: true,
            },
        ],
    );

    const second = detectSkillFolders(detectMockApp(["~/.hermes/skills"])).candidates;

    assert.equal(second.find((c) => c.path === "~/.hermes/skills")?.alreadyConfigured, true);
    assert.equal(second.find((c) => c.path === "~/.claude/skills")?.alreadyConfigured, false);
});

test("detectSkillFolders skips nested symlinks (dir, SKILL.md, loop) without following them", () => {
    const nestedOutside = join(dir, "nested-outside-skill");

    mkdirSync(nestedOutside, { recursive: true });
    writeFileSync(
        join(nestedOutside, "SKILL.md"),
        "---\nname: escaped-skill\ndescription: Outside\n---\n",
    );
    symlinkSync(nestedOutside, join(home, ".hermes", "skills", "escaped-dir"));
    mkdirSync(join(home, ".hermes", "skills", "escaped-file"), { recursive: true });
    symlinkSync(
        join(nestedOutside, "SKILL.md"),
        join(home, ".hermes", "skills", "escaped-file", "SKILL.md"),
    );
    symlinkSync(join(home, ".hermes", "skills"), join(home, ".hermes", "skills", "self-loop"));

    const hermes = detectSkillFolders(detectMockApp([])).candidates.find(
        (c) => c.path === "~/.hermes/skills",
    );

    assert.deepEqual(hermes && { skills: hermes.skills, sample: hermes.sample }, {
        skills: 1,
        sample: ["hermes-a"],
    });
});
