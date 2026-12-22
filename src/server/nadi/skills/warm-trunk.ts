import { fitsSkillList, type SkillList } from "./skills.ts";
import { type Context, withoutAbortSignal } from "@earendil-works/chord/context";
import { parseFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import type { ConversationId, PromptInput } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import path, { posix } from "node:path";
import type { NadiHost } from "../../extension-runtime/host.ts";
import { parseComputerSkill, withinResourceDeadline } from "../../work/files/env-files.ts";
import type { HostFolders } from "./skill-folders.ts";
import { defaultLimit, limitRow, type LimitReader } from "../../runtime/limits.ts";
import { relativeToCwd } from "../../runtime/paths.ts";

export type PreloadedSkill = { name: string; description: string; filePath: string; bytes: number };
type PreloadEntry = { name: string; bytes?: number; ok: boolean; reason?: string };
type PreloadFailure = { name: string; reason: string };
type PreloadRead = { skill: PreloadedSkill; source: string };
const PRELOADED_HEADER =
    "These skills are preloaded: below is the complete current text of each SKILL.md. Do not read their SKILL.md again; read only files under their references/ when needed.\n\n";
const WARNING =
    "Skill preload skipped. Check preloadSkills, the available skills, and the preload limits in Settings → Limits.";

type Candidate = Skill & { fallbackName?: string };

async function readCandidate(env: ExecutionEnv, skill: Candidate, budget: number, ctx: Context) {
    const folder = await env.canonicalPath(skill.baseDir, ctx);
    const file = await env.canonicalPath(skill.filePath, ctx);

    if (!folder.ok || !file.ok) {
        throw new Error("Skill path unavailable");
    }

    const paths = skill.fallbackName === undefined ? path : posix;
    const relative = paths.relative(folder.value, file.value);

    if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${paths.sep}`) ||
        paths.isAbsolute(relative) ||
        (skill.fallbackName !== undefined &&
            /^\/opt\/(?:pi-env|noid|nadi)(?:\/|$)/.test(file.value))
    ) {
        throw new Error("Skill path is outside its package");
    }

    const opened = await env.openBinaryReader(file.value, { noFollow: true }, ctx);

    if (!opened.ok) {
        throw opened.error;
    }

    const reader = opened.value;

    try {
        // Read one byte past the remaining source budget to detect truncation without loading the rest.
        const bytes = await reader.read(0, budget + 1, ctx);

        if (!bytes.ok) {
            throw bytes.error;
        }

        return bytes.value.length > budget ? undefined : bytes.value;
    } finally {
        await reader.close(withoutAbortSignal(ctx));
    }
}

function stillMatches(skill: Candidate, source: string): string | undefined {
    if (skill.fallbackName !== undefined) {
        const parsed = parseComputerSkill(skill.filePath, source, skill.fallbackName);

        return parsed?.name === skill.name && !parsed.disableModelInvocation
            ? parsed.description
            : undefined;
    }

    const { frontmatter } = parseFrontmatter(source);
    const name =
        (typeof frontmatter.name === "string" && frontmatter.name) || path.basename(skill.baseDir);
    const description = frontmatter.description;

    if (
        name === skill.name &&
        typeof description === "string" &&
        description.trim() !== "" &&
        frontmatter["disable-model-invocation"] !== true
    ) {
        return description.trim();
    }

    return undefined;
}

/** How many SKILL.md files are read, or held waiting for their turn, at once. */
const READ_AHEAD = 4;
const UNREADABLE = "Unreadable or invalid SKILL.md";

/** A file's bytes, `undefined` when it is over the budget it was read with, or `"failed"`. */
type EarlyRead = Uint8Array | undefined | "failed";

/** What a skill's early read comes to, against the budget the skills before it left. */
function checkRead(
    candidate: Candidate,
    bytes: EarlyRead,
    budget: { remaining: number; max: number },
    ctx: Context,
): PreloadRead | string {
    if (bytes === "failed") {
        ctx.abortSignal?.throwIfAborted();

        return UNREADABLE;
    }

    if (bytes === undefined || bytes.length > budget.remaining) {
        return `Exceeds ${budget.max / 1024} KiB preload budget`;
    }

    try {
        const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const description = stillMatches(candidate, source);

        if (description !== undefined) {
            const { name, filePath } = candidate;

            return { source, skill: { name, description, filePath, bytes: bytes.length } };
        }
    } catch {
        ctx.abortSignal?.throwIfAborted();
    }

    return UNREADABLE;
}

/**
 * Each planned file's bytes, in the order planned; a plan that is a refusal reads nothing. `left` only shrinks, so an
 * early read's cap never cuts a file that still fits at its turn. Leaving early waits for every opened file to close.
 */
async function* readInOrder(
    env: ExecutionEnv | undefined,
    plans: readonly (Candidate | string)[],
    left: () => number,
    ctx: Context,
) {
    const ahead: Promise<EarlyRead>[] = [];
    let next = 0;

    try {
        while (next < plans.length || ahead.length > 0) {
            while (ahead.length < READ_AHEAD && next < plans.length) {
                const plan = plans[next++]!;

                ahead.push(
                    env === undefined || typeof plan === "string"
                        ? Promise.resolve(undefined)
                        : readCandidate(env, plan, left(), ctx).catch(() => "failed" as const),
                );
            }

            yield await ahead.shift()!;
        }
    } finally {
        await Promise.all(ahead);
    }
}

/** Shared by the editor and the all-or-none skill package preloader. */
async function scanPreloads(
    env: ExecutionEnv | undefined,
    names: readonly string[],
    candidates: readonly Candidate[],
    allowedNames: SkillList,
    ctx: Context,
    limit: LimitReader,
) {
    const maxSkills = limit("skillPreloadCount");
    const maxBytes = limit("skillPreloadBytes");
    const loaded: PreloadRead[] = [];
    const entries: PreloadEntry[] = [];
    const failed: PreloadFailure[] = [];
    const byName = new Map(candidates.map((skill) => [skill.name, skill]));
    let totalBytes = 0;

    // The skill to read for each name, or why there is none.
    const plans = names.map((name, index) => {
        if (index >= maxSkills) {
            return `Exceeds ${maxSkills}-skill preload limit`;
        }

        if (!fitsSkillList([name], allowedNames)) {
            return "Not in skills list";
        }

        if (env === undefined) {
            return "Skill catalogue unavailable";
        }

        const candidate = byName.get(name);

        return candidate?.disableModelInvocation
            ? "Disabled for model invocation"
            : (candidate ?? "Skill not found in catalogue");
    });

    const left = () => maxBytes - totalBytes;
    let index = 0;

    for await (const bytes of readInOrder(env, plans, left, ctx)) {
        const plan = plans[index]!;
        const name = names[index++]!;
        const read =
            typeof plan === "string"
                ? plan
                : checkRead(plan, bytes, { remaining: left(), max: maxBytes }, ctx);

        if (typeof read === "string") {
            failed.push({ name, reason: read });
            entries.push({ name, ok: false, reason: read });
        } else {
            loaded.push(read);
            totalBytes += read.skill.bytes;
            entries.push({ name, ok: true, bytes: read.skill.bytes });
        }
    }

    return {
        loaded,
        check: {
            maxSkills,
            maxBytes,
            totalBytes,
            ok: failed.length === 0,
            entries,
            failed,
        },
    };
}

export async function inspectPreloadSkills(
    env: ExecutionEnv | undefined,
    preloadNames: readonly string[],
    candidates: readonly Candidate[],
    allowedNames: SkillList,
    ctx: Context,
    limit: LimitReader = defaultLimit,
) {
    return (await scanPreloads(env, preloadNames, candidates, allowedNames, ctx, limit)).check;
}

async function loadPreloads(
    host: NadiHost,
    hostSkills: HostSkills,
    { conversationId: id, env }: PromptInput,
    ctx: Context,
) {
    const names = await host.selectedSkills(id, ctx, "preload");

    if (names === undefined || names.length === 0) {
        return [];
    }

    if (env === undefined || env.cwd !== host.cwdOf(id)) {
        throw new Error("Skill preload not available here");
    }

    const { cwd } = env;
    const onHost = host.onHost(id);
    const folders = await host.skillFolders(id, ctx);
    const candidates = onHost
        ? hostSkills(cwd, folders)
        : await host.computerResources(cwd, env, folders).skills(ctx);
    const { loaded, check } = await scanPreloads(env, names, candidates, undefined, ctx, (key) => {
        return host.limit?.(key) ?? limitRow(key).default;
    });
    const current = await host.selectedSkills(id, ctx, "preload");

    if (
        !check.ok ||
        JSON.stringify(current) !== JSON.stringify(names) ||
        cwd !== host.cwdOf(id) ||
        onHost !== host.onHost(id)
    ) {
        throw new Error("Skill preload failed or the session changed");
    }

    return loaded;
}

/** A Host catalogue with a conversation's extra skill folders (`skill-folders.ts`). */
type HostSkills = (cwd: string, folders: HostFolders) => readonly Skill[];

export function warmTrunk(
    host: NadiHost,
    hostSkills: HostSkills,
    report?: NadiHost["setPreloadedSkills"],
    useRelativePaths?: (input: PromptInput) => boolean,
) {
    const warned = new Set<ConversationId>();

    return async (input: PromptInput, context: Context) => {
        const id = input.conversationId;
        let items: PreloadedSkill[] = [];

        try {
            const loaded =
                (process.env.NADI_WARM_TRUNK ?? process.env.NOID_WARM_TRUNK) === "off"
                    ? []
                    : await withinResourceDeadline(
                          (ctx) => loadPreloads(host, hostSkills, input, ctx),
                          context,
                      );

            warned.delete(id);
            items = loaded.map(({ skill }) => skill);
            const cwd = input.env?.cwd ?? input.agent.cwd;
            const onComputer = !host.onHost(id);
            const relative = useRelativePaths?.(input) === true && cwd !== undefined;

            return (
                loaded
                    .map(({ skill, source }, index) => {
                        const displayPath = relative
                            ? relativeToCwd(skill.filePath, cwd, onComputer)
                            : skill.filePath;

                        return `${index === 0 ? PRELOADED_HEADER : ""}## ${skill.name} (${displayPath})\n\n${source.trim()}`;
                    })
                    .join("\n\n") || undefined
            );
        } catch {
            context.abortSignal?.throwIfAborted();

            if (!warned.has(id)) {
                warned.add(id);
                host.notice("warning", WARNING, "owner");
            }

            return undefined;
        } finally {
            report?.(id, items);
        }
    };
}
