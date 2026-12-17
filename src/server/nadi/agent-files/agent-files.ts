/**
 * Agent files: a Markdown file per agent, as Claude Code, pi-web-desktop, and others keep them, with a `name` and a
 * `description` in its frontmatter and its instructions as the body. Nadi makes each one a bot (`Bots.syncAgentFiles`):
 * people talk to it in its thread, and Pi hands it work with `bot_intercom`, or starts a subagent with its instructions
 * (`subagent` with `agent`). The file stays where it is said what the bot is: edit it, and the bot changes; delete it,
 * and the bot goes to the archive.
 *
 * Looked for in, the first of each name winning: `~/.agents/agents/`, Pi's `agents/` (`~/.pi/agent/agents/`), and
 * Claude Code's `~/.claude/agents/`. Tools and system fields restrict the loadout; model and thinking guide new chats.
 */
import {
    closeSync,
    constants,
    fstatSync,
    openSync,
    readdirSync,
    readSync,
    statSync,
    type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { inspect } from "node:util";
import { isAlias, isMap, isScalar, parse, parseDocument } from "yaml";
import { HttpError } from "../../runtime/errors.ts";
import {
    COMPUTER_SHARED,
    COMPUTER_WORKSPACES,
    COMPUTER_WORKSPACES_BOTS,
    inRetiredComputerWorkspaces,
    normalFolder,
    retiredWorkspaceMessage,
} from "../computer/computer.ts";
import { managedPathKey } from "../computer/computer-binds.ts";
import {
    FUNCTION_MODEL_KEYS,
    parseFunctionModels,
    type FunctionModels,
} from "../function-models/function-models.ts";
import { parseProfileModel, type ProfileModel } from "../bots/profile-model.ts";
import { parseMcpEntries } from "../mcp/grants.ts";
import { groupId, parseLocalTools, parseToolsField } from "../tools/tool-groups.ts";
import { parseSystemField, type ToolSelection } from "../tools/policy-types.ts";
import {
    parseTemplateOverrides,
    readTemplateMode,
    type TemplateBinding,
} from "../tools/tool-templates.ts";
import { parseSkillsField } from "../skills/skill-policy.ts";

/** A bot's longest name (`bots.ts`): a file's name is cut to it, so its bot and `subagent` answer to the same one. */
export const MAX_AGENT_NAME = 40;
export const MAX_AGENT_FILE_BYTES = 32 * 1024;

/** Nadi-specific settings: the layout migration moves their top-level copies into `nadi:`. */
const MOVABLE_NADI_FIELDS = new Set([
    ...FUNCTION_MODEL_KEYS,
    "nadiFolder",
    "noidFolder",
    "toolGroups",
    "codemodeTools",
    "preloadSkills",
    "excludeSkills",
    "system",
]);

/** Keys other harnesses also read. `noid:` may hold Nadi's own value; their top-level copies never move. */
export const SHARED_AGENT_FIELDS = [
    "tools",
    "excludeTools",
    "mcp",
    "skills",
    "model",
    "thinking",
] as const;

const SHARED_FIELDS = new Set<string>(SHARED_AGENT_FIELDS);

/** Whether `noid:` may hold this key, with priority over the top-level one. */
export function isNadiAgentField(key: string): boolean {
    return MOVABLE_NADI_FIELDS.has(key) || SHARED_FIELDS.has(key);
}

/** Whether CFG-1's layout migration moves this top-level key into `noid:`. */
export function isMovableNadiField(key: string): boolean {
    return MOVABLE_NADI_FIELDS.has(key);
}

/** Where Nadi reads a shared key: its `nadi:` or legacy `noid:` value or null, the top-level key, or a deliberate link to it. */
export type FileKeySource = "nadi" | "shared" | "linked";
export type FileKeys = Record<(typeof SHARED_AGENT_FIELDS)[number], FileKeySource>;

/** `nadi.X: "@X"` (also `noid.X`): use, and save to, the shared top-level `X`. */
export function nadiLink(key: string): string {
    return `@${key}`;
}

export type AgentFile = TemplateBinding & {
    name: string;
    /** The frontmatter's `description`: the bot's role. */
    description: string;
    /** The body: the bot's instructions. */
    instructions: string;
    /** The frontmatter's `noidFolder`, when it selects a Host directory. */
    folder?: string;
    /** The same field, when it selects a workspace on the Computer. */
    computerFolder?: string;
    /** Present `noidFolder` that cannot be used, rather than a request for a computer bot. */
    folderError?: string;
    toolSelection: ToolSelection;
    mcp?: string[];
    model: { selection: ProfileModel } | { error: string };
    functionModels?: FunctionModels;
    settingsNotices?: string[];
    /** Where each shared key is read from (`agentFileKeys`). */
    fileKeys?: FileKeys;
    invalidTemplateBinding?: true;
    /** Namespaced keys that link their shared top-level key (`"@X"`), including Nadi-specific keys. */
    linkedKeys?: string[];
    /** `noid.skillFolders`: the bot's own extra skill folders, as typed (`skill-folders.ts` checks them). */
    skillFolders?: string[];
    memoryInjection?: boolean;
    path: string;
};

function fileModel(header: Record<string, unknown>): AgentFile["model"] {
    try {
        return { selection: parseProfileModel(header) };
    } catch (error) {
        if (!(error instanceof HttpError)) {
            throw error;
        }

        return { error: error.message };
    }
}

export function agentFileModel(file: AgentFile): ProfileModel {
    if ("error" in file.model) {
        throw new HttpError(409, `${file.name}: ${file.model.error}`);
    }

    return file.model.selection;
}

/** A file's placement cannot change a bot's existing environment. */
export function checkAgentFileFolder(
    file: Pick<AgentFile, "folder" | "folderError">,
    kind: "host" | "computer",
    cwd: string,
): void {
    if (file.folderError !== undefined) {
        throw new HttpError(409, file.folderError);
    }

    if (
        (file.folder === undefined ? "computer" : "host") !== kind ||
        (file.folder !== undefined && file.folder !== cwd)
    ) {
        throw new HttpError(409, "The agent file's working folder doesn't match this bot's.");
    }
}

/** Where agent files are, in the order the first of a name wins. */
export function agentFolders(home: string, agentDir: string): string[] {
    return [
        join(home, ".agents", "agents"),
        join(agentDir, "agents"),
        join(home, ".claude", "agents"),
    ];
}

/** All discoverable Markdown paths, before name precedence or main reservations. */
export function agentFileInventory(folders: readonly string[]) {
    const unreadable = new Set<string>();
    const paths = [...new Set(folders.flatMap((folder) => markdownIn(folder, unreadable)))];

    return { paths, unreadable };
}

export function agentFileStatKey(stat: Stats): string {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** What changes on a file edit or replacement: path, identity, size, and times. */
export function agentFilesSignature(folders: readonly string[]): string {
    const { paths, unreadable } = agentFileInventory(folders);
    const entries = paths.map((path) => {
        try {
            return `${path}:${agentFileStatKey(statSync(path))}`;
        } catch {
            return path;
        }
    });

    return [...entries, ...unreadable].join("\n");
}

/** Live read-open stat fingerprint for one agent file without sweeping sibling files. */
export function readableAgentFileStatKey(path: string): string | undefined {
    try {
        return withAgentSource(path, (_, stat) => agentFileStatKey(stat));
    } catch {
        return undefined;
    }
}

/** Directory stat fingerprint for detecting file additions, removals, or renames. */
export function agentFoldersStatKey(folders: readonly string[]): string | undefined {
    const keys: string[] = [];

    for (const folder of folders) {
        try {
            keys.push(agentFileStatKey(statSync(folder)));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                return undefined;
            }

            keys.push("ENOENT");
        }
    }

    return JSON.stringify(keys);
}

/** Live read-open stat keys for every candidate, including files shadowed by name. */
export function readableAgentFileStats(
    folders: readonly string[],
): Map<string, string> | undefined {
    const { paths, unreadable } = agentFileInventory(folders);

    if (unreadable.size > 0) {
        return undefined;
    }

    try {
        return new Map(
            paths.map((path) => [path, withAgentSource(path, (_, stat) => agentFileStatKey(stat))]),
        );
    } catch {
        return undefined;
    }
}

function markdownIn(folder: string, unreadable: Set<string>): string[] {
    try {
        return readdirSync(folder, { withFileTypes: true })
            .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".md"))
            .map((entry) => join(folder, entry.name))
            .sort();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            unreadable.add(folder);
        }

        return [];
    }
}

