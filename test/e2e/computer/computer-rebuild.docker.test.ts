// Opt in with NADI_TEST_DOCKER=docker and the test engine's attested storage setting.
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    root,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { type TestContext, after, test } from "node:test";
import { Browsers } from "../../../src/server/browser.ts";
import { Chromium } from "../../../src/server/browser/cdp.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import { createHandler } from "../../../src/server/http.ts";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import { ComputerImages } from "../../../src/server/nadi/computer/computer-image.ts";
import {
    copyImageRecipe,
    dockerFixture,
    dockerTestEnabled,
} from "../../computer-docker-fixture.ts";

const fixture = dockerFixture("nadi-c4b-journey", root);
const { name, image, options, docker, inspect } = fixture;
const enabled = dockerTestEnabled();
const lists = { apt: ["tree"], npm: ["cowsay@1.6.0"], python: ["wheel==0.45.1"] };
const shell = (command: string) => docker(["exec", name, "/bin/sh", "-c", command]);

after(async () => {
    try {
        if (enabled) {
            await fixture.cleanup();
        }
    } finally {
        cleanUp();
    }
});

function faultRelay(modeFile: string, log: string): string {
    const path = join(root, "c4b-docker-relay");
    const binary = options.docker!;

    assert.match(binary, /^[a-zA-Z0-9_/.+-]+$/);
    assert.equal(
        process.env.NADI_TEST_DOCKER_HOST,
        undefined,
        "requires the supported local engine",
    );
    writeFileSync(
        path,
        `#!/bin/sh
if [ "$1" = exec ] && [ "$2" = -i ] && [ "$3" = --workdir ] && [ -s '${modeFile}' ]; then
    name=$('${binary}' inspect --type container --format '{{.Name}}' "$5")
    mode=$(cat '${modeFile}')
    printf '%s %s %s\\n' "$mode" "$name" "$5" >> '${log}'
    if [ "$mode:$name" = 'scratch:/${name}-build-check' ] || [ "$mode:$name" = 'live:/${name}-candidate' ]; then
        echo NADI_PI_ENV_NOT_EXECUTABLE >&2
        exit 126
    fi
fi
exec '${binary}' "$@"
`,
        { mode: 0o700 },
    );

    return path;
}

async function prepareComputer(t: TestContext) {
    const buildContext = copyImageRecipe(join(root, "c4b-build-context"));
    const mode = join(root, "c4b-fault");
    const faultLog = join(root, "c4b-fault-log");
    const host = join(root, "c4b-host");
    const next = join(root, "c4b-other-host");

    // The package candidate has a file that Docker would otherwise seed into the empty Brew volume.
    appendFileSync(
        join(buildContext, "Dockerfile"),
        "\nUSER root\nRUN if grep -qx tree /opt/nadi/image-packages/apt; then echo would-copy > /home/linuxbrew/never-seed; fi\nUSER 1000:1000\n",
    );
    mkdirSync(host);
    mkdirSync(next);
    chmodSync(host, 0o777);
    writeFileSync(join(host, "sentinel"), "keep bind\n");
    writeFileSync(mode, "");
    writeFileSync(faultLog, "");
    const launch = new Computer({ ...options, buildContext });

    try {
        await launch.build();
        await fixture.rememberImage(image);
        await launch.start();
    } finally {
        await launch.close();
    }

    const app = await openApp(scriptedModel(), join(root, "c4b-data"), undefined, {
        computer: {
            ...options,
            image: undefined,
            buildContext,
            docker: faultRelay(mode, faultLog),
        },
    });
    const computer = app.computer;
    const unwatch = computer.watchIdle(200);
    const binds = [{ source: host, target: "/mnt/c4b-host", mode: "rw" }];

    t.after(async () => {
        unwatch();
        await app.close();
    });
    const saved = await computer.saveBinds({ revision: 0, binds, confirmedWritable: [host] });

    await computer.recreate();
    await computer.saveBinds({
        revision: saved.revision,
        binds: [{ source: next, target: "/mnt/c4b-draft" }],
    });
    await shell(
        'mkdir -p ~/.browser-profile && echo browser-sentinel > ~/.browser-profile/a && echo keep-home > ~/c4b-home && test -z "$(ls -A /home/linuxbrew)"',
    );
    const selinux = () =>
        execFileSync("ls", ["-Zd", host, join(host, "sentinel")], { encoding: "utf8" }).trim();

    return {
        app,
        computer,
        mode,
        faultLog,
        buildContext,
        binds,
        selinux,
        labels: selinux(),
        before: await fixture.identity(),
    };
}

