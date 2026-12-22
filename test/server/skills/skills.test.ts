// Pi's skills: the places a session finds them, which of a name wins, project trust, and that it matches Pi's CLI.
import {
    type App,
    cleanUp,
    home,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import fs, {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
    DefaultResourceLoader,
    ProjectTrustStore,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createHandler } from "../../../src/server/http.ts";
import {
    loadSessionSkills,
    readProjectTrust,
    saveProjectTrust,
    skillCategory,
    skillCategoryRoots,
    skillSourceKind,
    type SkillSources,
    type TrustChoice,
} from "../../../src/server/nadi/skills/skills.ts";

/** The system prompt of the newest request to Pi, its sections as JSON. */
let prompt = "";

const route: FauxResponseStep = (context) => {
    prompt = JSON.stringify(
        (context.messages as { role: string; sections?: Record<string, string> }[])
            .filter((message) => message.role === "system")
            .map((message) => message.sections ?? {}),
    );

    return fauxAssistantMessage([fauxText(`echo: ${lastText(context as never).text}`)]);
};

let app: App | undefined;

/** The app, opened by the first test that needs it. */
const started = async () =>
    (app ??= await openApp(scriptedModel(route), join(root, "skills-data")));

after(async () => {
    await app?.close();
    cleanUp();
});

/** A skill folder `name` in `folder`, described as `description`. */
function skill(folder: string, name: string, description = `The ${name} skill.`): void {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(
        join(folder, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${description}\n---\nThe steps of ${name}.\n`,
    );
}

/**
 * A home folder with Pi's folder in it, and a git repository in it whose session folder is `repo/app`. Skills in every
 * place: `.agents/skills` above the repository (never read), in it, and in the session's folder; the project's
 * `.pi/skills`; a folder named in Pi's settings; Pi's `skills/`; and the home folder's `.agents/skills`.
 */
function fixture() {
    const base = realpathSync(mkdtempSync(join(root, "skills-")));
    const own = join(base, "home");
    const agentDir = join(own, ".pi", "agent");
    const outside = join(own, "code");
    const repo = join(outside, "repo");
    const cwd = join(repo, "app");
    const extra = join(base, "extra");

    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    skill(join(outside, ".agents", "skills"), "outside");
    skill(join(repo, ".agents", "skills"), "repo-wide");
    skill(join(cwd, ".agents", "skills"), "here");
    skill(join(cwd, ".pi", "skills"), "pi-project");
    skill(extra, "from-settings");
    skill(join(agentDir, "skills"), "pi-user");
    skill(join(own, ".agents", "skills"), "everywhere");

    const sources: SkillSources = {
        agentDir,
        home: own,
        settingsPaths: [extra],
        defaultProjectTrust: "ask",
    };

    return { base, home: own, agentDir, repo, cwd, extra, sources };
}

const names = (cwd: string, sources: SkillSources) =>
    loadSessionSkills(cwd, sources)
        .map((each) => each.name)
        .sort();

test("a project's .agents/skills load only when Pi trusts the project", () => {
    const { agentDir, repo, cwd, sources } = fixture();
    const always: SkillSources = { ...sources, defaultProjectTrust: "always" };
    const never: SkillSources = { ...sources, defaultProjectTrust: "never" };
    const projectOnes = ["here", "repo-wide"];
    const has = (list: string[]) => projectOnes.every((name) => list.includes(name));
    const lacks = (list: string[]) => projectOnes.every((name) => !list.includes(name));

    // Nobody decided: Pi would ask, and Nadi cannot. The rest still load.
    assert.ok(lacks(names(cwd, sources)));
    assert.deepEqual(names(cwd, sources), ["everywhere", "from-settings", "pi-project", "pi-user"]);
    assert.ok(has(names(cwd, always)), "defaultProjectTrust: always trusts an undecided project");
    assert.ok(lacks(names(cwd, never)));
    // Told no, as by defaultProjectTrust "never", its .pi/skills stay out too, as in Pi.
    assert.ok(!names(cwd, never).includes("pi-project"));

    // A decision for the repository counts for the folders in it, and wins over the default.
    new ProjectTrustStore(agentDir).set(repo, true);
    assert.ok(has(names(cwd, sources)));
    assert.ok(has(names(cwd, never)));
    new ProjectTrustStore(agentDir).set(cwd, false);
    assert.ok(lacks(names(cwd, always)), "the nearest decision wins");
    assert.ok(!names(cwd, always).includes("pi-project"), "a saved no keeps .pi/skills out too");
});

test("an unreadable trust store trusts no project", () => {
    const { agentDir, cwd, sources } = fixture();

    writeFileSync(join(agentDir, "trust.json"), "{ not json");
    assert.ok(!names(cwd, { ...sources, defaultProjectTrust: "always" }).includes("here"));
});

test("a skill linked into two places is listed once", () => {
    const { home: own, agentDir, cwd, sources } = fixture();

    // As Omarchy installs its skills: links in both ~/.pi/agent/skills and ~/.agents/skills to one folder.
    const shared = join(own, "shared-skills", "linked");

    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "SKILL.md"), "---\ndescription: A shared skill.\n---\n");
    symlinkSync(shared, join(agentDir, "skills", "linked"));
    symlinkSync(shared, join(own, ".agents", "skills", "other-name"));

    // Different fallback names: first-name-wins alone would let both through.
    const found = names(cwd, sources);

    assert.ok(found.includes("linked"));
    assert.ok(!found.includes("other-name"));
});

test("Host discovery reads a listed SKILL.md once even when the setting repeats its folder", (t) => {
    const { cwd, extra, sources } = fixture();
    const target = join(extra, "from-settings", "SKILL.md");
    let reads = 0;
    const read = fs.readFileSync;
    const reading = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        if (args[0] === target) {
            reads++;
        }

        return read(...args);
    });

    syncBuiltinESMExports();

    try {
        const skills = loadSessionSkills(cwd, { ...sources, settingsPaths: [extra, extra] });

        assert.equal(skills.find(({ name }) => name === "from-settings")?.filePath, target);
        assert.equal(reads, 1);
    } finally {
        reading.mock.restore();
        syncBuiltinESMExports();
    }
});

/** The skills Pi's CLI loads in `cwd`: its resource loader, with `home` as the home folder. */
async function cliSkills(cwd: string, home: string, agentDir: string, trusted: boolean) {
    const before = process.env.HOME;

    process.env.HOME = home;

    try {
        const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
        const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });

        await loader.reload();

        return loader.getSkills().skills;
    } finally {
        if (before === undefined) {
            delete process.env.HOME;
        } else {
            process.env.HOME = before;
        }
    }
}

test("a session has the skills Pi's CLI has in the same folder, the same one of each name", async () => {
    const { home: own, agentDir, repo, cwd, extra, sources } = fixture();
    const found = (skills: { name: string; filePath: string }[]) =>
        skills
            .map(({ name, filePath }) => ({ name, filePath }))
            .sort((a, b) => a.name.localeCompare(b.name));

    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills: [extra] }));
    // Names in several places, so the comparison covers which one wins.
    skill(join(own, ".agents", "skills"), "pi-user", "The home folder's, shadowed by Pi's own.");
    skill(join(agentDir, "skills"), "from-settings", "Pi's folder's, shadowed by the settings'.");
    skill(join(repo, ".agents", "skills"), "here", "The repository's, shadowed by the nearer one.");
    skill(join(cwd, ".agents", "skills"), "pi-project", "Shadowed by the project's .pi/skills.");

    // Untrusted, the CLI skips the project's .pi/skills too, which Nadi keeps: compare without it.
    const untrusted = loadSessionSkills(cwd, sources).filter((each) => each.name !== "pi-project");

    assert.deepEqual(found(untrusted), found(await cliSkills(cwd, own, agentDir, false)));
    new ProjectTrustStore(agentDir).set(cwd, true);
    assert.deepEqual(
        found(loadSessionSkills(cwd, sources)),
        found(await cliSkills(cwd, own, agentDir, true)),
    );
    // Told not to trust it: exactly the CLI's, .pi/skills left out as well.
    new ProjectTrustStore(agentDir).set(cwd, false);
    assert.deepEqual(
        found(loadSessionSkills(cwd, sources)),
        found(await cliSkills(cwd, own, agentDir, false)),
    );
});

test("the skills setting's exclusions, inclusions, and relative paths work as in Pi's CLI", async () => {
    const { base, home: own, agentDir, cwd, sources } = fixture();
    const [theirs, mine, plus] = ["theirs", "mine", "plus"].map((name) => join(base, name)) as [
        string,
        string,
        string,
    ];
    const found = (skills: { name: string; filePath: string }[]) =>
        skills
            .map(({ name, filePath }) => ({ name, filePath }))
            .filter((each) => each.name !== "pi-project")
            .sort((a, b) => a.name.localeCompare(b.name));

    skill(theirs, "teach", "Theirs, taken out by -path.");
    skill(mine, "teach", "Mine.");
    skill(plus, "off");
    skill(plus, "back");
    skill(join(agentDir, "relative"), "from-agent-dir");
    skill(join(agentDir, "skills"), "auto-off");

    const settingsPaths = [
        theirs,
        mine,
        plus,
        "relative",
        `-${join(theirs, "teach")}`,
        // Globstars do not cross hidden parents, and TMPDIR may be such a path.
        `!${plus}/**`,
        `+${join(plus, "back")}`,
        "!**/skills/auto-off/**",
        `-${join(own, ".agents", "skills", "everywhere", "SKILL.md")}`,
    ];

    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills: settingsPaths }));

    const ours = found(loadSessionSkills(cwd, { ...sources, settingsPaths }));

    assert.deepEqual(ours, found(await cliSkills(cwd, own, agentDir, false)));
    assert.deepEqual(
        ours
            .map((each) => each.name)
            .filter((name) => !["pi-user", "from-settings"].includes(name)),
        ["back", "from-agent-dir", "teach"],
    );
});

test("a session lists them as /skill: commands and in its system prompt", async () => {
    const project = realpathSync(mkdtempSync(join(root, "skills-project-")));

    mkdirSync(join(project, ".git"));
    skill(join(home, ".agents", "skills"), "everywhere");
    skill(join(project, ".agents", "skills"), "here");
    new ProjectTrustStore(process.env.PI_CODING_AGENT_DIR!).set(project, true);
    const app = await started();
    const id = await newSession(app, project);

    assert.deepEqual(
        app
            .skillCommands(id)
            .map((each) => each.name)
            .sort(),
        [
            "agent-team-orchestration",
            "channel-copywriting",
            "code-review-and-change-brief",
            "everywhere",
            "here",
            "om",
            "radar-design",
            "skill-optimizer",
            "source-backed-research",
            "systematic-debugging",
            "web-monitoring",
            "workspace-organization",
        ],
    );
    await say(app, id, "hello");
    assert.match(prompt, /- everywhere: The everywhere skill\./);
    assert.match(prompt, /- here: The here skill\./);
    // The folder is named once, as <folder>/<name>/SKILL.md (relative to cwd with sharedPromptCache on by default).
    assert.ok(prompt.includes(join(".agents", "skills", "<name>", "SKILL.md")));
    await say(app, id, "/skill:here do the thing");
    assert.match((await modelTexts(app, id)).join("\n"), /<skill name=\\"here\\" location=/);
});

/** Pi's own answers to "trust this project?", from the CLI's code (the package does not export it). */
async function piTrustOptions(cwd: string) {
    const index = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const manager = (await import(
        pathToFileURL(join(dirname(index), "core", "trust-manager.js")).href
    )) as {
        getProjectTrustOptions: (cwd: string) => {
            label: string;
            updates: { path: string; decision: boolean | null }[];
        }[];
    };

    return manager.getProjectTrustOptions(cwd);
}

test("each answer saves what Pi's /trust saves, and decides which skills load", async () => {
    const { cwd, sources } = fixture();
    const options = await piTrustOptions(cwd);
    const piLabel: Record<TrustChoice, (label: string) => boolean> = {
        trust: (label) => label === "Trust",
        "trust-parent": (label) => label.startsWith("Trust parent folder"),
        distrust: (label) => label === "Do not trust",
    };
    const has = (agentDir: string) =>
        loadSessionSkills(cwd, { ...sources, agentDir }).some((each) => each.name === "here");

    for (const choice of ["trust", "trust-parent", "distrust"] as const) {
        // Both stores start with decisions for this folder and the one above it, which an answer may replace.
        const ours = realpathSync(mkdtempSync(join(root, "trust-ours-")));
        const pis = realpathSync(mkdtempSync(join(root, "trust-pi-")));
        const before = [
            { path: cwd, decision: false },
            { path: dirname(cwd), decision: false },
        ];

        new ProjectTrustStore(ours).setMany(before);
        new ProjectTrustStore(pis).setMany(before);
        saveProjectTrust(cwd, ours, choice);
        new ProjectTrustStore(pis).setMany(
            options.find((option) => piLabel[choice](option.label))!.updates,
        );
        assert.equal(
            readFileSync(join(ours, "trust.json"), "utf8"),
            readFileSync(join(pis, "trust.json"), "utf8"),
            choice,
        );
        assert.equal(has(ours), choice !== "distrust", choice);
        assert.equal(readProjectTrust(cwd, { ...sources, agentDir: ours }).ask, false);
    }
});

test("a folder reached through a link is trusted as the folder it is", () => {
    const { base, agentDir, repo, cwd, sources } = fixture();
    const link = join(base, "link");

    symlinkSync(cwd, link);
    assert.equal(readProjectTrust(link, sources).folder, cwd);
    saveProjectTrust(link, agentDir, "trust");
    assert.deepEqual(readProjectTrust(cwd, sources).saved, { path: cwd, trusted: true });
    assert.ok(names(link, sources).includes("here"));
    // The folder above is the real one's, not the link's.
    assert.equal(readProjectTrust(link, sources).parent, repo);
    saveProjectTrust(link, agentDir, "trust-parent");
    assert.deepEqual(readProjectTrust(cwd, sources).saved, { path: repo, trusted: true });
});

test("the owner answers through the API, a guest cannot, and Pi has the skills from its next message", async () => {
    const app = await started();
    const project = realpathSync(mkdtempSync(join(root, "skills-asking-")));

    mkdirSync(join(project, ".git"));
    skill(join(project, ".agents", "skills"), "waiting");
    const id = await newSession(app, project);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const guest = app.config.addUser("Guest", "guest");
    const call = (token: string, body?: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/c/${id}/trust`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

    try {
        await say(app, id, "first");
        assert.doesNotMatch(prompt, /- waiting: The waiting skill\./);
        assert.ok(!app.skillCommands(id).some((each) => each.name === "waiting"));

        const asked = await call(app.config.ownerToken);

        assert.equal(asked.status, 200);
        assert.equal(((await asked.json()) as { ask: boolean }).ask, true);
        assert.equal(
            (await call(guest.token)).status,
            403,
            "the skills may be in folders a guest cannot see",
        );
        assert.equal((await call(guest.token, { choice: "trust" })).status, 403);
        assert.equal((await call(app.config.ownerToken, { choice: "maybe" })).status, 400);
        assert.equal(new ProjectTrustStore(process.env.PI_CODING_AGENT_DIR!).get(project), null);

        const answered = await call(app.config.ownerToken, { choice: "trust" });

        assert.equal(answered.status, 200);
        assert.deepEqual(
            [(await answered.json()) as { trusted: boolean; ask: boolean }].map(
                ({ trusted, ask }) => ({ trusted, ask }),
            ),
            [{ trusted: true, ask: false }],
        );
        assert.equal(new ProjectTrustStore(process.env.PI_CODING_AGENT_DIR!).get(project), true);
        assert.ok(app.skillCommands(id).some((each) => each.name === "waiting"));
        // At once, not when the prompt's copy of the skills grows stale.
        await say(app, id, "second");
        assert.match(prompt, /- waiting: The waiting skill\./);
    } finally {
        server.closeAllConnections();
        server.close();
        app.config.removeUser(guest.user.id);
    }
});

test("the app reads Pi's settings: its default trust, and its skill paths", async () => {
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    const project = realpathSync(mkdtempSync(join(root, "skills-settings-")));
    const extra = realpathSync(mkdtempSync(join(root, "skills-settings-extra-")));

    mkdirSync(join(project, ".git"));
    skill(join(project, ".agents", "skills"), "by-default");
    skill(extra, "from-pi-settings");
    writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ defaultProjectTrust: "always", skills: [extra] }),
    );
    // Opened after the settings are written: an app reads Pi's settings when it opens.
    const other = await openApp(scriptedModel(route), join(root, "skills-settings-data"));

    try {
        const id = await newSession(other, project);
        const commands = other.skillCommands(id).map((each) => each.name);

        assert.ok(commands.includes("by-default"), "trusted by defaultProjectTrust");
        assert.ok(commands.includes("from-pi-settings"), "found through Pi's skill paths");
        assert.deepEqual(
            [other.projectTrust(id, owner(other))].map(({ trusted, ask }) => ({ trusted, ask })),
            [{ trusted: true, ask: false }],
        );
    } finally {
        await other.close();
        rmSync(join(agentDir, "settings.json"), { force: true });
    }
});

test("a project told Don't trust offers none of its own .pi/prompts, as it loads none of its .pi/skills", async () => {
    const on = await started();
    const folder = realpathSync(mkdtempSync(join(root, "prompts-trust-")));

    mkdirSync(join(folder, ".git"));
    mkdirSync(join(folder, ".pi", "prompts"), { recursive: true });
    writeFileSync(join(folder, ".pi", "prompts", "release-notes.md"), "Write the release notes.\n");
    const id = await newSession(on, folder);
    const offered = () => on.promptTemplates(id).map((each) => each.name);

    assert.ok(offered().includes("release-notes"), "undecided: offered, as before");
    on.setProjectTrust(id, owner(on), "distrust");
    assert.ok(!offered().includes("release-notes"), "Don't trust: not offered");
    on.setProjectTrust(id, owner(on), "trust");
    assert.ok(offered().includes("release-notes"), "trusted: offered");
});

test("skillCategory derives folder categories without exposing raw paths and preserves symlinks", () => {
    const { home: own, agentDir, cwd, extra, sources } = fixture();
    const roots = skillCategoryRoots(cwd, sources);

    assert.equal(
        skillCategory(join(own, ".agents", "skills", "everywhere", "SKILL.md"), roots),
        "General",
    );
    assert.equal(skillCategory(join(own, ".agents", "skills", "flat.md"), roots), "General");
    assert.equal(
        skillCategory(join(own, ".agents", "skills", "shared", "alpha", "SKILL.md"), roots),
        "shared",
    );
    assert.equal(
        skillCategory(join(own, ".agents", "skills", "work", "ga4", "audit", "SKILL.md"), roots),
        "work/ga4",
    );
    assert.equal(
        skillCategory(
            join(own, ".agents", "skills", "work", "ga4", "deep", "audit", "SKILL.md"),
            roots,
        ),
        "work/ga4",
    );
    assert.equal(
        skillCategory(join(cwd, ".agents", "skills", "here", "SKILL.md"), roots),
        "Project",
    );
    assert.equal(
        skillCategory(join(cwd, ".pi", "skills", "team", "ops", "deploy", "SKILL.md"), roots),
        "Project / team/ops",
    );
    assert.equal(skillCategory(join(extra, "from-settings", "SKILL.md"), roots), "General");
    assert.equal(skillCategory(join(own, "elsewhere", "stray", "SKILL.md"), roots), "Other");

    // A symlinked skill keeps its logical root category rather than falling back to the target path.
    skill(join(own, "shared-store"), "linked-skill");
    symlinkSync(
        join(own, "shared-store", "linked-skill"),
        join(agentDir, "skills", "linked-skill"),
    );
    assert.equal(
        skillCategory(join(agentDir, "skills", "linked-skill", "SKILL.md"), roots),
        "General",
    );

    // Realpath fallback matches when the root itself is a symlink to the physical folder.
    const symlinkedRoot = join(own, "linked-root");

    symlinkSync(join(own, ".agents", "skills"), symlinkedRoot);
    assert.equal(
        skillCategory(join(own, ".agents", "skills", "shared", "s1", "SKILL.md"), [
            { dir: symlinkedRoot },
        ]),
        "shared",
    );

    // Computer skill roots match `/opt/skills/...` without raw host/home paths.
    const computerCategory = skillCategory("/opt/skills/shared/helper/SKILL.md", [
        { dir: "/home/nadi/bots/demo/.pi/skills", project: true },
        { dir: "/home/nadi/bots/demo/.agents/skills", project: true },
        { dir: "/home/nadi/.pi/agent/skills" },
        { dir: "/home/nadi/.agents/skills" },
        { dir: "/opt/skills" },
        { dir: "/opt/nadi-app-skills" },
    ]);

    assert.equal(computerCategory, "shared");
    assert.equal(
        skillCategory("/opt/nadi-skills/om/SKILL.md", [{ dir: "/opt/nadi-skills", builtIn: true }]),
        "Built-in",
    );

    const extRoots = [
        {
            dir: "/home/u/agency-skills",
            externalKind: "bot" as const,
            externalLabel: "agency-skills",
        },
        { dir: "/home/u/shared-ext", externalKind: "global" as const, externalLabel: "shared-ext" },
    ];

    assert.equal(
        skillCategory("/home/u/agency-skills/invoice-check/SKILL.md", extRoots),
        "External · agency-skills",
    );
    assert.equal(
        skillCategory("/home/u/shared-ext/ops/audit/SKILL.md", extRoots),
        "External · shared-ext / ops",
    );
    assert.equal(skillSourceKind("/home/u/agency-skills/invoice-check/SKILL.md", extRoots), "bot");
    assert.equal(skillSourceKind("/home/u/shared-ext/ops/audit/SKILL.md", extRoots), "global");
});

test("built-in skills load at lowest precedence and are overridden by user skills", () => {
    const { cwd, sources, home: own } = fixture();
    const builtIn = join(own, "repo-skills");

    skill(builtIn, "om", "Bundled Om skill.");
    const withBuiltIn: SkillSources = { ...sources, builtInDirs: [builtIn] };
    const loaded = loadSessionSkills(cwd, withBuiltIn);
    const bundled = loaded.find((each) => each.name === "om");

    assert.equal(bundled?.description, "Bundled Om skill.");
    assert.equal(
        skillCategory(bundled!.filePath, skillCategoryRoots(cwd, withBuiltIn)),
        "Built-in",
    );

    skill(join(own, ".agents", "skills"), "om", "Owner override Om skill.");
    const overridden = loadSessionSkills(cwd, withBuiltIn).find((each) => each.name === "om");

    assert.equal(overridden?.description, "Owner override Om skill.");
});
