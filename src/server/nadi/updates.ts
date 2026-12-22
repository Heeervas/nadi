/**
 * Updates of Nadi itself, for Settings → Server. It only looks and asks: the launcher installs an update,
 * with `nadi update`, once this server has stopped. What it remembers is in update.json, as for the CLI.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectZipArchive } from "../../launcher/recovery/update.ts";
import {
    checkForUpdate,
    currentBranch,
    git,
    headSha,
    isGitCheckout,
    refuseDataDowngrade,
    refuseUnpublishedCommits,
    trackedChanges,
    type UpdateCheckResult,
} from "../../launcher/recovery/update-git.ts";
import {
    type Channel,
    isChannel,
    type LastUpdate,
    readUpdateState,
    recordUpdate,
    sanitize,
    saveChannel,
} from "../../launcher/recovery/update-state.ts";
import { resolveNpm, updaterEnv } from "../../npm-cli.ts";
import { APP_ROOT } from "../runtime/config.ts";
import { describe, HttpError } from "../runtime/errors.ts";
import { atLeast, nadiVersion } from "../runtime/versions.ts";

/** One exact move, as the owner confirmed it. */
type ZipUpdate = {
    kind: "zip";
    uploadPath: string;
    sha256: string;
    targetVersion: string;
    targetRef: string;
};

export type UpdateRequest =
    | ZipUpdate
    | {
          kind?: "git";
          channel: Channel;
          fromSha: string;
          toSha: string;
          targetRef: string;
      };

/** What the process around the server can do. Without `launcherUpdate`, an update can only be looked at. */
export interface UpdateHost {
    launcherUpdate?: boolean;
    launcherRestartRecommended?: boolean;
    /** Resolves once the launcher has agreed to install this after the server stops. */
    requestUpdate?(update: UpdateRequest): Promise<void>;
    /** Stop the server for the accepted update. */
    update?(): void;
    /** Tests use a checkout of their own. */
    updateCheckout?: string;
    checkForUpdate?: typeof checkForUpdate;
}

interface Installed {
    sha?: string;
    ref?: string;
}

export interface CustomBotAdvisory {
    id: string;
    title: string;
    summary: string;
    prompt: string;
}

interface ReleaseBotAdvisory extends CustomBotAdvisory {
    since: string;
}

const BUILTIN_PROMPTS_DIR = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../prompts/nadi",
);

function readUpgradePrompt(id: string, fallback: string): string {
    try {
        const raw = readFileSync(join(BUILTIN_PROMPTS_DIR, `${id}.md`), "utf8");

        return raw.replace(/^---\n[\s\S]*?\n---\n*/, "").trim() || fallback;
    } catch {
        return fallback;
    }
}

const CUSTOM_BOT_ADVISORIES: readonly ReleaseBotAdvisory[] = [
    {
        id: "orchestration-unification-0.16",
        since: "0.16.0",
        title: "Review custom bots after updating",
        summary:
            "This update unifies team orchestration, bot_delegate, portable worker context, and worktree acceptance. Custom bots are never changed automatically.",
        prompt: [
            "Review my custom bots after updating to Nadi v{version}. Do not edit any files or bot settings yet.",
            "1. Inspect each custom bot's profile, instructions, tool groups, and delegation/MCP permissions.",
            "2. Compare them against current Nadi capabilities: unified `team` orchestration, `bot_delegate`, portable worker context and memory modes, and worktree `accept`.",
            "3. Propose concrete diffs or setting changes only where a custom bot benefits (for example adding `team` on coordinators: it runs both quick workers and linked sessions) or still references retired tools (`subagent`, `bot_intercom`, `session_start`, `session_send`).",
            "4. Wait for my confirmation before applying any edits.",
        ].join("\n"),
    },
    {
        id: "setup-review-0.17",
        since: "0.17.0",
        title: "Review your setup after updating to v0.17.0",
        summary:
            "Proactivity v2 (Test mode removed, cost & model controls), Vitals/sidebar pins, bulk bot settings, and Computer AT-SPI2 (recreate image if used). Also available in Prompts → Upgrade review (v0.17).",
        prompt: readUpgradePrompt(
            "upgrade-0.17",
            "Review my setup after updating to Nadi v{version} (Proactivity v2, Vitals, bulk bot settings, Computer AT-SPI2) and propose obvious fixes plus a short decision questionnaire.",
        ),
    },
];

export interface UpdateStatus extends Installed {
    version: string;
    channel: Channel;
    git: boolean;
    canApply: boolean;
    canApplyZip: boolean;
    canApplyReason?: string;
    launcherRestartRecommended: boolean;
    lastCheck?: UpdateCheckResult;
    lastUpdate?: Pick<
        LastUpdate,
        "ok" | "at" | "targetRef" | "toSha" | "computerChanged" | "computerDown" | "error"
    >;
    customBotAdvisory?: CustomBotAdvisory;
}

