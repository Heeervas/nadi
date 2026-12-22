import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statfsSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { packagedDaemon } from "@earendil-works/pi-env";
import { APP_ROOT } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { hostRealpath } from "../../runtime/paths.ts";
import { LOCAL_DESKTOP_ENDPOINT, localBindEngine } from "./computer-binds.ts";
import { needsAttention } from "./computer-claim.ts";
import type { Docker } from "./computer.ts";
import {
    EMPTY_PACKAGES,
    imagePackages,
    PACKAGE_KINDS,
    type ImagePackages,
} from "./computer-packages.ts";

const FILES = [
    "Dockerfile",
    "browser-policy.json",
    "cdp-bridge.py",
    "desktop-tree.py",
    "fluxbox/apps",
    "fluxbox/init",
    "install-image-packages.sh",
    "nadi-browser",
    "nadi-packages.py",
    "profile.d/homebrew.sh",
    "start.sh",
];

const CAMOFOX_STAGE = /^FROM base AS camofox$/m;
const CAMOFOX_RECIPE = ["camofox-policy.json", "nadi-camofox-worker"];
const CAMOFOX_FILES = [
    "browser/backend.ts",
    "browser/code-fields.ts",
    "browser/keys.ts",
    "browser/page-scripts.ts",
    "browser/transfer-limits.ts",
    "browser/viewport.ts",
    "extensions/camofox/checkpoints.mjs",
    "extensions/camofox/client.ts",
    "extensions/camofox/computer/bake.ts",
    "extensions/camofox/computer/files.mjs",
    "extensions/camofox/computer/pipe.ts",
    "extensions/camofox/computer/relay.ts",
    "extensions/camofox/computer/smoke.ts",
    "extensions/camofox/controls.mjs",
    "extensions/camofox/dependencies.ts",
    "extensions/camofox/installer/assets.ts",
    "extensions/camofox/installer/manifest/package-lock.json",
    "extensions/camofox/installer/manifest/package.json",
    "extensions/camofox/installer/pins.json",
    "extensions/camofox/plugin.mjs",
    "extensions/camofox/plugin/config.json",
    "extensions/camofox/plugin/nadi/index.js",
    "extensions/camofox/runtime.ts",
    "extensions/camofox/transfers.mjs",
    "extensions/camofox/worker.mjs",
];

const APP_HOME_FILES = [
    "app-home/app_runtime.py",
    "app-home/runtime_services/bindings.py",
    "app-home/runtime_services/lifecycle.py",
    "app-home/runtime_services/registry.py",
    "app-home/runtime_services/status.py",
    "app-home/runtime_services/storage.py",
    "app-home/runtime_services/watchdog.py",
    "app-skills/nadi-app-publishing/SKILL.md",
];

/** Collect all regular non-hidden files under `root` as sorted POSIX-relative paths. */
function bundledSkillFiles(root: string, prefix = ""): string[] {
    const dir = prefix === "" ? root : join(root, prefix);
    const out: string[] = [];

    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
        if (entry.name.startsWith(".")) {
            continue;
        }

        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;

        if (entry.isDirectory()) {
            out.push(...bundledSkillFiles(root, rel));
        } else if (entry.isFile()) {
            out.push(rel);
        }
    }

    return out;
}

export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const INPUT = /^[a-f0-9]{64}$/;
const IMAGE_LABELS = {
    owner: "nadi.computer.owner",
    input: "nadi.computer.input",
    packages: "nadi.computer.packages",
    attempt: "nadi.computer.attempt",
};
// Older tags and their metadata are recovery inputs, never build or cleanup targets.
const LEGACY_IMAGE_LABELS = {
    owner: "noid.computer.owner",
    input: "noid.computer.input",
    packages: "noid.computer.packages",
    attempt: "noid.computer.attempt",
};
const NO_IMAGE = /^(?:error(?: response from daemon)?:\s*)?no such (image|object)\b/i;
const MIN_FREE = 5n * 1024n ** 3n;

