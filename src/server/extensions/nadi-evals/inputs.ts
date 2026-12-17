// Eval inputs: one preparation writer and an independent admission backstop.
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rm, writeFile, chmod } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { sniffImage, TYPES } from "../../http/assets.ts";
import { evalError, evalPath, protectedInput, sha256 } from "./shared.ts";

export { protectedInput } from "./shared.ts";

export type InputExclusions = {
    version: 2;
    paths: string[];
    sources: string[];
    identities: string[];
    hashes: string[];
};
export type InputOrigin = { path: string; source: string };
type Provenance = { sha256: string; source?: string; identity?: string };

export const INPUT_BYTES = 256 * 1024 ** 2;
export const INPUT_FILES = 10_000;
const identity = (stat: { dev: number; ino: number }) => `${stat.dev}:${stat.ino}`;

export const statIfPresent = (path: string) =>
    lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") {
            throw error;
        }
    });

export function inside(root: string, path: string): boolean {
    const rel = relative(root, path);

    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Reject parent links as well as the final component; permit an as-yet uncreated suffix. */
export async function checkPath(path: string): Promise<void> {
    const absolute = resolve(path);

    if (protectedInput(absolute)) {
        evalError("Eval path is inside a protected location.");
    }

    const parent = dirname(absolute);

    if (parent !== absolute) {
        await checkPath(parent);
    }

    const stat = await statIfPresent(absolute);

    if (stat && !stat.isDirectory() && !stat.isFile()) {
        evalError("Eval paths must not contain symlinks or special files.");
    }
}

export async function readBounded(path: string, maxBytes: number, expectedIdentity?: string) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const stat = await file.stat();

        if (
            !stat.isFile() ||
            stat.size > maxBytes ||
            (expectedIdentity && identity(stat) !== expectedIdentity)
        ) {
            return evalError(
                "Eval input changed, is not a regular file, or exceeds its byte limit.",
            );
        }

        const buffer = Buffer.alloc(stat.size + 1);
        let offset = 0;

        while (offset < buffer.length) {
            const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);

            if (bytesRead === 0) {
                break;
            }

            offset += bytesRead;
        }

        if (offset !== stat.size) {
            evalError("Eval input size changed during snapshot.");
        }

        return buffer.subarray(0, offset);
    } finally {
        await file.close();
    }
}

export function evaluatorPaths({ evaluatorOnly = [] }: { evaluatorOnly?: string[] }) {
    return ["evaluator", ...evaluatorOnly];
}

export function excludedPath(paths: readonly string[], path: string, subtree = false) {
    return paths.find((entry) => inside(entry, path) || (subtree && inside(path, entry)));
}

function sourceExclusions(paths: string[], roots: string[], origins: InputOrigin[]) {
    const sources = roots.flatMap((root) => paths.map((path) => join(root, path)));

    for (const origin of origins) {
        for (const path of paths) {
            if (inside(origin.path, path)) {
                sources.push(join(origin.source, relative(origin.path, path)));
            } else if (inside(path, origin.path)) {
                sources.push(origin.source);
            }
        }
    }

    return [...new Set(sources)];
}

export async function inputExclusions(
    roots: string[],
    paths: string[],
    privateSources: string[] = [],
    origins: InputOrigin[] = [],
): Promise<InputExclusions> {
    paths = [...new Set(paths.map(evalPath))];

    const sources = sourceExclusions(paths, roots, origins);
    const identities = new Set<string>();
    const hashes = new Set<string>();
    const visited = new Set<string>();
    let bytes = 0;

    async function collect(path: string): Promise<void> {
        if (visited.has(path) || protectedInput(path)) {
            return;
        }

        visited.add(path);

        if (visited.size > INPUT_FILES) {
            evalError("Excluded input inventory is too large.");
        }

        await checkPath(path);

        const stat = await statIfPresent(path);

        if (stat?.isDirectory()) {
            for (const name of await readdir(path)) {
                await collect(join(path, name));
            }
        } else if (stat?.isFile()) {
            identities.add(identity(stat));
            const body = await readBounded(path, INPUT_BYTES - bytes, identity(stat));

            bytes += body.length;

            if (body.length) {
                hashes.add(sha256(body));
            }
        }
    }

    for (const source of sources) {
        await collect(source);
    }

    return {
        version: 2,
        paths,
        sources: [...sources, ...privateSources],
        identities: [...identities],
        hashes: [...hashes],
    };
}

