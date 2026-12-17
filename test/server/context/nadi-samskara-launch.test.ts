import "../../env.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
    buildSamskaraChildEnv,
    runSamskaraCli,
    samskaraSupportsIndex,
} from "../../../src/server/nadi/context/samskara-context.ts";
import { BUNDLED_SAMSKARA_BIN } from "../../../src/server/nadi/context/samskara-launch.ts";

function fixture(t: test.TestContext) {
    const cwd = mkdtempSync(join(tmpdir(), "nadi samskara launch "));
    const bin = join(cwd, "bin");

    mkdirSync(bin);
    t.after(() => rmSync(cwd, { force: true, recursive: true }));

    const env = {
        SystemRoot: process.env.SystemRoot,
        [process.platform === "win32" ? "Path" : "PATH"]: bin,
        SAMSK_GLOBAL_DIR: join(cwd, "memory"),
        SAMSK_ALLOW_PROJECT: "0",
    };

    return { cwd, bin, env };
}

test("without Samskara on PATH, Nadi can write and read a card using the bundled CLI", async (t) => {
    const { cwd, env } = fixture(t);
    const rule = 'The sample report is "complete" at 100%.';
    const add = await runSamskaraCli(
        ["add", "--kind", "lesson", "--scope", "global", "--rule", rule, "--always"],
        env,
        cwd,
    );

    assert.equal(add.ok, true, JSON.stringify(add));

    const result = await runSamskaraCli(["context", "--json"], env, cwd);

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(JSON.parse(result.stdout).cards[0].rule, rule);
});

test("the Samskara executable on PATH takes priority over the bundle", async (t) => {
    const { cwd, bin, env } = fixture(t);

    if (process.platform === "win32") {
        copyFileSync(process.execPath, join(bin, "samsk.exe"));
    } else {
        writeFileSync(join(bin, "samsk"), "#!/bin/sh\nprintf 'external Samskara\\n'\n", {
            mode: 0o755,
        });
    }

    const result = await runSamskaraCli(["--version"], env, cwd);

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(
        result.stdout.trim(),
        process.platform === "win32" ? process.version : "external Samskara",
    );
});

test("inherited settings cannot change a bot's memory scope", async (t) => {
    const { cwd, env } = fixture(t);
    const globalDir = join(cwd, "memory");
    const project = join(cwd, "project");
    const card = (id: string, scope: string) =>
        `- ${id} | fact | ${scope} | active | 2026-12-01 | Rule ${id}. | src:test\n`;

    for (const [dir, text] of [
        [globalDir, card("m-own", "global")],
        [join(globalDir, "profiles", "other"), card("m-other-profile", "profile:other")],
        [join(cwd, "elsewhere"), card("m-elsewhere", "global")],
        [join(project, ".agents", "memory"), card("m-project", "project")],
    ] as const) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "facts.md"), text);
    }

    const inherited: NodeJS.ProcessEnv = {
        ...env,
        SAMSK_PROFILE: "other",
        SAMSK_GLOBAL_DIR: join(cwd, "elsewhere"),
        SAMSK_ALLOW_PROJECT: "1",
        SAMSK_PROJECT_CONFINEMENT_ROOT: join(cwd, "elsewhere"),
        SAMSK_AUTHOR: "someone else",
    };

    const target = {
        botId: "demo",
        cwd,
        placement: "host",
        home: cwd,
        agentsHome: join(cwd, ".agents"),
        globalDir,
    } as const;

    const visible = async (childEnv: NodeJS.ProcessEnv, args: string[] = []) => {
        const result = await runSamskaraCli(["context", "--json", ...args], childEnv, project);

        assert.equal(result.ok, true, JSON.stringify(result));

        return JSON.parse(result.stdout).cards.map(({ id }: { id: string }) => id);
    };

    // The working folder is a project, but this bot has none.
    const ownEnv = buildSamskaraChildEnv(target, inherited);

    assert.deepEqual(await visible(ownEnv), ["m-own"]);
    assert.deepEqual(
        Object.keys(ownEnv).filter((key) => key.startsWith("SAMSK_")),
        ["SAMSK_GLOBAL_DIR", "SAMSK_ALLOW_PROJECT"],
    );

    const projectEnv = buildSamskaraChildEnv({ ...target, project }, inherited);

    assert.deepEqual((await visible(projectEnv, ["--project", project])).sort(), [
        "m-own",
        "m-project",
    ]);
});