export const IMAGE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export type Platform = "linux/amd64" | "linux/arm64";
type Entry = { name: string; mode: number; bytes: Buffer };
export type ImagePlan = {
    digest: string;
    camofox: boolean;
    platform: Platform;
    files: Entry[];
    packages: ImagePackages;
};
export type ManagedImage = {
    id: string;
    input?: string;
    packages: ImagePackages;
    owned: boolean;
    tags: string[];
    digests: string[];
    attempt?: string;
    legacy?: true;
};
export type BuildStage = "building" | "checking";

function readEntry(name: string, path: string, max: number): Entry {
    const stat = lstatSync(path);

    if (
        !stat.isFile() ||
        stat.size < 1 ||
        stat.size > max ||
        relative(path, hostRealpath(path)) !== ""
    ) {
        throw needsAttention("the Computer image source is missing or not a regular pinned input");
    }

    return { name, mode: stat.mode & 0o777, bytes: readFileSync(path) };
}

export function planImage(
    root: string,
    platform: Platform,
    packages: ImagePackages,
    daemonPath?: string,
): ImagePlan {
    const arch = platform === "linux/arm64" ? "arm64" : "x64";
    // The dependency binding is installed via a symlink; only the resolved, packaged executable is copied.
    const daemon = hostRealpath(daemonPath ?? packagedDaemon({ platform: "linux", arch }));
    const context = hostRealpath(root);
    const files = FILES.map((name) => readEntry(name, join(context, name), 256 * 1024));
    const recipe = files[0]!.bytes.toString();

    if (!/^FROM debian:bookworm-slim@sha256:[a-f0-9]{64} AS base$/m.test(recipe)) {
        throw needsAttention("the Computer base image is not pinned");
    }

    const camofox = CAMOFOX_STAGE.test(recipe);

    if (camofox) {
        for (const name of CAMOFOX_RECIPE) {
            files.push(readEntry(name, join(context, name), 256 * 1024));
        }

        const server = join(dirname(context), "src/server");

        for (const name of CAMOFOX_FILES) {
            files.push(readEntry(`camofox-source/${name}`, join(server, name), 512 * 1024));
        }

        // The Camofox installer imports it (../../../../npm-cli.ts from its folder).
        files.push(
            readEntry("src/npm-cli.ts", join(dirname(context), "src/npm-cli.ts"), 256 * 1024),
        );
    }

    for (const name of APP_HOME_FILES) {
        files.push(readEntry(name, join(context, name), 256 * 1024));
    }

    const siblingSkills = join(dirname(context), "skills");
    const skillsRoot = existsSync(siblingSkills) ? siblingSkills : join(APP_ROOT, "skills");

    for (const name of bundledSkillFiles(skillsRoot)) {
        files.push(readEntry(`nadi-skills/${name}`, join(skillsRoot, name), 256 * 1024));
    }

    files.push(readEntry("pi-env", daemon, 32 * 1024 * 1024));

    for (const kind of PACKAGE_KINDS) {
        files.push({
            name: `image-packages/${kind}`,
            mode: 0o644,
            bytes: Buffer.from(packages[kind].join("\n")),
        });
    }

    return { files, camofox, platform, packages, digest: inputDigest(platform, files) };
}

function inputDigest(platform: Platform, files: Entry[]): string {
    const hash = createHash("sha256").update(`${platform}\0`);

    for (const { name, mode, bytes } of files.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        hash.update(`${Buffer.byteLength(name)}:${name}:${mode}:${bytes.length}:`).update(bytes);
    }

    return hash.digest("hex");
}

export async function enginePlatform(docker: Docker): Promise<Platform> {
    const result = await docker(["info", "--format", "{{.OSType}}/{{.Architecture}}"]);

    if (["linux/x86_64", "linux/amd64"].includes(result)) {
        return "linux/amd64";
    }

    if (["linux/aarch64", "linux/arm64"].includes(result)) {
        return "linux/arm64";
    }

    throw needsAttention("Docker did not confirm a supported Linux image platform");
}

