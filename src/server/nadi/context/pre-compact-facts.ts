import { basename } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { AuthorsDoc } from "../../storage/docs.ts";
import { hasIndependentBotProvenance, ownerOf } from "../bots/owner.ts";
import { visibleText } from "./chat-search.ts";
import * as memory from "./samskara-context.ts";
import { ownerSearchSamskara } from "./samskara-tools.ts";

// Only original or owner-started profile chats, not even private forks or delegations.
function directChat(app: NadiApp, id: ConversationId) {
    const meta = app.sessionMeta(id);
    const owner = ownerOf(app);

    return (
        owner &&
        !owner.sessions &&
        meta &&
        !meta.routineRun &&
        (!meta.createdBy || meta.createdBy === owner.id) &&
        hasIndependentBotProvenance(meta) &&
        app.bots.ownerForkSource(app.sessionCatalogue(), id) &&
        app.rootOf(id) === id &&
        !app.hasConversationEnv(id) &&
        app.isOwnerPrivateSession(owner, id)
    );
}

export function factProfile(app: NadiApp, id: ConversationId) {
    try {
        if (
            app.loader.enabled("nadi-samskara.ts") &&
            directChat(app, id) &&
            memory.samskaraInjectionAllowed(app, id)
        ) {
            const file = app.bots.boundAgentFile(app.bots.of(id)!);
            const slug = file && memory.normalizeSamskaraProfileSlug(basename(file.path));

            return slug?.endsWith(".md") ? undefined : slug;
        }
    } catch {
        app.log("Skipped pre-compaction facts: unavailable profile.");
    }
}

const separator = /[^\p{L}\p{N}]+/gu;
const normalized = (s: string) => s.normalize("NFKC").toLowerCase().replace(separator, " ").trim();

const NOISE =
    /[<>|`?]|[.!]\s|\b(today|tomorrow|currently|just now|this time|tests? passed|in progress|hoy|mañana|ahora|esta vez|en curso|password|secret|token|contraseña|api key)\b/i;

// The model selects; only complete sentences in the owner's own entries can be saved.
function contains(entry: EntryRecord | undefined, rule: string) {
    const text = entry?.kind === "pi.user" && visibleText(entry)?.text;
    // Scheduled sends can carry owner attribution; exclude tagged and fenced messages.
    const sentences = text && !/^\[|</.test(text) && text.trim().split(/\n+|(?<=[.!?])\s+/);

    return sentences && sentences.includes(rule) && !NOISE.test(rule);
}

export async function flushFacts(
    app: NadiApp,
    id: ConversationId,
    profile: string,
    entries: readonly EntryRecord[],
    summary: string,
) {
    const owner = ownerOf(app)!;
    const authors = await app.harness.snapshot(AuthorsDoc, id, BACKGROUND_CONTEXT);
    const rules = new Map<string, string>();

    for (const match of summary.matchAll(/^Durable #(\d+): (.{12,80})$/gm)) {
        const rule = match[2]!;
        const identity = normalized(rule);
        const own = authors?.entries[match[1]!] === owner.id;
        const entry = entries.find((e) => String(e.id) === match[1] && e.conversationId === id);

        if (own && identity && !rules.has(identity) && contains(entry, rule)) {
            rules.set(identity, rule);
        }
    }

    if (!rules.size || factProfile(app, id) !== profile) {
        return;
    }

    const home = memory.ownerSamskaraEnv(app);
    const { results } = await ownerSearchSamskara(home, { scope: "profile", profile, limit: 50 });

    (results as { rule: string }[]).forEach(({ rule }) => rules.delete(normalized(rule)));

    const target = { ...home, botId: profile, placement: "host", cwd: app.home } as const;
    const env = memory.buildSamskaraChildEnv(target);
    const scope = ["--scope", "profile", "--profile", profile, "--author", profile];
    const tags = ["--kind", "fact", "--source", "auto-compaction", "--create-profile"];

    for (const rule of [...rules.values()].slice(0, 3)) {
        if (factProfile(app, id) !== profile) {
            return;
        }

        const args = ["add", ...scope, ...tags, `--rule=${rule}`, "--json"];
        const result = await memory.runSamskaraCli(args, env, app.home);

        if (!result.ok) {
            return app.log(`Skipped pre-compaction facts: ${result.reason}.`);
        }
    }
}