export function agentFileFolder(
    frontmatter: Record<string, unknown>,
    platform: NodeJS.Platform = process.platform,
): Pick<AgentFile, "folder" | "computerFolder" | "folderError"> {
    const key = Object.hasOwn(frontmatter, "nadiFolder") ? "nadiFolder" : "noidFolder";

    if (!Object.hasOwn(frontmatter, key)) {
        return {};
    }

    const value = frontmatter[key];
    const given = typeof value === "string" ? value.trim() : "";
    const folder = given.startsWith("~/") ? join(homedir(), given.slice(2)) : given;

    const computerFolder = normalFolder(given);

    if (inRetiredComputerWorkspaces(given)) {
        return { folderError: retiredWorkspaceMessage(computerFolder) };
    }

    const withinWorkspaces = `${COMPUTER_WORKSPACES}/`;

    if (computerFolder.startsWith(withinWorkspaces) && given.startsWith("/")) {
        const pathKey = managedPathKey(computerFolder, platform);
        const sharedKey = managedPathKey(COMPUTER_SHARED, platform);
        const botsKey = managedPathKey(COMPUTER_WORKSPACES_BOTS, platform);

        if (
            pathKey === sharedKey ||
            pathKey.startsWith(`${sharedKey}/`) ||
            pathKey === botsKey ||
            computerFolder.includes("\0")
        ) {
            const forbidden = pathKey === botsKey ? COMPUTER_WORKSPACES_BOTS : COMPUTER_SHARED;

            return { folderError: `${key} must name a bot workspace, not ${forbidden}.` };
        }

        return { computerFolder };
    }

    if (computerFolder === COMPUTER_WORKSPACES || given.startsWith(withinWorkspaces)) {
        return { folderError: `${key} must name a folder under ${COMPUTER_WORKSPACES}.` };
    }

    if (isAbsolute(folder)) {
        return { folder: resolve(folder) };
    }

    const shown = inspect(value, { depth: 0, maxArrayLength: 4, maxStringLength: 120 }).slice(
        0,
        240,
    );

    return { folderError: `${key} must be an absolute path or start with ~/; got ${shown}.` };
}

