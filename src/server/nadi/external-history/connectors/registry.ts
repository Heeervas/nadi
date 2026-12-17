import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ConfigStore } from "../../../runtime/config.ts";
import { HttpError } from "../../../runtime/errors.ts";
import { hostRealpath } from "../../../runtime/paths.ts";
import { MAX_SOURCES, unavailable } from "../bounds.ts";
import { canonical, exactPath, outsideData } from "../paths.ts";
import type { HistoryHarness, HistorySettings, HistorySource } from "../types.ts";

import { requireSnapshotDir } from "./hermes-sqlite.ts";

const HARNESSES = new Set<HistoryHarness>([
    "hermes-sqlite",
    "pi-jsonl",
    "claude-jsonl",
    "gemini-jsonl",
    "codex-jsonl",
]);
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function object(input: unknown): Record<string, unknown> {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new HttpError(400, "Expected a source object.");
    }

    return input as Record<string, unknown>;
}

function optionalText(input: unknown, max: number) {
    if (input !== undefined && (typeof input !== "string" || input.length > max || !input.trim())) {
        throw new HttpError(400, "Invalid external history source label.");
    }

    return (input as string | undefined)?.trim();
}

function settings(input: Record<string, unknown>) {
    const { enabled, harness, id, mode = "live" } = input;

    if (
        typeof id !== "string" ||
        !SOURCE_ID.test(id) ||
        !HARNESSES.has(harness as HistoryHarness)
    ) {
        throw new HttpError(400, "Expected a source ID and a supported harness name.");
    }

    if (typeof enabled !== "boolean" || (mode !== "live" && mode !== "snapshot")) {
        throw new HttpError(400, "Expected enabled and a live or snapshot mode.");
    }

    return { id, harness: harness as HistoryHarness, enabled, mode } as const;
}

function snapshotSettings(
    input: Record<string, unknown>,
    path: string,
    sqlite: boolean,
    snapshot: boolean,
) {
    const snapshotDir = input.snapshotDir === undefined ? undefined : exactPath(input.snapshotDir);
    const givenLabel = optionalText(input.snapshotLabel, 256);

    if (
        (snapshot && snapshotDir === undefined) ||
        (!sqlite && snapshotDir !== undefined) ||
        (givenLabel !== undefined && snapshotDir === undefined)
    ) {
        throw new HttpError(400, "Snapshots require a Hermes SQLite source and an EH0 directory.");
    }

    const standard =
        /[\\/]profiles[\\/][^\\/]+[\\/][^\\/]+$/.exec(path)?.[0].slice(1).replaceAll("\\", "/") ??
        basename(path);

    return {
        snapshotDir,
        snapshotLabel: snapshotDir === undefined ? undefined : (givenLabel ?? standard),
    };
}

export function permissionFailure(error: unknown) {
    const { code, errcode } = error as { code?: string; errcode?: number };

    return code === "EACCES" || code === "EPERM" || [8, 14].includes((errcode ?? 0) & 255);
}

function validatePaths(source: Omit<HistorySource, "pathDigest" | "revision">, dataDir: string) {
    const data = hostRealpath(dataDir);
    const directory = source.harness !== "hermes-sqlite";

    outsideData(source.path, data, directory);

    if (source.snapshotDir) {
        canonical(source.snapshotDir, data, true);
    }

    try {
        return canonical(source.path, data, directory).path;
    } catch (error) {
        // A snapshot can be configured for a DB behind Docker's permission boundary.
        const absentSnapshotSource =
            source.mode === "snapshot" && (error as NodeJS.ErrnoException).code === "ENOENT";

        if (!source.snapshotDir || (!permissionFailure(error) && !absentSnapshotSource)) {
            throw error;
        }

        return source.path;
    }
}

function parseSource(input: unknown, dataDir: string) {
    const fields = object(input);
    const base = settings(fields);
    const sqlite = base.harness === "hermes-sqlite";

    if (sqlite) {
        requireSnapshotDir(fields.snapshotDir);
    }

    const path = exactPath(fields.path);
    const snapshot = snapshotSettings(fields, path, sqlite, base.mode === "snapshot");

    if (sqlite && !["state.db", "lcm.db"].includes(basename(path))) {
        throw new HttpError(400, "Choose an exact Hermes state.db or lcm.db file.");
    }

    const source = { ...base, ...snapshot, path, label: optionalText(fields.label, 80) };

    try {
        return { ...source, path: validatePaths(source, dataDir) };
    } catch (error) {
        throw error instanceof HttpError ? error : unavailable();
    }
}