async function phone(t: TestContext, app: App) {
    const chromium = findBrowser();

    assert.ok(chromium, "Chromium is required for the phone-width journey");
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.2", port: 0 },
            restart: () => {},
            localOwner: true,
        }),
    );
    const browsers = new Browsers({
        dataDir: join(root, "c4b-browser"),
        executable: chromium,
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.2", resolve));
    const address = server.address();

    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.2:${address.port}`;
    const sessionUrl = `${base}/s/${await newSession(app)}`;
    const page = await browsers.open(1);

    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(sessionUrl);

    const openComputer = async () => {
        if (!(await page.waitFor({ selector: '[data-part="app"]' }))) {
            assert.fail(
                `Signed-in app did not mount at ${await page.evaluate("location.pathname")}`,
            );
        }

        assert.equal(
            await page.evaluate(`(await import('/sessions/stream/store.js')).store.state.me?.role`),
            "owner",
        );
        await page.evaluate(`(await import('/sessions/stream/store.js')).openSettings()`);
        assert.ok(
            await page.waitFor({ selector: 'section[role="dialog"][aria-label="Settings"]' }),
            "owner Settings dialog did not mount",
        );
        await page.evaluate(`
            const sheet = document.querySelector('section[role="dialog"][aria-label="Settings"]');
            await Promise.all(sheet.getAnimations().filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished.catch(() => {})));
            const button = [...sheet.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Computer');
            if (!button) throw new Error('Computer is not available in owner Settings');
            button.click();
        `);

        if (!(await page.waitFor({ selector: '[aria-label="Image packages"]' }))) {
            assert.fail(
                `Computer Settings did not load: ${await page.evaluate("document.querySelector('[role=\"dialog\"]')?.innerText")}`,
            );
        }
    };

    return { sessionUrl, page, openComputer };
}

test(
    "Docker can describe a legacy Computer image with no Labels key",
    { skip: !enabled },
    async (t) => {
        const ref = `${name}:unlabelled`;
        const id = await docker(["image", "import", "-", ref], Readable.from([Buffer.alloc(1024)]));

        t.after(async () => {
            assert.equal(await docker(["image", "inspect", "--format", "{{.Id}}", ref]), id);
            await docker(["image", "rm", ref]);
        });
        const found = await new ComputerImages(name, docker).describe(id);

        assert.equal(found?.id, id);
        assert.equal(found?.owned, false);
    },
);

type TestComputer = Awaited<ReturnType<typeof prepareComputer>>;
type TestPhone = Awaited<ReturnType<typeof phone>>;

async function saveAndReload(
    { app, before }: TestComputer,
    { sessionUrl, page, openComputer }: TestPhone,
) {
    const entries = [lists.apt[0], lists.npm[0], lists.python[0]];

    await openComputer();
    await page.evaluate(`document.querySelectorAll('[aria-label="Image packages"] textarea').forEach((node, index) => {
        node.value = ${JSON.stringify(entries)}[index];
        node.dispatchEvent(new Event('input', { bubbles: true }));
    })`);
    await page.click({ label: "Save package list" });
    await until(() => app.config.computerPackages.revision === 1, "phone package save");
    assert.equal(await fixture.identity(), before, "saving did not touch Docker");
    await page.navigate(sessionUrl);
    await openComputer();
    const shown = await page.evaluate(
        `Array.from(document.querySelectorAll('[aria-label="Image packages"] textarea'), node => node.value)`,
    );

    assert.deepEqual(JSON.parse(shown), entries);
}

async function switchAfterToolWork({ computer, before }: TestComputer, { page }: TestPhone) {
    const working = computer
        .env("/home/nadi")
        .exec(
            "touch /tmp/c4b-work-started; while [ ! -f /tmp/c4b-release ]; do sleep .2; done; echo finished",
            undefined,
            context,
        );

    try {
        await until(
            () => shell("test -f /tmp/c4b-work-started && echo started").then(Boolean, () => false),
            "real work started",
        );
        await page.click({ label: "Rebuild with saved list" });
        assert.ok(await page.waitFor({ text: "Waiting for idle", timeoutMs: 120_000 }));
        assert.equal(await fixture.identity(), before);
        await readHome(computer, "old exact container served through preflight");
    } finally {
        await shell("touch /tmp/c4b-release");
        assert.ok((await working).ok);
    }

    assert.ok(
        await page.waitFor({ text: "Ready — the rebuilt image is active.", timeoutMs: 30_000 }),
    );
    assert.equal(
        await page.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`),
        "true",
        "no page overflow at phone width",
    );
}