// Read the raw YAML so a non-empty null header is not normalized to the same thing as no header.
export function agentFrontmatter(source: string): {
    hasHeader: boolean;
    frontmatter: Record<string, unknown>;
    body: string;
} {
    const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const opening = /^---[ \t]*(?:\n|$)/;

    if (!opening.test(normalized)) {
        return { hasHeader: false, frontmatter: {}, body: normalized };
    }

    const rest = normalized.replace(opening, "");
    const closing = /^---[ \t]*$/m.exec(rest);

    if (closing === null) {
        throw new Error("Unclosed frontmatter");
    }

    const header = rest.slice(0, closing.index);
    const value: unknown = header.trim() === "" ? {} : parse(header);

    if (
        value === null ||
        typeof value !== "object" ||
        Object.getPrototypeOf(value) !== Object.prototype
    ) {
        throw new Error("Frontmatter must be a map");
    }

    if (header.includes("*")) {
        rejectAliasedLinks(header, value as Record<string, unknown>);
    }

    return {
        hasHeader: true,
        frontmatter: value as Record<string, unknown>,
        body: rest.slice(closing.index + closing[0].length),
    };
}

/** A link is the quoted `"@X"` itself: an alias to one would read as linked but be overwritten by a Save. */
function rejectAliasedLinks(header: string, frontmatter: Record<string, unknown>) {
    const parsed = parseDocument(header);

    for (const ns of ["noid", "nadi"] as const) {
        const node = parsed.get(ns, true);
        const values = frontmatter[ns] as Record<string, unknown> | undefined;

        if (!isMap(node) || values === undefined) {
            continue;
        }

        for (const { key, value } of node.items) {
            const name = isScalar(key) ? String(key.value) : "";
            const resolved = values[name];

            // Template IDs are read leniently and never link to a top-level key.
            if (
                name !== TEMPLATE_LABEL &&
                isAlias(value) &&
                typeof resolved === "string" &&
                resolved.startsWith("@")
            ) {
                throw new HttpError(
                    400,
                    `${ns}.${name} must spell its link directly, not as an alias.`,
                );
            }
        }
    }
}