async function excludedIdentity(policy: InputExclusions, source: string) {
    const stat = await statIfPresent(source);

    if (!stat) {
        return false;
    }

    if (policy.identities.includes(identity(stat))) {
        return true;
    }

    return (
        stat.isFile() &&
        policy.hashes.length > 0 &&
        policy.hashes.includes(sha256(await readBounded(source, INPUT_BYTES, identity(stat))))
    );
}

export async function excludedInput(
    policy: InputExclusions,
    path: string,
    source?: string,
    subtree = false,
) {
    if (policy.version !== 2) {
        evalError("Eval inputs predate canonical admission; preview a new run.");
    }

    if (path && (protectedInput(path) || excludedPath(policy.paths, path, subtree))) {
        return true;
    }

    if (source === undefined) {
        return false;
    }

    if (protectedInput(source)) {
        return true;
    }

    await checkPath(source);

    return (
        policy.sources.some(
            (other) => inside(other, source) || (subtree && inside(source, other)),
        ) ||
        ((policy.identities.length > 0 || policy.hashes.length > 0) &&
            (await excludedIdentity(policy, source)))
    );
}

export async function requireInput(
    policy: InputExclusions,
    path: string,
    source?: string,
    subtree = false,
) {
    if (await excludedInput(policy, path, source, subtree)) {
        evalError(`Trial input conflicts with an excluded source: ${path || "on the host"}.`);
    }
}

type Input = { source: string; transform?: (body: Buffer) => Buffer } | { body: string | Buffer };

export class TrialInputs {
    readonly root: string;
    readonly exclusions: InputExclusions;
    readonly #manifest = new Map<string, Provenance>();
    #bytes = 0;

    constructor(root: string, exclusions: InputExclusions) {
        this.root = root;
        this.exclusions = exclusions;
    }

    async #content(path: string, input: Input, budget: number) {
        if ("body" in input) {
            return { body: Buffer.from(input.body), mode: 0o600, origin: {} };
        }

        const { source, transform } = input;

        await requireInput(this.exclusions, path, source);

        const stat = await lstat(source);
        const key = identity(stat);

        if (!stat.isFile() || this.exclusions.identities.includes(key)) {
            return evalError("Trial source is not an admitted regular file.");
        }

        const original = await readBounded(source, budget, key);

        if (this.exclusions.hashes.includes(sha256(original))) {
            evalError("Excluded content cannot enter trial inputs.");
        }