const HEADROOM_UNKNOWN =
    "Cannot verify Docker storage headroom on this engine. Use a supported local Linux engine; containerd storage requires an operator-attested NADI_DOCKER_CONTAINERD_ROOT.";
const DESKTOP_HEADROOM_UNKNOWN =
    "Cannot verify Docker storage headroom. Use local Docker Desktop in Linux containers mode and make sure Nadi can read the profile drive.";

export type BuildStoreProbe = { socket: (path: string) => boolean; free: (path: string) => bigint };
const hostStore: BuildStoreProbe = {
    socket: (path) => {
        const stat = lstatSync(path);

        return stat.isSocket() && stat.uid === 0;
    },
    free: storageFree,
};

export async function requireBuildSpace(
    docker: Docker,
    remote: boolean,
    containerdRoot: string | undefined,
    store?: BuildStoreProbe,
    platform = process.platform,
): Promise<void> {
    const desktop = platform === "win32" || platform === "darwin";
    const unknownMessage = desktop ? DESKTOP_HEADROOM_UNKNOWN : HEADROOM_UNKNOWN;
    const locate = desktop
        ? desktopStorePaths(docker, remote)
        : storePaths(docker, remote, containerdRoot, store?.socket ?? hostStore.socket);
    const paths = await locate.catch(() => undefined);

    if (!paths) {
        throw new HttpError(409, unknownMessage);
    }

    let free: bigint[];
    const fallbackFree = desktop ? filesystemFree : hostStore.free;

    try {
        free = paths.map(store?.free ?? fallbackFree);
    } catch {
        throw new HttpError(409, unknownMessage);
    }

    if (free.some((bytes) => bytes < MIN_FREE)) {
        throw new HttpError(
            409,
            desktop
                ? "Docker Desktop needs at least 5 GiB free on the profile drive. Free space on the drive that holds your home directory, then try again."
                : "Docker storage needs at least 5 GiB free on each store. Free space using Docker's maintenance tools, then try again.",
        );
    }
}

async function desktopStorePaths(docker: Docker, remote: boolean): Promise<string[] | undefined> {
    const host = process.env.DOCKER_HOST;

    if (remote || (host && !LOCAL_DESKTOP_ENDPOINT.test(host))) {
        return undefined;
    }

    const endpoint = await docker([
        "context",
        "inspect",
        "--format",
        '{{(index .Endpoints "docker").Host}}',
    ]);

    if (!LOCAL_DESKTOP_ENDPOINT.test(endpoint)) {
        return undefined;
    }

    const [os, type, security] = JSON.parse(
        await docker([
            "info",
            "--format",
            "[{{json .OperatingSystem}},{{json .OSType}},{{json .SecurityOptions}}]",
        ]),
    ) as [string, string, string[] | null];

    if (
        os !== "Docker Desktop" ||
        type !== "linux" ||
        (security !== null && security.some((option) => option.startsWith("name=rootless")))
    ) {
        return undefined;
    }

    // Docker Desktop normally keeps its VM disk image on the user's profile drive.
    return [homedir()];
}

async function storePaths(
    docker: Docker,
    remote: boolean,
    containerdRoot: string | undefined,
    socket: BuildStoreProbe["socket"],
): Promise<string[] | undefined> {
    if (
        !(await localBindEngine(docker, remote)) ||
        !socket("/run/docker.sock") ||
        !(await fixedBuildKit(docker))
    ) {
        return undefined;
    }

    const [root, driver, status, endpoint] = JSON.parse(
        await docker([
            "info",
            "--format",
            "[{{json .DockerRootDir}},{{json .Driver}},{{json .DriverStatus}},{{json .Containerd}}]",
        ]),
    ) as [string, string, string[][] | null, { Address?: string } | null];
    const snapshotter = status?.some(
        ([key, value]) => key === "driver-type" && value === "io.containerd.snapshotter.v1",
    );

    if (driver === "overlay2" && !snapshotter) {
        return [root];
    }

    if (
        driver === "overlayfs" &&
        snapshotter &&
        containerdRoot &&
        endpoint?.Address &&
        isAbsolute(endpoint.Address) &&
        socket(endpoint.Address)
    ) {
        return [root, containerdRoot];
    }

    return undefined;
}