function readNamespaceMap(
    frontmatter: Record<string, unknown>,
    key: "nadi" | "noid",
): Record<string, unknown> {
    if (!Object.hasOwn(frontmatter, key)) {
        return {};
    }

    const namespace = frontmatter[key];

    if (
        namespace === null ||
        typeof namespace !== "object" ||
        Object.getPrototypeOf(namespace) !== Object.prototype
    ) {
        throw new HttpError(400, `${key} must be a YAML map.`);
    }

    return namespace as Record<string, unknown>;
}

/** Read the agent-file harness namespace: `nadi:` takes priority over `noid:` fallback. */
function nadiNamespace(frontmatter: Record<string, unknown>): Record<string, unknown> {
    const legacy = readNamespaceMap(frontmatter, "noid");
    const nadi = readNamespaceMap(frontmatter, "nadi");

    return { ...legacy, ...nadi };
}

/** Whether the namespaced setting links the shared key. Any other `@` marker makes the file invalid. */
export function isNadiLink(key: string, value: unknown): boolean {
    if (typeof value !== "string" || !value.startsWith("@")) {
        return false;
    }

    if (value !== nadiLink(key)) {
        throw new HttpError(
            400,
            `nadi.${key} can only link the shared key, as "${nadiLink(key)}".`,
        );
    }

    return true;
}

/**
 * The effective namespace value is final: null means none, `"@X"` links the top-level key,
 * and only a missing namespaced key falls back to the top-level key.
 */
function effectiveAgentFields(frontmatter: Record<string, unknown>) {
    const namespace = nadiNamespace(frontmatter);
    const fields = { ...frontmatter };
    const notices: string[] = [];
    const linkedKeys: string[] = [];

    for (const [key, value] of Object.entries(namespace)) {
        if (NAMESPACE_ONLY.has(key) || key === "nadiFolder" || key === "noidFolder") {
            continue; // Each has a dedicated namespace reader.
        }

        if (!isNadiAgentField(key)) {
            notices.push(`Ignoring unknown Nadi field ${JSON.stringify(key.slice(0, 48))}.`);
        } else if (isNadiLink(key, value)) {
            linkedKeys.push(key);

            if (!Object.hasOwn(frontmatter, key)) {
                notices.push(`nadi.${key} links the shared ${key}, which is missing.`);
            }
        } else if (value === null) {
            delete fields[key];
        } else {
            fields[key] = value;
        }
    }

    const folder = agentFolderOverride(frontmatter);

    if (folder !== undefined) {
        delete fields.nadiFolder;
        delete fields.noidFolder;

        if (isNadiLink(folder.key, folder.value)) {
            linkedKeys.push(folder.key);

            if (Object.hasOwn(frontmatter, folder.key)) {
                fields[folder.key] = frontmatter[folder.key];
            } else {
                notices.push(
                    `${folder.namespace}.${folder.key} links the shared ${folder.key}, which is missing.`,
                );
            }
        } else if (folder.value !== null) {
            fields[folder.key] = folder.value;
        }
    }

    return { fields, notices, linkedKeys };
}

/** A field alias denotes the same setting. An explicit link still refers to its exact shared key. */
export function agentFolderOverride(frontmatter: Record<string, unknown>) {
    for (const namespace of ["nadi", "noid"] as const) {
        const map = readNamespaceMap(frontmatter, namespace);

        for (const key of ["nadiFolder", "noidFolder"] as const) {
            if (Object.hasOwn(map, key)) {
                return { namespace, key, value: map[key] };
            }
        }
    }

    return undefined;
}