function confirmedSha(value: unknown, name: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{40,64}$/.test(value)) {
        throw new HttpError(400, `${name} must be the full commit the owner confirmed.`);
    }

    return value;
}

/** Git's own words can hold a remote's credentials. */
function refusal(error: unknown): HttpError {
    return error instanceof HttpError
        ? new HttpError(error.status, sanitize(error.message))
        : new HttpError(409, sanitize(describe(error)));
}

export class Updates {
    readonly #data: string;
    readonly #host: UpdateHost;
    readonly #checkout: string;
    #checking: { channel: Channel; result: Promise<UpdateCheckResult> } | undefined;
    #busy = false;
    #uploads = new Map<string, ZipUpdate>();

    constructor(data: string, host: UpdateHost) {
        this.#data = data;
        this.#host = host;
        this.#checkout = host.updateCheckout ?? APP_ROOT;
    }

    /** What is installed and what the last check found. Local only: it never asks the remote. */
    async status(): Promise<UpdateStatus> {
        const installed = await this.#installed();
        const { channel, lastCheck, lastUpdate } = readUpdateState(this.#data);
        const reason = this.#cannotApply(installed);
        const current = lastCheck?.channel === channel && lastCheck.currentSha === installed.sha;

        const git = isGitCheckout(this.#checkout);
        const version = nadiVersion();
        const shown = shownUpdate(lastUpdate, installed.sha);

        return {
            ...installed,
            version,
            channel,
            git,
            canApply: reason === undefined,
            canApplyZip: this.#host.launcherUpdate === true && Boolean(this.#host.requestUpdate),
            canApplyReason: reason,
            launcherRestartRecommended: this.#host.launcherRestartRecommended === true,
            lastCheck: current ? lastCheck : undefined,
            lastUpdate: shown,
            customBotAdvisory: customBotAdvisoryFor(version, shown),
        };
    }

    async #installed(): Promise<Installed> {
        if (!isGitCheckout(this.#checkout)) {
            return {};
        }

        try {
            const sha = await headSha(this.#checkout);
            const ref =
                (await currentBranch(this.#checkout)) ??
                (await git(this.#checkout, ["tag", "--points-at", sha])).split("\n")[0];

            return { sha, ref: ref || undefined };
        } catch {
            // No Git here, or it does not trust this folder.
            return {};
        }
    }

    #cannotApply({ sha }: Installed): string | undefined {
        if (!isGitCheckout(this.#checkout)) {
            return "This installation has no Git checkout. Update it with nadi update --from.";
        }

        if (sha === undefined) {
            return "Git cannot read this installation's checkout.";
        }

        return this.#host.launcherUpdate && this.#host.requestUpdate
            ? undefined
            : "Quit Nadi and start it again with its launcher to update from here, or run nadi update in a terminal.";
    }

    /** Ask the remote, once at a time. A result for a channel the owner has left meanwhile is not kept. */
    async check(): Promise<UpdateCheckResult> {
        const { channel } = readUpdateState(this.#data);

        if (this.#checking?.channel !== channel) {
            const checking = { channel, result: this.#ask(channel, this.#checking?.result) };

            this.#checking = checking;
            void checking.result
                .catch(() => {})
                .finally(() => {
                    if (this.#checking === checking) {
                        this.#checking = undefined;
                    }
                });
        }

        try {
            return await this.#checking.result;
        } catch (error) {
            throw refusal(error);
        }
    }

    /** Two fetches at once would mix up Git's FETCH_HEAD, so a check waits for the one `before` it. */
    async #ask(channel: Channel, before?: Promise<unknown>): Promise<UpdateCheckResult> {
        await before?.catch(() => {});
        const result = await (this.#host.checkForUpdate ?? checkForUpdate)(this.#checkout, channel);
        const sha = await headSha(this.#checkout);

        if (sha === result.currentSha && readUpdateState(this.#data).channel === channel) {
            recordUpdate(this.#data, { lastCheck: result });
        }

        return result;
    }

    setChannel(channel: unknown): void {
        if (!isChannel(channel)) {
            throw new HttpError(400, "The update channel is stable or main.");
        }

        try {
            saveChannel(this.#data, channel);
        } catch (error) {
            throw refusal(error);
        }
    }

    async uploadZip(stream: AsyncIterable<Buffer>, filename: string) {
        if (!/^[^/\\\x00-\x1f]{1,250}\.zip$/i.test(filename)) {
            throw new HttpError(400, "Choose a Nadi .zip file.");
        }

        if (!this.#host.launcherUpdate || !this.#host.requestUpdate || this.#busy) {
            throw new HttpError(409, "ZIP upload is not available right now.");
        }

        this.#busy = true;
        const id = randomUUID();
        const path = join(this.#data, `.update-upload-${id}.zip`);
        const hash = createHash("sha256");
        let bytes = 0;

        try {
            this.#uploads.clear();

            for (const name of await readdir(this.#data)) {
                if (/^\.update-upload-[a-f0-9-]{36}\.zip$/.test(name)) {
                    await rm(join(this.#data, name), { force: true });
                }
            }

            const output = createWriteStream(path, { flags: "wx", mode: 0o600 });

            const meter = async function* () {
                for await (const chunk of stream) {
                    bytes += chunk.length;

                    if (bytes > 100 * 1024 * 1024) {
                        throw new HttpError(413, "The ZIP exceeds 100 MiB.");
                    }

                    hash.update(chunk);
                    yield chunk;
                }
            };

            await pipeline(meter(), output);
            const { targetVersion } = await inspectZipArchive(path, this.#data);
            const sha256 = hash.digest("hex");
            const targetRef = `v${targetVersion}`;

            const release = { sha256, targetVersion, targetRef };

            this.#uploads.set(id, { kind: "zip", uploadPath: path, ...release });

            return { uploadId: id, filename, currentVersion: nadiVersion(), targetVersion, sha256 };
        } catch (error) {
            await rm(path, { force: true });

            throw refusal(error);
        } finally {
            this.#busy = false;
        }
    }

    async #prepareZip(uploadId: unknown, sha256: unknown): Promise<ZipUpdate> {
        const entry = typeof uploadId === "string" && this.#uploads.get(uploadId);

        if (!entry || entry.sha256 !== sha256 || !(await lstat(entry.uploadPath)).isFile()) {
            throw new HttpError(409, "The confirmed ZIP is no longer available. Upload it again.");
        }

        if (isGitCheckout(this.#checkout) && (await trackedChanges(this.#checkout)).length > 0) {
            throw new HttpError(
                409,
                "Commit or stash your Git changes before applying a ZIP update.",
            );
        }

        return entry;
    }

    /** Check everything that can be checked while Nadi runs, then hand the update to the launcher. */
    async apply(input: Record<string, unknown>): Promise<UpdateRequest | { ok: true }> {
        if (this.#busy) {
            throw new HttpError(409, "An update is already starting.");
        }

        this.#busy = true;

        try {
            const update =
                input.kind === "zip"
                    ? await this.#prepareZip(input.uploadId, input.sha256)
                    : await this.#prepare(
                          confirmedSha(input.fromSha, "fromSha"),
                          confirmedSha(input.toSha, "toSha"),
                      );

            resolveNpm({ env: updaterEnv(), posixOrder: "path-first" });
            await this.#host.requestUpdate!(update);

            // Still applying: this server stops next.
            return update.kind === "zip" ? { ok: true } : update;
        } catch (error) {
            this.#busy = false;

            throw refusal(error);
        }
    }

    async #prepare(fromSha: string, toSha: string): Promise<UpdateRequest> {
        const reason = this.#cannotApply(await this.#installed());

        if (reason !== undefined) {
            throw new HttpError(409, reason);
        }

        const changes = await trackedChanges(this.#checkout);

        if (changes.length > 0) {
            throw new HttpError(
                409,
                `The checkout has local changes. Commit or undo them first, or run nadi update --stash in a terminal: ${changes.slice(0, 10).join(", ")}${changes.length > 10 ? ` and ${changes.length - 10} more` : ""}`,
            );
        }

        const target = await this.check();

        if (target.upToDate) {
            throw new HttpError(409, "Nadi is already up to date.");
        }

        if (
            fromSha !== target.currentSha ||
            toSha !== target.targetSha ||
            readUpdateState(this.#data).channel !== target.channel
        ) {
            throw new HttpError(409, "The available update changed. Look at it again first.");
        }

        if (target.channel === "main") {
            await refuseUnpublishedCommits(this.#checkout, target.targetSha);
        }

        await refuseDataDowngrade(this.#checkout, this.#data, target.targetSha);

        return {
            channel: target.channel,
            fromSha: target.currentSha,
            toSha: target.targetSha,
            targetRef: target.targetRef,
        };
    }
}

/** The last update, while it still says something about the commit installed now. */
function shownUpdate(last: LastUpdate | undefined, sha?: string): UpdateStatus["lastUpdate"] {
    if (!last || (last.fromSha !== "" && sha !== (last.ok ? last.toSha : last.fromSha))) {
        return undefined;
    }

    const { ok, at, targetRef, toSha, computerChanged, computerDown, error } = last;

    return { ok, at, targetRef, toSha, computerChanged, computerDown, error };
}

/** Post-update custom-bot review guidance for the installed version, hidden while a failed update notice is shown. */
export function customBotAdvisoryFor(
    version: string,
    lastUpdate?: Pick<LastUpdate, "ok">,
): CustomBotAdvisory | undefined {
    if (lastUpdate?.ok === false) {
        return undefined;
    }

    const match = CUSTOM_BOT_ADVISORIES.findLast((entry) => atLeast(version, entry.since));

    if (!match) {
        return undefined;
    }

    return {
        id: match.id,
        title: match.title,
        summary: match.summary,
        prompt: match.prompt.replaceAll("{version}", version),
    };
}