async function fixedBuildKit(docker: Docker): Promise<boolean> {
    if ((await docker(["context", "show"])) !== "default") {
        return false;
    }

    const builder = await docker(["buildx", "inspect", "default"]);
    const endpoints = builder
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("Endpoint:"));

    return (
        /^Driver:[ \t]+docker$/m.test(builder) &&
        endpoints.length === 1 &&
        /^Endpoint:[ \t]+default$/.test(endpoints[0]!)
    );
}

function storageFree(path: string): bigint {
    if (
        path === "/" ||
        !isAbsolute(path) ||
        resolve(path) !== path ||
        realpathSync(path) !== path ||
        !lstatSync(path).isDirectory()
    ) {
        throw new Error("Invalid storage location");
    }

    return filesystemFree(path);
}

function filesystemFree(path: string): bigint {
    const { bsize, bavail } = statfsSync(path, { bigint: true });

    return bsize * bavail;
}

export class ComputerImages {
    readonly pin: string;
    readonly #owner: string;
    readonly #prefix: string;
    readonly #legacyPrefix: string;
    readonly #docker: Docker;
    readonly #platform: NodeJS.Platform;

    constructor(owner: string, docker: Docker, platform: NodeJS.Platform = process.platform) {
        this.#owner = owner;
        this.#docker = docker;
        this.#platform = platform;
        const ownerKey = createHash("sha256").update(owner).digest("hex").slice(0, 24);

        this.#prefix = `nadi-computer-c4b-${ownerKey}`;
        this.#legacyPrefix = `noid-computer-c4b-${ownerKey}`;
        this.pin = `${this.#prefix}:previous-good`;
    }

    async id(ref: string): Promise<string | undefined> {
        return this.#read(ref, "{{.Id}}");
    }

    async describe(ref: string): Promise<ManagedImage | undefined> {
        const raw = await this.#read(
            ref,
            '[{{json .Id}},{{json (index .Config "Labels")}},{{json .RepoTags}},{{json .RepoDigests}}]',
        );

        if (raw === undefined) {
            return undefined;
        }

        const [id, labels, tags, digests] = JSON.parse(raw) as [
            string,
            Record<string, string> | null,
            string[] | null,
            string[] | null,
        ];
        const base = { id, tags: tags ?? [], digests: digests ?? [] };
        const keys = imageLabelKeys(labels);
        const owner = labels?.[keys.owner];
        const legacy =
            keys === LEGACY_IMAGE_LABELS ||
            [ref, ...base.tags].some((tag) => tag.startsWith(`${this.#legacyPrefix}:`));

        if (
            !IMAGE_ID.test(id) ||
            (IMAGE_ID.test(ref) && id !== ref) ||
            (owner && owner !== this.#owner)
        ) {
            throw needsAttention("Docker returned an unrecognized Computer image");
        }

        if (!owner) {
            return {
                ...base,
                owned: false,
                packages: EMPTY_PACKAGES,
                ...(legacy && { legacy: true }),
            };
        }

        const managed = { ...base, owned: true, ...managedLabels(labels!, keys) };

        return legacy ? { ...managed, legacy: true } : managed;
    }