const TEMPLATE_LABEL = "template";
const SKILL_FOLDERS = "skillFolders";

/** Namespace-only keys: no top-level fallback, `@` link, or layout migration. */
const NAMESPACE_ONLY = new Set([
    TEMPLATE_LABEL,
    "templateMode",
    "templateOverrides",
    SKILL_FOLDERS,
    "memoryInjection",
]);

/** Read leniently: a hand typo is ignored with a notice and can never make the file unreadable. */
function templateLabel(namespace: Record<string, unknown>, notices: string[]) {
    if (namespace[TEMPLATE_LABEL] === undefined || namespace[TEMPLATE_LABEL] === null) {
        return undefined;
    }

    try {
        return groupId(namespace[TEMPLATE_LABEL]);
    } catch {
        notices.push("Ignoring the tool template: it must be a tool template ID.");

        return undefined;
    }
}

/** Legacy labels are compare-only; a malformed explicit follower is unresolved. */
export function agentTemplateBinding(
    frontmatter: Record<string, unknown>,
    notices: string[] = [],
): TemplateBinding & { invalidTemplateBinding?: true } {
    const ns = nadiNamespace(frontmatter);
    const template = templateLabel(ns, notices);
    const binding = { template, ...readTemplateMode(ns) };

    if (binding.invalidTemplateBinding) {
        notices.push("The tool template mode is invalid; inherited tools are unavailable.");

        return binding;
    }

    if (binding.templateMode !== "follow" || ns.templateOverrides == null) {
        return binding;
    }

    try {
        return { ...binding, templateOverrides: parseTemplateOverrides(ns.templateOverrides) };
    } catch {
        notices.push("The tool template overrides are invalid; inherited tools are unavailable.");

        return { ...binding, invalidTemplateBinding: true as const };
    }
}

/** Where Nadi reads each shared key, for the settings views. */
export function agentFileKeys(frontmatter: Record<string, unknown>): FileKeys {
    const namespace = nadiNamespace(frontmatter);
    const keys = {} as FileKeys;

    for (const key of SHARED_AGENT_FIELDS) {
        if (!Object.hasOwn(namespace, key)) {
            keys[key] = "shared";
        } else if (isNadiLink(key, namespace[key])) {
            keys[key] = "linked";
        } else {
            keys[key] = "nadi";
        }
    }

    return keys;
}

export function parseDelegates(value: unknown): "all" | string[] {
    if (value === "all") {
        return value;
    }

    if (
        !Array.isArray(value) ||
        !value.every(
            (name) => typeof name === "string" && name.trim() && name.length <= MAX_AGENT_NAME,
        )
    ) {
        throw new HttpError(400, "delegates must be all or a YAML list of bot names.");
    }

    return [...new Set(value.map((name: string) => name.trim().toLowerCase()))];
}

function fileTools(
    frontmatter: Record<string, unknown>,
    explicitDefaultTools = false,
): ToolSelection {
    const localInput = explicitDefaultTools ? { ...frontmatter, tools: null } : frontmatter;

    return {
        ...parseLocalTools(localInput),
        ...(Object.hasOwn(frontmatter, "delegates")
            ? { delegates: parseDelegates(frontmatter.delegates) }
            : {}),
        ...(Object.hasOwn(frontmatter, "codemodeTools")
            ? { codemodeTools: parseToolsField(frontmatter.codemodeTools, "codemodeTools") }
            : {}),
        ...(Object.hasOwn(frontmatter, "skills")
            ? { skills: parseSkillsField(frontmatter.skills) }
            : {}),
        ...(Object.hasOwn(frontmatter, "excludeSkills")
            ? { excludeSkills: parseSkillsField(frontmatter.excludeSkills, "excludeSkills") }
            : {}),
        ...(Object.hasOwn(frontmatter, "preloadSkills")
            ? { preloadSkills: parseSkillsField(frontmatter.preloadSkills, "preloadSkills") }
            : {}),
        ...(Object.hasOwn(frontmatter, "system")
            ? { system: parseSystemField(frontmatter.system) }
            : {}),
        ...(Object.hasOwn(frontmatter, "mcp") ? { mcp: parseMcpEntries(frontmatter.mcp) } : {}),
    };
}