test(
    "a POSIX Samskara on PATH with a missing interpreter is not replaced",
    { skip: process.platform === "win32" },
    async (t) => {
        const { cwd, bin, env } = fixture(t);

        writeFileSync(join(bin, "samsk"), "#!/nadi-samskara-fixture-missing-interpreter\n", {
            mode: 0o755,
        });
        assert.deepEqual(await runSamskaraCli(["--version"], env, cwd), {
            ok: false,
            reason: "missing",
        });
    },
);

test(
    "a Windows .cmd shim handles plain arguments; punctuation uses bundled Samskara",
    { skip: process.platform !== "win32" },
    async (t) => {
        const { cwd, bin, env } = fixture(t);
        const shimEnv = { ...env, SAMSK_TEST_NODE: process.execPath, PATHEXT: ".CMD;.EXE" };

        writeFileSync(
            join(bin, "samsk.cmd"),
            '@echo off\r\n"%SAMSK_TEST_NODE%" "%~dp0argv.cjs" %*\r\n',
        );
        writeFileSync(
            join(bin, "argv.cjs"),
            "console.log(JSON.stringify(process.argv.slice(2)))\n",
        );

        const args = ["search", "two words", join(cwd, "with spaces") + "\\"];
        const pass = await runSamskaraCli(args, shimEnv, cwd);

        assert.equal(pass.ok, true, JSON.stringify(pass));
        assert.deepEqual(JSON.parse(pass.stdout), args);
        const rule = 'Check the rate (100%) and use "draft" first.';
        const add = await runSamskaraCli(
            ["add", "--kind", "lesson", "--scope", "global", "--rule", rule],
            shimEnv,
            cwd,
        );

        assert.equal(add.ok, true, JSON.stringify(add));

        const search = await runSamskaraCli(
            ["search", '(rate|"draft")', "--regex", "--json"],
            shimEnv,
            cwd,
        );

        assert.equal(search.ok, true, JSON.stringify(search));
        assert.equal(JSON.parse(search.stdout).results[0].rule, rule);
    },
);

test("bundled samskara resolves from the installed samskara package", async (t) => {
    const { cwd, env } = fixture(t);

    assert.match(BUNDLED_SAMSKARA_BIN.replaceAll("\\", "/"), /node_modules\/samskara\/bin\/samsk$/);

    const version = await runSamskaraCli(["--version"], env, cwd);

    assert.equal(version.ok, true, JSON.stringify(version));
    assert.match(version.stdout.trim(), /^samsk \d+\.\d+\.\d+$/);
});

test(
    "samskaraSupportsIndex coalesces concurrent --help probes, isolates caller aborts, and recovers after transient errors",
    { skip: process.platform === "win32" },
    async (t) => {
        const { cwd, bin, env } = fixture(t);
        const countFile = join(cwd, "probe-count");
        const fakeBin = join(bin, "samsk");

        writeFileSync(
            fakeBin,
            [
                "#!/bin/sh",
                `echo 1 >> "${countFile}"`,
                "sleep 0.08",
                'printf "Usage: samsk context [--index | --full]\\n"',
            ].join("\n"),
        );
        chmodSync(fakeBin, 0o755);

        const aborted = new AbortController();
        const calls = [
            samskaraSupportsIndex(env, cwd, aborted.signal),
            samskaraSupportsIndex(env, cwd),
            samskaraSupportsIndex(env, cwd),
        ];

        aborted.abort();
        const [a, b, c] = await Promise.all(calls);

        assert.equal(a, false);
        assert.equal(b, true);
        assert.equal(c, true);
        assert.equal(readFileSync(countFile, "utf8").trim().split("\n").length, 1);

        // Transient spawn error clears in-flight state without poisoning the capability cache.
        const retryDir = join(cwd, "retry-bin");

        mkdirSync(retryDir);
        const retryBin = join(retryDir, "samsk");
        const retryEnv = { ...env, PATH: retryDir };

        writeFileSync(retryBin, '#!/bin/sh\nprintf "Usage: samsk context [--index]\\n"\n');
        chmodSync(retryBin, 0o000);
        assert.equal(await samskaraSupportsIndex(retryEnv, cwd), false);

        chmodSync(retryBin, 0o755);
        assert.equal(await samskaraSupportsIndex(retryEnv, cwd), true);
    },
);
