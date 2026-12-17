import { createHash } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { hostRealpath } from "../../runtime/paths.ts";
import { canonical, exactPath, outsideData } from "./paths.ts";
import { liveFile, snapshotReceipt } from "./sqlite/sqlite-files.ts";
import type { HistorySettings } from "./types.ts";

const roots = [
    ["claude-jsonl", "claude-projects", "Claude Code", ".claude/projects"],
    ["codex-jsonl", "codex-sessions", "Codex", ".codex/sessions"],
    ["pi-jsonl", "pi-sessions", "Pi", ".pi/agent/sessions"],
    ["gemini-jsonl", "gemini-brain", "Gemini / Antigravity", ".gemini/antigravity-cli/brain"],
] as const;

type Host = { home: string; dataDir: string; config: { externalHistory: HistorySettings } };

function probe(home: string, data: string, relative: string, directory = true) {
    try {
        const path = exactPath(join(home, relative));

        outsideData(path, data, directory);
        // canonical uses realpath, which would follow even an intermediate link before rejecting it.
        let current = home;

        for (const part of ["", ...relative.split("/")]) {
            current = join(current, part);

            if (lstatSync(current).isSymbolicLink()) {
                return;
            }
        }

        return canonical(path, data, directory).path;
    } catch {
        return;
    }
}

function* profiles(path: string | undefined) {
    let dir;

    try {
        dir = path && opendirSync(path, { bufferSize: 20 });

        for (let i = 0; dir && i < 20; i++) {
            const entry = dir.readSync();

            if (!entry) {
                break;
            }

            if (entry.isDirectory()) {
                yield entry.name;
            }
        }
    } catch {
        // Profiles may belong to a different user.
    } finally {
        if (dir) {
            dir.closeSync();
        }
    }
}

function hermesStatus(
    path: string,
    data: string,
    snapshotDir: string | undefined,
    snapshotLabel: string,
) {
    try {
        liveFile({ path }, data, true);

        return { status: "ready" };
    } catch {
        // Only the private EH0 publication metadata can establish a snapshot binding.
    }

    try {
        snapshotReceipt({ path, snapshotDir, snapshotLabel }, data);

        return { status: "ready", mode: "snapshot", snapshotDir, snapshotLabel };
    } catch {
        const setup =
            process.platform === "win32"
                ? "On Windows run scripts/sqlite-wal-backup.py with Python and set snapshotDir to its private destination. "
                : "";

        return {
            status: "needs_snapshot",
            prompt: `${setup}Help me set up a read-only Hermes snapshot (EH0) for ${JSON.stringify(path)} following Nadi's docs/ops/sqlite-backup.md and External History setup. If Hermes is not at that path (for example in Docker or another folder), search for where Hermes stores its state.db/lcm.db and ask me for confirmation before reading or setting up anything.`,
        };
    }
}

function* hermes(root: string, data: string, snapshotDir: string | undefined, local: boolean) {
    const names = profiles(probe(root, data, "profiles"));

    for (const name of ["", ...names]) {
        for (const file of ["state.db", "lcm.db"]) {
            const relative = name ? `profiles/${name}/${file}` : file;
            const path = probe(root, data, relative, false);

            if (path) {
                const key = createHash("sha256")
                    .update(local ? root.toLowerCase() + "\0" + relative : relative)
                    .digest("hex")
                    .slice(0, 16);

                yield {
                    id: `hermes-${key}`,
                    harness: "hermes-sqlite",
                    label: `Hermes${local ? " (LocalAppData)" : ""} · ${relative}`.slice(0, 80),
                    path,
                    ...hermesStatus(path, data, snapshotDir, relative),
                };
            }
        }
    }
}

export function detectHistory({ home, dataDir, config }: Host) {
    const resolvedHome = hostRealpath(home);
    const data = hostRealpath(dataDir);
    const candidates = [];

    for (const [harness, id, label, relative] of roots) {
        const path = probe(resolvedHome, data, relative);

        if (path) {
            candidates.push({ harness, id, label, path, status: "ready" });
        }
    }

    const primary = probe(resolvedHome, data, ".hermes");
    const local = process.platform === "win32" && process.env.LOCALAPPDATA;
    const additional = local && probe(local, data, "hermes");
    const backups = probe(resolvedHome, data, "hermes-db-backups");

    if (primary) {
        candidates.push(...hermes(primary, data, backups, false));
    }

    if (additional && additional !== primary) {
        candidates.push(...hermes(additional, data, backups, true));
    }

    return candidates.map((candidate) => {
        const existing = config.externalHistory.sources.find(({ path }) => path === candidate.path);

        return { ...candidate, alreadyConfigured: Boolean(existing), existingId: existing?.id };
    });
}
