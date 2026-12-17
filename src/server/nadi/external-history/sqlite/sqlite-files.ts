import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readFileSync,
    readlinkSync,
    readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { unavailable } from "../bounds.ts";
import { canonical } from "../paths.ts";
import type { HistorySource, Resolution } from "../types.ts";

const MANIFEST_BYTES = 64 * 1024;
const EH0_GENERATION = /^generations\/\d{8}T\d{6}\.\d{6}Z$/;

type Opened = { path: string; resolution: Resolution; snapshotIdentity?: string };

export class CannotReadLive extends Error {}

function readOnlyMounts() {
    const readOnly = new Set<string>();

    for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
        const [id, , , , , options] = line.split(" ", 6);

        if (id && options?.split(",").includes("ro")) {
            readOnly.add(id);
        }
    }

    return readOnly;
}

function requireReadOnlyMount(path: string, readOnly: Set<string>) {
    // fdinfo identifies the actual mount even with stacked or separately bind-mounted paths. access(W_OK)
    // alone can't distinguish a read-only mount from DAC denial when the mode also forbids writing.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];

        if (!id || !readOnly.has(id)) {
            throw new CannotReadLive();
        }
    } finally {
        closeSync(fd);
    }
}

function liveSidecar(path: string, data: string, mounts: Set<string>) {
    try {
        if (lstatSync(path).isSymbolicLink()) {
            throw unavailable();
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return false;
        }

        throw error;
    }

    if (canonical(path, data, false).stat.nlink !== 1) {
        throw unavailable();
    }

    requireReadOnlyMount(path, mounts);

    return true;
}

export function liveFile(
    source: Pick<HistorySource, "path">,
    data: string,
    metadataOnly = false,
): Opened {
    if (canonical(source.path, data, false).stat.nlink !== 1) {
        throw unavailable();
    }

    if (process.platform !== "linux") {
        throw new CannotReadLive();
    }

    // A last-close may replace both sidecars after preflight. For WAL, require a read-only mount, not
    // permission bits on the old files. A read-only mount also prevents SQLite from creating them.
    const mounts = readOnlyMounts();

    requireReadOnlyMount(dirname(source.path), mounts);
    requireReadOnlyMount(source.path, mounts);

    const wal = liveSidecar(source.path + "-wal", data, mounts);
    const shm = liveSidecar(source.path + "-shm", data, mounts);

    liveSidecar(source.path + "-journal", data, mounts);

    // Discovery cannot inspect the DB header to rule out WAL mode.
    if ((!wal || !shm) && (metadataOnly || usesWal(source.path))) {
        throw new CannotReadLive();
    }

    return { path: source.path, resolution: { resolvedMode: "live" } };
}

function usesWal(path: string) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const header = Buffer.alloc(20);

        return readSync(fd, header) === header.length && (header[18] === 2 || header[19] === 2);
    } finally {
        closeSync(fd);
    }
}

function privatePath(path: string, data: string, directory: boolean) {
    if (lstatSync(path).isSymbolicLink()) {
        throw unavailable();
    }

    const { stat: info } = canonical(path, data, directory);

    if (
        (process.platform !== "win32" && (info.mode & 0o777) !== (directory ? 0o700 : 0o600)) ||
        (!directory && info.nlink !== 1)
    ) {
        throw unavailable();
    }

    return info;
}

function withPrivateFile<T>(path: string, data: string, take: (fd: number, size: number) => T) {
    const info = privatePath(path, data, false);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const current = fstatSync(fd);

        if (current.ino !== info.ino || current.dev !== info.dev) {
            throw unavailable();
        }

        return take(fd, current.size);
    } finally {
        closeSync(fd);
    }
}

type Manifest = {
    timestamp?: string;
    databases?: {
        label?: string;
        file?: string;
        status?: string;
        size_bytes?: number;
        sha256?: string;
        source_path_sha256?: string;
    }[];
};

type SnapshotBinding = Pick<HistorySource, "path" | "snapshotDir" | "snapshotLabel">;

