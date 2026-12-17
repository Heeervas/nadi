// Compile .tsx sources to the plain ESM .js the browser loads. The .js stays tracked, so installs need no toolchain.
//   node scripts/build-tsx.mjs [--check] [--root <dir>]
// web-src/<path>.tsx becomes web/<path>.js (web/ never holds sources: the server serves and watches all of it);
// src/server/extensions/<path>.tsx becomes the .js beside it (the extension loader reads only .ts).
// JSX is Preact's classic h/Fragment: each source imports them from "preact", which the page's import map serves.
// tsconfig.json types imports across the two trees: rootDirs merges web-src/ into web/, and "paths" sends a rooted
// "/x.js" (as extension clients import app modules) to web-src/x.tsx first, else web/x.js (which needs a .d.ts).
// Every source must typecheck first (options from tsconfig.json). Each output is the TypeScript emit under a banner,
// then fixed and formatted as `npm run format` would. A file is written only when it changed, through a temp file
// and a rename, so the 200 ms web watcher never sees half a file. --check writes nothing and fails on a type error,
// a stale or missing output, or a generated .js whose .tsx is gone.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TARGETS = [
    { from: "web-src", to: "web" },
    { from: "src/server/extensions", to: "src/server/extensions" },
];
const SELF = "scripts/build-tsx.mjs";
const GENERATED = /^\/\/ Generated from \S+\.tsx by scripts\/build-tsx\.mjs/;

function parseArgs(argv) {
    const at = argv.indexOf("--root");

    return {
        check: argv.includes("--check"),
        root: at === -1 ? fileURLToPath(new URL("..", import.meta.url)) : resolve(argv[at + 1]),
    };
}

/** Root-relative "/" paths of the files below a folder whose name passes; none when the folder is missing. */
function walk(root, folder, test) {
    let entries;

    try {
        entries = readdirSync(join(root, folder), { recursive: true, withFileTypes: true });
    } catch {
        return [];
    }

    return entries
        .filter((entry) => entry.isFile() && test(entry.name))
        .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
        .sort();
}

function sourcesOf(root) {
    return TARGETS.flatMap(({ from, to }) =>
        walk(root, from, (name) => name.endsWith(".tsx")).map((source) => ({
            source,
            output: to + source.slice(from.length, -".tsx".length) + ".js",
        })),
    );
}

function readOrNone(file) {
    try {
        return readFileSync(file, "utf8");
    } catch {
        return undefined;
    }
}

/** Generated .js files left behind by a .tsx that was moved or deleted. */
function orphansOf(root, pairs) {
    const expected = new Set(pairs.map((pair) => pair.output));
    const outputs = TARGETS.flatMap(({ to }) => walk(root, to, (name) => name.endsWith(".js")));

    return outputs.filter(
        (file) => !expected.has(file) && GENERATED.test(readOrNone(join(root, file)) ?? ""),
    );
}

/** The project's compiler options and every diagnostic over all sources: emit only when there are none. */
function typecheck(ts, root, pairs) {
    const read = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);

    if (read.error !== undefined) {
        return { options: {}, errors: [read.error] };
    }

    // The sources stand in for "include"; parsing the whole config resolves "paths" against the root.
    const config = { ...read.config, include: undefined, files: pairs.map((pair) => pair.source) };
    const { options, errors, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, root);
    const program = ts.createProgram(fileNames, { ...options, noEmit: true });

    return { options, errors: [...errors, ...ts.getPreEmitDiagnostics(program)] };
}

function describe(ts, root, errors) {
    return ts.formatDiagnostics(errors, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: () => root,
        getNewLine: () => "\n",
    });
}

/** ESLint's fixes, then Prettier, as `npm run format` runs them, so formatting never makes an output stale. */
async function formatter(root) {
    const [{ ESLint }, prettier] = await Promise.all([import("eslint"), import("prettier")]);
    const eslint = new ESLint({ cwd: root, fix: true });

    return async (code, output) => {
        const file = join(root, output);
        const [linted] = await eslint.lintText(code, { filePath: file });
        const options = await prettier.resolveConfig(file);

        return prettier.format(linted?.output ?? code, { ...options, filepath: file });
    };
}

async function render(ts, root, pairs, options) {
    const format = await formatter(root);
    const compilerOptions = {
        ...options,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
    };

    return Promise.all(
        pairs.map(async (pair) => {
            const text = readFileSync(join(root, pair.source), "utf8");
            const emitted = ts.transpileModule(text, { compilerOptions, fileName: pair.source });
            const banner = `// Generated from ${pair.source} by ${SELF} — do not edit directly.\n`;

            return { ...pair, text: await format(banner + emitted.outputText, pair.output) };
        }),
    );
}

/** Temp file in the same folder, then rename: a reader sees the old file or the new one, never part of it. */
function writeAtomic(file, text) {
    const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, text);

    try {
        renameSync(temp, file);
    } catch (error) {
        rmSync(temp, { force: true });

        throw error;
    }
}

/** Write or, under --check, report every output that differs from its source's. */
async function sync(root, pairs, check) {
    const ts = (await import("typescript")).default;
    const { options, errors } = typecheck(ts, root, pairs);

    if (errors.length > 0) {
        return [`type errors: no .js written\n${describe(ts, root, errors)}`];
    }

    const changed = (await render(ts, root, pairs, options)).filter(
        (each) => readOrNone(join(root, each.output)) !== each.text,
    );

    if (check) {
        return changed.map((each) => `${each.output}: stale or missing: run npm run build:tsx`);
    }

    for (const each of changed) {
        writeAtomic(join(root, each.output), each.text);
        process.stdout.write(`wrote ${each.output}\n`);
    }

    return [];
}

async function main() {
    const { check, root } = parseArgs(process.argv.slice(2));
    const pairs = sourcesOf(root);
    const problems = orphansOf(root, pairs).map(
        (file) => `${file}: generated, but its .tsx is gone: delete it`,
    );

    if (pairs.length > 0) {
        problems.push(...(await sync(root, pairs, check)));
    }

    if (problems.length > 0) {
        process.stderr.write(`build-tsx: ${problems.join("\n")}\n`);
        process.exitCode = 1;
    } else if (check) {
        process.stdout.write(`build-tsx: ${pairs.length} .tsx files, outputs fresh\n`);
    }
}

await main();