        return {
            body: transform ? transform(original) : original,
            mode: 0o600 | (stat.mode & 0o111),
            origin: { source, identity: key },
        };
    }

    async copy(path: string, input: Input) {
        evalPath(path);
        await requireInput(this.exclusions, path);

        const target = join(this.root, path);
        const prior = this.#manifest.has(path) ? (await lstat(target)).size : 0;
        const budget = INPUT_BYTES - this.#bytes + prior;
        const { body, mode, origin } = await this.#content(path, input, budget);
        const digest = sha256(body);

        if (
            body.length > budget ||
            (!this.#manifest.has(path) && this.#manifest.size >= INPUT_FILES)
        ) {
            evalError("Trial inputs exceed 10,000 files / 256 MiB.");
        }

        if (this.exclusions.hashes.includes(digest)) {
            evalError("Excluded content cannot enter trial inputs.");
        }

        await writeInput(target, body, mode, this.#manifest.has(path) ? "w" : "wx");
        this.#bytes += body.length - prior;
        this.#manifest.set(path, { sha256: digest, ...origin });
    }

    async tree(source: string, path = "", skip: string[] = []) {
        if (excludedPath(skip, path) || (await excludedInput(this.exclusions, path, source))) {
            return;
        }

        const stat = await lstat(source);

        if (stat.isDirectory()) {
            for (const name of (await readdir(source)).sort()) {
                await this.tree(join(source, name), join(path, name), skip);
            }
        } else {
            await this.copy(path, { source });
        }
    }

    async remove(path: string) {
        evalPath(path);

        for (const key of this.#manifest.keys()) {
            if (inside(path, key)) {
                this.#bytes -= (await lstat(join(this.root, key))).size;
                this.#manifest.delete(key);
            }
        }

        await rm(join(this.root, path), { recursive: true, force: true });
    }

    async image(path?: string) {
        if (!path) {
            return;
        }

        const type = TYPES[extname(path).toLowerCase()];
        const entry = this.#manifest.get(path);

        if (
            !entry?.source ||
            !type ||
            !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(type)
        ) {
            return evalError("Expected an admitted fixture image (JPEG, PNG, GIF or WebP).");
        }

        const bytes = await readBounded(join(this.root, path), 5 * 1024 ** 2);

        if (sha256(bytes) !== entry.sha256) {
            return evalError("Case image changed.");
        }

        if (sniffImage(bytes.subarray(0, 12)) !== type) {
            return evalError("Case image type does not match the file name.");
        }

        const image = await resizeImage(bytes, type);

        if (!image) {
            return evalError("Invalid case image.");
        }

        return { type: "image" as const, data: image.data, mimeType: image.mimeType };
    }

    has(path: string) {
        return this.#manifest.has(path);
    }

    assert() {
        return assertTrialInputs(this.root, this.exclusions, this.#manifest);
    }
}

/** Verify admitted bytes and path/mode identity independent of the preparation writer. */
export async function assertTrialInputs(
    root: string,
    policy: InputExclusions,
    manifest?: ReadonlyMap<string, Provenance>,
    limits = { files: INPUT_FILES, bytes: INPUT_BYTES },
) {
    const seen = new Set<string>();
    const digest = createHash("sha256");
    let bytes = 0;

    async function walk(folder: string): Promise<void> {
        for (const name of (await readdir(folder)).sort()) {
            const full = join(folder, name);
            const rel = evalPath(relative(root, full));
            const stat = await lstat(full);

            await requireInput(policy, rel);

            if (policy.sources.some((source) => inside(source, full))) {
                evalError(`Trial input conflicts with an excluded source: ${rel}.`);
            }

            if (stat.isDirectory()) {
                await walk(full);

                continue;
            }

            if (
                !stat.isFile() ||
                seen.size >= limits.files ||
                policy.identities.includes(identity(stat))
            ) {
                evalError("Unadmitted trial input.");
            }

            const body = await readBounded(full, limits.bytes - bytes, identity(stat));
            const content = sha256(body);

            bytes += body.length;

            if (
                policy.hashes.includes(content) ||
                (manifest && manifest.get(rel)?.sha256 !== content)
            ) {
                evalError(`Unadmitted trial input: ${rel}.`);
            }

            seen.add(rel);
            digest.update(JSON.stringify([rel, stat.mode & 0o111, content]));
        }
    }

    if ((await realpath(root)) !== root) {
        evalError("Frozen input redirected.");
    }

    await walk(root);

    if (manifest && [...manifest.keys()].some((path) => !seen.has(path))) {
        evalError("Admitted trial input disappeared.");
    }

    return digest.digest("hex");
}

export const GRADER_LIMITS = { bytes: 16 * 1024 ** 2, files: 500 } as const;

export async function copyGraderDir(
    source: string,
    dest: string,
    budget: { files: number; bytes: number },
) {
    await checkPath(source);
    const root = await statIfPresent(source);

    if (!root) {
        return;
    }

    if (!root.isDirectory()) {
        evalError("Evaluator must be a directory of regular files.");
    }

    async function walk(folder: string): Promise<void> {
        for (const name of (await readdir(folder)).sort()) {
            const full = join(folder, name);
            const rel = evalPath(relative(source, full));

            if (protectedInput(rel)) {
                continue;
            }

            const stat = await lstat(full);

            if (stat.isDirectory()) {
                await walk(full);
            } else {
                reserveGraderFile(budget, stat.isFile(), stat.size);
                await writeGraderFile(
                    dest,
                    rel,
                    await readBounded(full, stat.size, identity(stat)),
                    stat.mode,
                );
            }
        }
    }

    await walk(source);
}

export function reserveGraderFile(
    budget: { files: number; bytes: number },
    regular: boolean,
    size: number,
) {
    if (!regular || !Number.isSafeInteger(size) || size < 0) {
        evalError("Evaluator files must be regular files.");
    }

    if (budget.files-- <= 0 || (budget.bytes -= size) < 0) {
        evalError("Frozen evaluator files exceed 500 files / 16 MiB.");
    }
}

async function writeInput(path: string, body: Buffer, mode: number, flag = "w") {
    await checkPath(path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, body, { mode, flag });
    await chmod(path, mode);
}

export const writeGraderFile = (root: string, rel: string, bytes: Buffer, permissions: number) =>
    writeInput(join(root, rel), bytes, 0o600 | (permissions & 0o111));

export async function assertGraderTree(root: string, expectedHash?: string) {
    const policy = await inputExclusions([], []);
    const hash = await assertTrialInputs(root, policy, undefined, GRADER_LIMITS);

    if (expectedHash !== undefined && hash !== expectedHash) {
        evalError("Frozen evaluator files changed after preview. Preview the eval again.");
    }

    return hash;
}
