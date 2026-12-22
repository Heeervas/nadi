/**
 * When the agent-file look (every 10 seconds) runs `ToolPolicies.syncTemplates`: only after something that pass reads
 * changed, and within a minute in any case. What a bot may do is still checked live at each use, not here.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { NadiApp } from "../../app.ts";
import { perfStats } from "../../runtime/timing.ts";
import { BotPoliciesDoc, McpCatalogDoc, McpServersDoc } from "../../storage/docs.ts";
import { agentFilesSignature, agentFileStatKey } from "../agent-files/agent-files.ts";
import { LEGACY_TEMPLATES_FILE, TEMPLATES_FILE } from "./tool-templates.ts";

/** Under a minute even when the look that asks comes late. */
const SWEEP_MS = 50_000;

/** What a pass reads from storage. */
const STORED = new Set<string>(
    [BotPoliciesDoc, McpServersDoc, McpCatalogDoc].map((doc) => doc.definition.kind),
);

/** The agent files and the models as they are now: a look has nothing to do while both stay the same. */
export function agentInputs(app: NadiApp): string {
    const available = app.models
        .getAvailableSnapshot()
        .map(({ provider, id }) => [
            provider,
            id,
            app.providers.needsSignIn(provider) !== undefined,
        ]);

    return `${agentFilesSignature(app.bots.agentFolders())}\n${JSON.stringify(available)}`;
}

export class TemplateSync {
    readonly #app: NadiApp;
    /** The last pass that finished, by what it read. */
    #last: { signature: string; at: number } | undefined;
    #observed: NadiApp["harness"] | undefined;
    /** Goes up with each commit to a document in `STORED`. */
    #revision = 0;

    constructor(app: NadiApp) {
        this.#app = app;
    }

    async run(inputs: string, force: boolean): Promise<void> {
        this.#observe();
        const signature = this.#signature(inputs);
        const at = Date.now();
        const last = this.#last;

        if (
            !force &&
            signature !== null &&
            last?.signature === signature &&
            at - last.at < SWEEP_MS
        ) {
            return perfStats.record("templates.skipped");
        }

        await perfStats.time("templates.ran", () => this.#app.toolPolicies.syncTemplates());
        this.#last = signature === null ? undefined : { signature, at };
    }

    #signature(inputs: string): string | null {
        const app = this.#app;
        const templates: (string | undefined)[] = [];

        for (const file of [TEMPLATES_FILE, LEGACY_TEMPLATES_FILE]) {
            try {
                const stat = lstatSync(join(app.home, file), { throwIfNoEntry: false });

                templates.push(stat && agentFileStatKey(stat));
            } catch {
                // Inaccessible template path: force a sync so readTemplates() handles it uniformly.
                return null;
            }
        }

        // Each bot with the file it is bound to, and the chats that follow one.
        const chats = Object.entries(app.sessionCatalogue()).flatMap(([id, meta]) =>
            meta.bot || meta.profileSession || meta.forkedFrom?.ownerBot
                ? [[id, meta.cwd, meta.bot]]
                : [],
        );

        return JSON.stringify([
            inputs,
            templates,
            chats,
            app.registeredTools().map(({ extension, tool }) => [extension.name, tool.name]),
            app.config.toolGroups,
            app.loader.toolGroups(),
            this.#revision,
        ]);
    }

    #observe(): void {
        const { harness } = this.#app;

        if (harness === this.#observed) {
            return;
        }

        harness.observeCommits({
            advance: ({ changes }) => {
                if (changes.some((ch) => ch.type === "document" && STORED.has(ch.record.kind))) {
                    this.#revision++;
                }
            },
            end: () => (this.#observed = undefined),
        });
        this.#observed = harness;
        this.#revision++;
    }
}