function sameCorpus(a: HistorySource, b: Omit<HistorySource, "revision" | "pathDigest">) {
    return (
        a.path === b.path &&
        a.harness === b.harness &&
        a.mode === b.mode &&
        a.snapshotDir === b.snapshotDir &&
        a.snapshotLabel === b.snapshotLabel
    );
}

export function putSource(
    config: ConfigStore,
    dataDir: string,
    input: unknown,
    options?: { createOnly?: boolean },
) {
    const source = parseSource(input, dataDir);
    const { sources, grants } = config.externalHistory;
    const prior = sources.find(({ id }) => id === source.id);

    if (options?.createOnly && prior) {
        throw new HttpError(409, "An external history source with that ID already exists.");
    }

    if (!prior && sources.length >= MAX_SOURCES) {
        throw new HttpError(400, `External history allows up to ${MAX_SOURCES} sources.`);
    }

    const revision = randomUUID();
    const pathDigest =
        prior && sameCorpus(prior, source)
            ? prior.pathDigest
            : createHash("sha256")
                  .update(
                      JSON.stringify([
                          source.path,
                          source.snapshotDir,
                          source.snapshotLabel,
                          revision,
                      ]),
                  )
                  .digest("hex");
    const saved = { ...source, revision, pathDigest };

    config.setExternalHistory({
        sources: [...sources.filter(({ id }) => id !== source.id), saved],
        grants,
    });

    return saved;
}

export function deleteSource(config: ConfigStore, id: string) {
    const { sources, grants } = config.externalHistory;

    config.setExternalHistory({
        sources: sources.filter((source) => source.id !== id),
        grants: Object.fromEntries(
            Object.entries(grants).map(([bot, grants]) => [
                bot,
                grants.filter(({ sourceId }) => sourceId !== id),
            ]),
        ),
    });
}

export function botGrants(settings: HistorySettings, botId: string) {
    return Object.hasOwn(settings.grants, botId) ? settings.grants[botId]! : [];
}

export function grantSourcesVerified(config: ConfigStore, botId: string, entries: unknown) {
    const settings = config.externalHistory;

    if (
        !Array.isArray(entries) ||
        entries.length > MAX_SOURCES ||
        !entries.every(
            (entry) =>
                entry !== null &&
                typeof entry === "object" &&
                !Array.isArray(entry) &&
                typeof (entry as { sourceId?: unknown }).sourceId === "string" &&
                typeof (entry as { pathDigest?: unknown }).pathDigest === "string",
        )
    ) {
        throw new HttpError(400, "Expected a list of external history source grants.");
    }

    const seen = new Set<string>();
    const grants: { sourceId: string; pathDigest: string }[] = [];

    for (const { sourceId, pathDigest } of entries as { sourceId: string; pathDigest: string }[]) {
        if (seen.has(sourceId)) {
            continue;
        }

        seen.add(sourceId);
        const source = settings.sources.find(({ id }) => id === sourceId);

        if (!source) {
            throw new HttpError(400, "Unknown external history source.");
        }

        if (source.pathDigest !== pathDigest) {
            throw new HttpError(
                409,
                `External history source “${sourceId}” changed since it was loaded. Reopen Bot Tools and re-confirm.`,
            );
        }

        grants.push({ sourceId, pathDigest: source.pathDigest });
    }

    config.setExternalHistory({
        sources: settings.sources,
        grants: { ...settings.grants, [botId]: grants },
    });

    return grants;
}

export function grantSources(config: ConfigStore, botId: string, ids: unknown) {
    const settings = config.externalHistory;

    if (
        !Array.isArray(ids) ||
        ids.length > MAX_SOURCES ||
        !ids.every((id) => typeof id === "string")
    ) {
        throw new HttpError(400, "Expected a list of external history source IDs.");
    }

    const grants = [...new Set<string>(ids)].map((sourceId) => {
        const source = settings.sources.find(({ id }) => id === sourceId);

        if (!source) {
            throw new HttpError(400, "Unknown external history source.");
        }

        return { sourceId, pathDigest: source.pathDigest };
    });

    config.setExternalHistory({
        sources: settings.sources,
        grants: { ...settings.grants, [botId]: grants },
    });

    return grants;
}