function privateText(path: string, data: string, limit: number) {
    return withPrivateFile(path, data, (fd, size) => {
        if (size > limit || size === 0) {
            throw unavailable();
        }

        const bytes = Buffer.alloc(size);

        if (readSync(fd, bytes) !== size) {
            throw unavailable();
        }

        return bytes.toString("utf8");
    });
}

function readLatestPointer(dir: string, data: string) {
    const path = join(dir, "latest");
    const pointer = lstatSync(path).isSymbolicLink()
        ? readlinkSync(path)
        : privateText(path, data, 128).trim();

    if (!EH0_GENERATION.test(pointer)) {
        throw unavailable();
    }

    return pointer;
}

function receipt(root: string, data: string, source: SnapshotBinding) {
    const manifest = JSON.parse(
        privateText(join(root, "manifest.json"), data, MANIFEST_BYTES),
    ) as Manifest;
    const binding = process.platform === "win32" ? source.path.toLowerCase() : source.path;
    const timestamp = Date.parse(manifest.timestamp ?? "");
    const entries =
        Array.isArray(manifest.databases) &&
        manifest.databases.filter((entry) => entry?.label === source.snapshotLabel);
    const entry = entries && entries.length === 1 ? entries[0] : undefined;

    if (
        !entry ||
        entry.status !== "verified" ||
        entry.source_path_sha256 !== createHash("sha256").update(binding).digest("hex") ||
        !/^\d{4,8}\.db$/.test(entry.file ?? "") ||
        !/^[a-f\d]{64}$/.test(entry.sha256 ?? "") ||
        !Number.isFinite(timestamp)
    ) {
        throw unavailable();
    }

    return { entry, timestamp };
}

function hashSnapshot(
    fd: number,
    size: number,
    expected: number | undefined,
    sha: string | undefined,
    checkTime: () => void,
) {
    if (size < 100 || size !== expected) {
        throw unavailable();
    }

    const hash = createHash("sha256");
    const buffer = Buffer.alloc(256 * 1024);
    let read = readSync(fd, buffer, 0, Math.min(size, buffer.length), null);

    // EH0 publishes a self-contained rollback-journal database, never a live WAL file.
    if (read < 100 || buffer[18] !== 1 || buffer[19] !== 1) {
        throw unavailable();
    }

    let total = 0;

    while (read > 0 && total < size) {
        checkTime();
        hash.update(buffer.subarray(0, read));
        total += read;
        read = readSync(fd, buffer, 0, Math.min(size - total, buffer.length), null);
    }

    if (total !== size || hash.digest("hex") !== sha) {
        throw unavailable();
    }
}

/** Check the EH0 publication metadata without opening the snapshot database. */
export function snapshotReceipt(source: SnapshotBinding, data: string) {
    if (!source.snapshotDir) {
        throw unavailable();
    }

    const dir = source.snapshotDir;

    privatePath(dir, data, true);
    const pointer = readLatestPointer(dir, data);
    const root = join(dir, pointer);

    privatePath(join(dir, "generations"), data, true);
    privatePath(root, data, true);
    const { entry, timestamp } = receipt(root, data, source);
    const path = join(root, entry.file!);
    const { size } = privatePath(path, data, false);

    if (size < 100 || size !== entry.size_bytes) {
        throw unavailable();
    }

    return { path, pointer, entry, timestamp };
}

export function snapshotFile(source: HistorySource, data: string, checkTime: () => void): Opened {
    const { path, pointer, entry, timestamp } = snapshotReceipt(source, data);

    withPrivateFile(path, data, (fd, size) =>
        hashSnapshot(fd, size, entry.size_bytes, entry.sha256, checkTime),
    );

    return {
        path: `${pathToFileURL(path).href}?mode=ro&immutable=1`,
        snapshotIdentity: `${pointer}:${entry.sha256}`,
        resolution: {
            resolvedMode: "snapshot",
            snapshotAgeSeconds: Math.max(0, Math.floor((Date.now() - timestamp) / 1000)),
        },
    };
}