async function readHome(computer: Computer, message: string) {
    const read = await computer.env("/home/nadi").readTextFile("c4b-home", context);

    assert.ok(read.ok && read.value === "keep-home\n", message);
}

async function verifyFailures(
    { computer, app, mode, faultLog, selinux, labels }: TestComputer,
    active: string,
) {
    for (const fault of ["build", "scratch", "live"]) {
        writeFileSync(mode, fault === "build" ? "" : fault);
        const { revision } = computer.savePackages({
            ...lists,
            revision: app.config.computerPackages.revision,
            apt: fault === "build" ? ["nadi-c4b-no-such-package-55327"] : lists.apt,
        });

        computer.requestRebuild(revision);
        await until(
            async () => (await computer.status()).outcome?.state === "kept",
            `${fault} kept`,
            100_000,
        );
        assert.equal(await fixture.identity(), active);
    }

    const faultCalls = readFileSync(faultLog, "utf8");

    assert.match(faultCalls, new RegExp(`scratch /${name}-build-check `));
    assert.match(
        faultCalls,
        new RegExp(`live /${name}-build-check [a-f0-9]{64}\\nlive /${name}-candidate [a-f0-9]{64}`),
    );
    assert.equal(await inspect(name, "{{.Id}}"), active.split(" ")[0]);
    assert.equal(
        await shell(
            "cat ~/c4b-home /home/linuxbrew/c4b-brew /mnt/c4b-host/sentinel ~/.browser-profile/a",
        ),
        "keep-home\nkeep-brew\nkeep bind\nbrowser-sentinel",
    );
    await readHome(computer, "the exact restored Computer served a real pi-env request");
    assert.equal(selinux(), labels);
}

async function prepareZonedComputer(t: TestContext) {
    const before = process.env.TZ;

    process.env.TZ = "America/Lima";

    try {
        return await prepareComputer(t);
    } finally {
        if (before === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = before;
        }
    }
}

async function verifyBrowserFirstZone(computer: Computer) {
    const chromium = await Chromium.over(
        await computer.connectBrowser(),
        "the fixture's Computer browser",
    );
    const cdp = chromium.connection;

    try {
        const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

        assert.equal(typeof sessionId, "string");
        const evaluated = await cdp.send(
            "Runtime.evaluate",
            {
                expression: "Intl.DateTimeFormat().resolvedOptions().timeZone",
                returnByValue: true,
            },
            sessionId as string,
        );

        assert.equal((evaluated.result as { value: unknown }).value, "America/Lima");
    } finally {
        chromium.kill();
        await chromium.exited;
    }
}