    async #read(ref: string, format: string): Promise<string | undefined> {
        try {
            return await this.#docker(["image", "inspect", "--format", format, ref]);
        } catch (error) {
            if (error instanceof Error && NO_IMAGE.test(error.message)) {
                return undefined;
            }

            throw error;
        }
    }

    async #refs(prefix = this.#prefix): Promise<string[]> {
        const out = await this.#docker([
            "image",
            "ls",
            "--filter",
            `reference=${prefix}:*`,
            "--format",
            "{{.Repository}}:{{.Tag}}",
        ]);

        return out ? [...new Set(out.split("\n"))] : [];
    }

    async checkEmpty(): Promise<void> {
        if ((await this.#refs()).length || (await this.#refs(this.#legacyPrefix)).length) {
            throw needsAttention(
                "the canonical container is missing but its image history remains; reconcile exact IDs before starting",
            );
        }
    }

    async #pinned(forWrite: boolean): Promise<string | undefined> {
        const current = await this.id(this.pin);
        const oldPin = `${this.#legacyPrefix}:previous-good`;
        const legacy = await this.describe(oldPin);

        if (legacy && (!legacy.owned || !legacy.legacy || !legacy.tags.includes(oldPin))) {
            throw needsAttention("the existing previous-good Computer image is not recognized");
        }

        if (legacy && current !== undefined && current !== legacy.id) {
            throw needsAttention("the canonical and existing previous-good Computer refs disagree");
        }

        if (legacy && forWrite) {
            throw needsAttention("the existing previous-good Computer image is lookup only");
        }

        return current ?? legacy?.id;
    }

    async verifyPin(expected: string | undefined, { forWrite = false } = {}): Promise<void> {
        if ((await this.#pinned(forWrite)) !== expected) {
            throw needsAttention(
                "the previous-good image ref differs from the committed Computer record",
            );
        }
    }

    async retainPrevious(expected: string | undefined, next: string): Promise<void> {
        if ((await this.#pinned(false)) === next) {
            return;
        }

        await this.verifyPin(expected, { forWrite: true });
        const predecessor = await this.describe(next);

        if (predecessor?.legacy) {
            throw needsAttention("the existing Computer image cannot be retagged for recovery");
        }

        await this.#docker(["image", "tag", next, this.pin]);
        await this.verifyPin(next);
    }

    async reclaim(keep: Set<string>): Promise<void> {
        for (const ref of await this.#refs()) {
            if (ref !== this.pin) {
                await this.#dropUnused(ref, keep);
            }
        }
    }

    async #dropUnused(ref: string, keep: Set<string>): Promise<void> {
        const found = await this.describe(ref);

        if (!found || keep.has(found.id)) {
            return;
        }

        if (
            !found.owned ||
            found.legacy ||
            `${this.#prefix}:candidate-${found.input}-${found.attempt}` !== ref ||
            found.tags.some((tag) => tag !== ref) ||
            found.digests.some((digest) => digest !== `${this.#prefix}@${found.id}`)
        ) {
            throw needsAttention("image cleanup is blocked by an unrecognized or foreign ref");
        }

        const users = await this.#docker([
            "ps",
            "--all",
            "--filter",
            `ancestor=${found.id}`,
            "--format",
            "{{.ID}}",
        ]);

        if (users || (await this.id(ref)) !== found.id) {
            throw needsAttention("image cleanup is blocked by a Docker consumer or changed ref");
        }

        await this.#docker(["image", "rm", ref]);
    }

    /** Pin Linux builds to `default`; on Desktop use the verified local active context so Buildx does not reject `default` or honor `BUILDX_BUILDER`. */
    async #builder(): Promise<string> {
        if (this.#platform !== "win32" && this.#platform !== "darwin") {
            return "default";
        }

        const context = (await this.#docker(["context", "show"])).trim();

        if (!context || context.startsWith("-") || /\s/.test(context)) {
            throw needsAttention("Docker did not report a usable local Desktop context");
        }

        const endpoint = (
            await this.#docker([
                "context",
                "inspect",
                context,
                "--format",
                '{{(index .Endpoints "docker").Host}}',
            ])
        ).trim();

        if (!LOCAL_DESKTOP_ENDPOINT.test(endpoint)) {
            throw needsAttention("Docker Desktop active context does not point to a local engine");
        }

        return context;
    }

    async build(plan: ImagePlan, fixtureRef?: string): Promise<ManagedImage> {
        const builder = await this.#builder();
        const attempt = randomUUID();
        const tag = fixtureRef ?? `${this.#prefix}:candidate-${plan.digest}-${attempt}`;
        const context = mkdtempSync(join(tmpdir(), "nadi-image-"));
        const labels = {
            [IMAGE_LABELS.owner]: this.#owner,
            [IMAGE_LABELS.input]: plan.digest,
            [IMAGE_LABELS.packages]: JSON.stringify(plan.packages),
            [IMAGE_LABELS.attempt]: attempt,
        };

        try {
            for (const { name, mode, bytes } of plan.files) {
                const path = join(context, name);

                mkdirSync(dirname(path), { recursive: true });

                // Under the server's umask 077 nested folders are 0700, and COPY keeps that mode.
                for (let dir = dirname(path); dir.startsWith(context + sep); dir = dirname(dir)) {
                    chmodSync(dir, 0o755);
                }

                writeFileSync(path, bytes, { mode });
                // A restrictive server umask must not silently change the context after hashing its mode.
                chmodSync(path, mode);
            }

            const reported = await packAndBuild(context, this.#docker, [
                "build",
                "--quiet",
                "--builder",
                builder,
                "--platform",
                plan.platform,
                "--tag",
                tag,
                ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "FTP_PROXY"].flatMap(
                    (key) => ["--build-arg", `${key}=`, "--build-arg", `${key.toLowerCase()}=`],
                ),
                ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
                "-",
            ]);
            const image = await this.describe(tag);

            if (
                !image?.owned ||
                image.legacy ||
                image.id !== reported ||
                image.input !== plan.digest ||
                image.attempt !== attempt
            ) {
                throw needsAttention("Docker did not confirm the exact prepared image");
            }

            return image;
        } finally {
            rmSync(context, { recursive: true, force: true });
        }
    }
}