/** Discovery and file editors use the same complete tool, skill, capability and delegation policy. */
export function agentFilePolicy(frontmatter: Record<string, unknown>) {
    const { fields, notices, linkedKeys } = effectiveAgentFields(frontmatter);
    const namespace = nadiNamespace(frontmatter);
    // `nadi.tools: null` masks shared `tools` when paired with `toolGroups` or an inherited `excludeTools`.
    // It selects 3a (default working tools except exclusions) only when `excludeTools` is explicitly set
    // alongside `tools: null` and no `toolGroups` is present.
    const explicitDefaultTools =
        !Object.hasOwn(fields, "toolGroups") &&
        (Object.hasOwn(namespace, "tools")
            ? namespace.tools === null &&
              Object.hasOwn(namespace, "excludeTools") &&
              namespace.excludeTools !== null &&
              !isNadiLink("excludeTools", namespace.excludeTools)
            : Object.hasOwn(frontmatter, "tools") && frontmatter.tools === null);

    const toolSelection = fileTools(fields, explicitDefaultTools);

    if (toolSelection.skills !== undefined && toolSelection.excludeSkills !== undefined) {
        notices.push("Both skill lists are set; Nadi uses skills minus excludeSkills.");
    }

    return {
        fields,
        notices,
        toolSelection,
        fileKeys: agentFileKeys(frontmatter),
        linkedKeys,
        ...agentTemplateBinding(frontmatter, notices),
        skillFolders: fileSkillFolders(frontmatter, notices),
        memoryInjection: agentFileMemoryInjection(frontmatter, notices),
    };
}

/** Validate an entire migration candidate without opening a bot or consulting a provider. */
export function agentMigrationSettings(frontmatter: Record<string, unknown>) {
    const { fields } = agentFilePolicy(frontmatter);

    if (agentFileFolder(fields).folderError !== undefined) {
        throw new Error("Invalid Nadi folder setting.");
    }

    parseProfileModel(fields);

    const { nadi: _nadi, noid: _namespace, noidFolder, ...effective } = fields;

    if (!Object.hasOwn(effective, "nadiFolder") && noidFolder !== undefined) {
        effective.nadiFolder = noidFolder;
    }

    return effective;
}

function withAgentSource<T>(path: string, use: (fd: number, stat: Stats) => T): T {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);

    try {
        const stat = fstatSync(fd);

        if (!stat.isFile() || stat.size > MAX_AGENT_FILE_BYTES) {
            throw new HttpError(
                413,
                "Agent files must be regular files of at most 32 KiB (UTF-8).",
            );
        }

        return use(fd, stat);
    } finally {
        closeSync(fd);
    }
}

export function readAgentSource(path: string): string {
    return withAgentSource(path, (fd) => {
        const buffer = Buffer.alloc(MAX_AGENT_FILE_BYTES + 1);
        const size = readSync(fd, buffer, 0, buffer.length, 0);

        if (size > MAX_AGENT_FILE_BYTES) {
            throw new HttpError(413, "Agent files are limited to 32 KiB (UTF-8).");
        }

        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            buffer.subarray(0, size),
        );
    });
}

export function agentFileName(path: string, frontmatter: Record<string, unknown>): string {
    const named = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";

    return (named || basename(path, ".md"))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_AGENT_NAME)
        .trim();
}