function runRecovery(current: string, target: string): string {
    const runbook = readFileSync(
        join(import.meta.dirname, "..", "..", "..", "docs", "ops", "computer-image-recovery.md"),
        "utf8",
    );
    const procedure =
        /<!-- computer-image-restore:start -->\s*```bash\n([\s\S]+?)\n```\s*<!-- computer-image-restore:end -->/.exec(
            runbook,
        )?.[1];

    assert.ok(procedure, "exercise the actual documented procedure");

    return execFileSync("bash", ["-eu", "-c", procedure], {
        cwd: join(import.meta.dirname, "../../.."),
        encoding: "utf8",
        timeout: 35_000,
        env: {
            ...process.env,
            PATH: `${dirname(options.docker!)}:${process.env.PATH ?? ""}`,
            NADI_RESTORE_CONTAINER: name,
            NADI_RESTORE_CURRENT: current,
            NADI_RESTORE_IMAGE: target,
        },
    }).trim();
}

async function verifyRestoredAccess(computer: Computer, setup: TestComputer) {
    const read = await computer.env("/home/nadi").readTextFile("after-commit", context);

    assert.ok(
        read.ok && read.value === "home-after\n",
        "restored Computer reads new data through pi-env",
    );
    assert.equal(
        await shell("cat /home/linuxbrew/c4b-brew /mnt/c4b-host/after-commit ~/.browser-profile/a"),
        "keep-brew\nbind-after\nbrowser-sentinel",
    );
    assert.equal(setup.selinux(), setup.labels);
}

async function verifyOperatorRecovery(t: TestContext, setup: TestComputer, active: string) {
    const [gone, target] = setup.before.split(" ");
    const [current, displaced] = active.split(" ");
    const images = new ComputerImages(name, docker);

    await assert.rejects(inspect(gone!, "{{.Id}}"), /No such/);
    await shell("echo home-after > ~/after-commit && echo bind-after > /mnt/c4b-host/after-commit");
    await setup.app.close();
    const recovery = runRecovery(current!, target!);

    t.diagnostic(recovery);
    const restored = await inspect(name, "{{.Id}}");

    assert.notEqual(restored, gone);
    assert.notEqual(restored, current);
    assert.equal(await inspect(name, "{{.Image}}"), target);
    assert.equal(
        await inspect(`${name}-previous`, "{{.Id}}"),
        current,
        "Om must finish retention on reopen",
    );
    appendFileSync(
        join(setup.buildContext, "Dockerfile"),
        "\n# A future recipe differs from the restored image\n",
    );
    const { computer, postWatch } = reviveRestored(setup, target!);

    t.after(() => computer.close());
    assert.equal(await computer.start(), restored);
    assert.equal(await images.id(images.pin), displaced);
    await assert.rejects(inspect(current!, "{{.Id}}"), /No such/);
    await postWatch();
    assert.equal(await computer.start(), restored);
    assert.equal(await inspect(name, "{{.Image}}"), target);
    assert.match((await computer.status()).message ?? "", /paused after operator recovery/);
    assert.deepEqual((await computer.status()).folders?.active, setup.binds);
    await verifyRestoredAccess(computer, setup);
    await verifyRestoreHoldActions(computer, setup, target!);
}

function reviveRestored(setup: TestComputer, target: string) {
    const watched = Promise.withResolvers<void>();
    let watching = false;
    let requestsPlatform = false;
    const computer = new Computer(
        {
            ...options,
            image: undefined,
            buildContext: setup.buildContext,
            packageConfig: setup.app.config,
            bindConfig: {
                store: setup.app.config,
                home: setup.app.home,
                dataDir: setup.app.dataDir,
            },
        },
        async (args, input) => {
            if (watching && args.at(-1) === "{{.OSType}}/{{.Architecture}}") {
                requestsPlatform = true;
            }

            const result = await docker(args, input);

            if (
                watching &&
                args.at(-1) === target &&
                args[0] === "image" &&
                args[3]?.includes(".RepoTags")
            ) {
                watched.resolve();
            }

            return result;
        },
    );

    const postWatch = async () => {
        watching = true;
        const unwatch = computer.watchIdle(50);

        try {
            await Promise.race([
                watched.promise,
                new Promise<never>((_, reject) => {
                    setTimeout(
                        () => reject(new Error("Restored image was not checked by the watcher")),
                        5000,
                    ).unref();
                }),
            ]);
            await until(
                async () => (await computer.status()).waiting === undefined,
                "watcher found no passive update",
            );
            assert.equal(requestsPlatform, false, "the watcher did not plan another image");
        } finally {
            watching = false;
            unwatch();
        }
    };

    return { computer, postWatch };
}