function imageLabelKeys(labels: Record<string, string> | null): typeof IMAGE_LABELS {
    const has = (keys: typeof IMAGE_LABELS) =>
        Object.values(keys).some((key) => labels && key in labels);

    if (!has(LEGACY_IMAGE_LABELS)) {
        return IMAGE_LABELS;
    }

    if (has(IMAGE_LABELS)) {
        throw needsAttention("the Computer image mixes different generations of build metadata");
    }

    return LEGACY_IMAGE_LABELS;
}

function managedLabels(labels: Record<string, string>, keys: typeof IMAGE_LABELS) {
    const input = labels[keys.input];
    const raw = labels[keys.packages];
    const attempt = labels[keys.attempt];

    if (
        !input ||
        !INPUT.test(input) ||
        !raw ||
        raw.length > 4096 ||
        !attempt ||
        !/^[a-f0-9-]{36}$/.test(attempt)
    ) {
        throw needsAttention("the managed Computer image has invalid build metadata");
    }

    try {
        return { input, packages: imagePackages(JSON.parse(raw)), attempt };
    } catch {
        throw needsAttention("the managed Computer image has an invalid package list");
    }
}

function tarBinary(): string {
    if (process.platform !== "win32") {
        return "tar";
    }

    const systemTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

    return existsSync(systemTar) ? systemTar : "tar.exe";
}

async function packAndBuild(context: string, docker: Docker, args: string[]): Promise<string> {
    const tar = spawn(tarBinary(), ["-C", context, "-cf", "-", "."], {
        stdio: ["ignore", "pipe", "inherit"],
        windowsHide: true,
    });
    const packed = new Promise<void>((resolve, reject) => {
        tar.once("error", reject);
        tar.once("close", (code) =>
            code === 0 ? resolve() : reject(new Error("Could not pack the Computer build context")),
        );
    });

    try {
        const [, id] = await Promise.all([packed, docker(args, tar.stdout!)]);

        return id;
    } catch (error) {
        tar.kill();
        await packed.catch(() => {});

        throw error;
    }
}