/** The first ordinary file of each name, main claims, and unreadable paths rather than removals. */
export function loadAgentFiles(
    folders: readonly string[],
    reserved?: string | readonly string[],
    proposedRenames?: ReadonlyMap<string, string>,
    candidate?: { path: string; source: string },
) {
    const reservedPaths = new Set(typeof reserved === "string" ? [reserved] : reserved);
    const found = new Map<string, AgentFile>();
    const mainFiles = new Map<
        string,
        { file?: AgentFile; main?: unknown; development?: unknown }
    >();
    const unreadablePaths = new Set<string>();
    const reasons = new Map<string, string>();

    // Maintenance previews final names with the same parser and ordering as ordinary discovery.
    const sources = new Map<string, string>();
    const paths = folders.flatMap((folder) => {
        const projected = markdownIn(folder, unreadablePaths).map((source) => {
            const path = proposedRenames?.get(source) ?? source;

            sources.set(path, source);

            return path;
        });

        return [...new Set(projected)].sort();
    });

    const sourceAt = (path: string) =>
        candidate?.path === path ? candidate.source : readAgentSource(sources.get(path)!);

    for (const path of paths) {
        let body: string;
        let policy: ReturnType<typeof agentFilePolicy>;

        try {
            let frontmatter: Record<string, unknown>;

            ({ frontmatter, body } = agentFrontmatter(sourceAt(path)));

            if (Object.hasOwn(frontmatter, "main")) {
                mainFiles.set(path, {
                    main: frontmatter.main,
                    development: frontmatter.hostDevelopment,
                });
            }

            policy = agentFilePolicy(frontmatter);
        } catch (error) {
            const reason =
                error instanceof HttpError
                    ? error.message
                    : "Cannot read the file or its YAML frontmatter.";

            if (candidate?.path === path) {
                throw new HttpError(400, reason);
            }

            unreadablePaths.add(path);
            reasons.set(path, reason);

            continue;
        }

        const name = agentFileName(path, policy.fields);
        const key = name.toLowerCase();

        const claimed = mainFiles.get(path);

        if (claimed !== undefined) {
            claimed.file = describeAgentFile(path, name, body, policy);
        } else if (!reservedPaths.has(path) && !found.has(key)) {
            found.set(key, describeAgentFile(path, name, body, policy));
        }
    }

    return { files: [...found.values()], mainFiles, unreadablePaths, reasons };
}

function describeAgentFile(
    path: string,
    name: string,
    body: string,
    {
        fields: frontmatter,
        toolSelection,
        notices: settingsNotices,
        fileKeys,
        template,
        templateMode,
        templateOverrides,
        invalidTemplateBinding,
        linkedKeys,
        skillFolders,
        memoryInjection,
    }: ReturnType<typeof agentFilePolicy>,
): AgentFile {
    return {
        name,
        description:
            typeof frontmatter.description === "string"
                ? frontmatter.description.replace(/\s+/g, " ").trim()
                : "",
        instructions: body.trim(),
        ...agentFileFolder(frontmatter),
        toolSelection,
        ...(toolSelection.mcp === undefined ? {} : { mcp: toolSelection.mcp }),
        model: fileModel(frontmatter),
        functionModels: parseFunctionModels(frontmatter, (notice) => settingsNotices.push(notice)),
        settingsNotices,
        fileKeys,
        template,
        templateMode,
        templateOverrides,
        invalidTemplateBinding,
        linkedKeys,
        ...(skillFolders === undefined ? {} : { skillFolders }),
        ...(memoryInjection === undefined ? {} : { memoryInjection }),
        path,
    };
}

/** This setting has no top-level, legacy namespace, or shared-link fallback. */
export function agentFileMemoryInjection(frontmatter: Record<string, unknown>, notices?: string[]) {
    const value = readNamespaceMap(frontmatter, "nadi").memoryInjection;

    if (value !== undefined && typeof value !== "boolean") {
        notices?.push("Automatic Samskara is off: nadi.memoryInjection must be true or false.");

        return false;
    }

    return value;
}

/** `noid.skillFolders` only, read leniently: a malformed list gives a notice and no folders, never an unreadable file. */
function fileSkillFolders(frontmatter: Record<string, unknown>, notices: string[]) {
    const value = nadiNamespace(frontmatter)[SKILL_FOLDERS];

    if (value === undefined || value === null) {
        return undefined;
    }

    if (!Array.isArray(value) || !value.every((each) => typeof each === "string")) {
        notices.push("Ignoring skill folders: expected a list of folder paths.");

        return undefined;
    }

    return value as string[];
}