async function verifyRestoreHoldActions(computer: Computer, setup: TestComputer, target: string) {
    const config = setup.app.config;

    await computer.sharedFolderReady();
    await computer.restart();
    assert.equal(await inspect(name, "{{.Image}}"), target);
    await computer.saveBinds({
        revision: config.computerBinds.revision,
        binds: setup.binds,
        confirmedWritable: setup.binds.map((bind) => bind.source),
    });
    assert.equal((await computer.recreate()).state, "done");
    assert.equal(await inspect(name, "{{.Image}}"), target);
    assert.match((await computer.status()).message ?? "", /paused after operator recovery/);
    const bad = computer.savePackages({
        ...lists,
        apt: ["nadi-c4b-no-such-package-55327"],
        revision: config.computerPackages.revision,
    });

    computer.requestRebuild(bad.revision);
    await until(
        async () => (await computer.status()).outcome?.state === "kept",
        "failed Rebuild retains restoration hold",
        75_000,
    );
    assert.equal(await inspect(name, "{{.Image}}"), target);
    assert.match((await computer.status()).message ?? "", /paused after operator recovery/);
    const { revision } = computer.savePackages({ ...lists, revision: bad.revision });

    computer.requestRebuild(revision);
    await until(
        async () => (await computer.status()).outcome?.state === "done",
        "explicit Rebuild clears restoration hold",
        75_000,
    );
    assert.notEqual(await inspect(name, "{{.Image}}"), target);
    assert.equal((await computer.status()).message, undefined);
    await verifyRestoredAccess(computer, setup);
}

test(
    "phone owner Rebuild installs image tools only after idle, then keeps exact previous IDs and data on failed checks",
    { skip: !enabled, timeout: 280_000 },
    async (t) => {
        const setup = await prepareZonedComputer(t);

        await verifyBrowserFirstZone(setup.computer);
        const mobile = await phone(t, setup.app);

        await saveAndReload(setup, mobile);
        await switchAfterToolWork(setup, mobile);
        const active = await fixture.identity();
        const [priorContainer, priorImage] = setup.before.split(" ");
        const [committed, applied] = active.split(" ");
        const status = await setup.computer.status();

        t.diagnostic(
            `predecessor=${priorContainer} ${priorImage} committed=${committed} ${applied}`,
        );
        assert.notEqual(committed, priorContainer);
        assert.equal(status.packages?.imageId, applied);
        assert.equal(status.packages?.previousGood, priorImage);
        assert.equal(status.folders?.pending, true);
        assert.deepEqual(status.folders?.active, setup.binds);
        assert.match(
            await shell(
                "tree --version && cowsay working && /opt/nadi/image-tools/python/bin/python -I -c 'import wheel; print(wheel.__version__)'",
            ),
            /tree v[\s\S]+working[\s\S]+0\.45\.1/,
        );
        assert.equal(
            await shell('test -z "$(ls -A /home/linuxbrew)" && echo empty'),
            "empty",
            "the nonempty candidate directory did not seed Brew",
        );
        assert.equal(
            await shell("echo keep-brew > /home/linuxbrew/c4b-brew; cat /mnt/c4b-host/sentinel"),
            "keep bind",
        );
        assert.equal(setup.selinux(), setup.labels);
        await verifyFailures(setup, active);
        await verifyOperatorRecovery(t, setup, active);
    },
);
