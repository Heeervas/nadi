import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import { Fragment, type VNode } from "preact";
import prettier from "prettier";

const REPO = join(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO, "scripts", "build-tsx.mjs");
const WEB = "web/cards/card.js";
const EXTENSION = "src/server/extensions/demo-ui.js";
const EXTENSION_SOURCE = "src/server/extensions/demo-ui.tsx";

const CARD = `import { h, Fragment } from "preact";

export function Card({ title, items }: { title: string; items: readonly string[] }) {
    return (
        <>
            <h2>{title}</h2>
            {items.map((item) => (
                <li key={item}>{item}</li>
            ))}
        </>
    );
}
`;

const PANEL = (label: string) => `import { h } from "preact";

export function Badge({ label }: { label: string }) {
    return <b>{label}</b>;
}

export default function Panel({ count }: { count: number }) {
    return (
        <section data-count={count}>
            <Badge label={${label}} />
        </section>
    );
}
`;

const ROOTED = (title: string) => `import { h } from "preact";
import { Card } from "/cards/card.js";

export const Rooted = () => <Card title={${title}} items={[]} />;
`;

/** A project root in /tmp with the repo's configs and modules, and one .tsx per target. */
function fixture(t: TestContext): string {
    const root = mkdtempSync(join(tmpdir(), "nadi-tsx-"));

    t.after(() => rmSync(root, { recursive: true, force: true }));

    for (const name of ["node_modules", "tsconfig.json", "eslint.config.js", ".prettierrc.json"]) {
        symlinkSync(join(REPO, name), join(root, name));
    }

    writeFileSync(join(root, "package.json"), '{ "type": "module" }\n');
    put(root, "web-src/cards/card.tsx", CARD);
    put(root, EXTENSION_SOURCE, PANEL('"new"'));

    return root;
}

function put(root: string, file: string, text: string): void {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
}

function run(root: string, ...args: string[]) {
    return spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
}

function snapshot(root: string) {
    return [WEB, EXTENSION].map((file) => {
        const path = join(root, file);

        return { file, text: readFileSync(path, "utf8"), mtime: statSync(path).mtimeMs };
    });
}

test("web-src and extension .tsx become banner-marked Preact ESM that Node runs", async (t) => {
    const root = fixture(t);
    const built = run(root);

    assert.equal(built.status, 0, built.stderr);
    assert.match(built.stdout, /^wrote web\/cards\/card\.js\nwrote src\/.*\/demo-ui\.js\n$/);

    const eslint = new ESLint({ cwd: root });

    for (const { file, text } of snapshot(root)) {
        const source = file.startsWith("web/") ? "web-src/cards/card.tsx" : EXTENSION_SOURCE;
        const path = join(root, file);
        const [lint] = await eslint.lintText(text, { filePath: path });

        assert.ok(text.startsWith(`// Generated from ${source} by scripts/build-tsx.mjs`), text);
        assert.match(text, /^import \{ h(, Fragment)? \} from "preact";$/m);
        assert.equal(spawnSync(process.execPath, ["--check", path]).status, 0);
        assert.deepEqual(lint?.messages, []);
        assert.ok(
            await prettier.check(text, { ...(await prettier.resolveConfig(path)), filepath: path }),
        );
    }

    const { Card } = await import(pathToFileURL(join(root, WEB)).href);
    const card: VNode<{ children: VNode[] }> = Card({ title: "Radar", items: ["a", "b"] });
    const panel = await import(pathToFileURL(join(root, EXTENSION)).href);
    const section: VNode<{ "data-count": number; children: VNode<{ label: string }> }> =
        panel.default({ count: 2 });

    assert.equal(card.type, Fragment);
    assert.equal(card.props.children[0]?.type, "h2");
    assert.deepEqual(section.props.children.type, panel.Badge);
    assert.equal(section.props.children.props.label, "new");
    assert.equal(section.props["data-count"], 2);

    const before = snapshot(root);
    const again = run(root);

    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stdout, "", "an unchanged output is not rewritten");
    assert.deepEqual(snapshot(root), before);
});

test("a type error fails the build and leaves every existing .js untouched", (t) => {
    const root = fixture(t);

    assert.equal(run(root).status, 0);
    const before = snapshot(root);

    put(root, "web-src/cards/card.tsx", CARD.replace("<h2>", "<h3>").replace("</h2>", "</h3>"));
    put(root, EXTENSION_SOURCE, PANEL('"changed"'));
    // A rooted import, as extension clients write them, is typed by its web-src source, not by the built .js.
    put(root, "src/server/extensions/rooted-ui.tsx", ROOTED("42"));
    const failed = run(root);

    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /type errors: no \.js written[\s\S]*rooted-ui\.tsx.*TS2322/);
    assert.deepEqual(snapshot(root), before);

    for (const folder of ["web/cards", "src/server/extensions"]) {
        assert.deepEqual(
            readdirSync(join(root, folder)).filter((name) => name.endsWith(".tmp")),
            [],
        );
    }

    // Positive control: the same edits without the error are written.
    put(root, "src/server/extensions/rooted-ui.tsx", ROOTED('"ok"'));
    assert.equal(run(root).status, 0);
    assert.match(readFileSync(join(root, WEB), "utf8"), /h\("h3"/);
    assert.match(readFileSync(join(root, EXTENSION), "utf8"), /label: "changed"/);
});

test("--check passes when in sync and fails on stale, missing and orphaned outputs", (t) => {
    const root = fixture(t);

    assert.equal(run(root, "--check").status, 1, "missing outputs fail");
    assert.equal(run(root).status, 0);
    assert.match(run(root, "--check").stdout, /2 \.tsx files, outputs fresh/);

    put(root, EXTENSION_SOURCE, PANEL('"newer"'));
    const stale = run(root, "--check");

    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /src\/server\/extensions\/demo-ui\.js: stale or missing/);
    assert.match(
        readFileSync(join(root, EXTENSION), "utf8"),
        /label: "new"/,
        "--check writes nothing",
    );

    assert.equal(run(root).status, 0);
    rmSync(join(root, "web-src"), { recursive: true });
    const orphan = run(root, "--check");

    assert.equal(orphan.status, 1);
    assert.match(orphan.stderr, /web\/cards\/card\.js: generated, but its \.tsx is gone/);
});

test("the repository's own .tsx outputs are fresh", () => {
    const check = run(REPO, "--check");

    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /outputs fresh/);
});
