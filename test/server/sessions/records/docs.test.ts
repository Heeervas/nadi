// Pocket's documents keep a short stored history: a cold read must not replay every change ever made.
import { type App, cleanUp, context, openApp, root, scriptedModel } from "../../../helpers.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FolderFavoritesDoc } from "../../../../src/server/storage/docs.ts";

let app: App;

before(async () => {
    app = await openApp(scriptedModel());
});

after(async () => {
    await app.close();
    cleanUp();
});

test("a document changed many times is stored as a recent base and a few deltas", async () => {
    for (let index = 0; index < 150; index++) {
        await app.harness.commit(async (tx) => {
            (await tx.doc(FolderFavoritesDoc)).users.someone = [`/folder/${index}`];
        }, context);
    }

    const db = new DatabaseSync(join(root, "data", "pocket.sqlite"), { readOnly: true });
    const { revisions } = db
        .prepare(
            `SELECT count(*) AS revisions FROM document_revisions WHERE document_id =
                (SELECT id FROM documents WHERE kind = ? AND retired_at IS NULL)`,
        )
        .get(FolderFavoritesDoc.definition.kind) as { revisions: number };

    db.close();
    assert.ok(revisions > 0 && revisions <= 65, `${revisions} revisions`);
    assert.deepEqual((await app.harness.snapshot(FolderFavoritesDoc, context))?.users.someone, [
        "/folder/149",
    ]);
});

// Stored data: Pi Durable checks these against what is on disk. Change a line only with a migration.
const STORED = `
nadi.bot-workspace conversation history=latest fork=initial
nadi.cap-temp-counts session
nadi.intercom session
nadi.latest-image conversation history=rewindable fork=asOf
nadi.program-effect conversation family history=latest fork=initial
nadi.program-grant conversation family history=latest fork=initial
nadi.request-speed conversation history=rewindable fork=asOf
nadi.sidebar-layout session
nadi.team-work conversation history=latest fork=initial
nadi.tool-output conversation family history=latest fork=initial
nadi.turn-grants conversation history=latest fork=initial
nadi.user-attention session
nadi.user-ui-state session
nadi.work-grants conversation history=latest fork=initial
pocket.artifact-body conversation family history=latest fork=current
pocket.artifacts conversation history=latest fork=current
pocket.authors conversation history=latest fork=current
pocket.background conversation history=latest fork=initial
pocket.background-call conversation family history=latest fork=initial
pocket.browser conversation history=latest fork=current
pocket.chat conversation history=latest fork=current
pocket.codemode-store conversation history=latest fork=current
pocket.decisions conversation history=latest fork=current
pocket.deleted session
pocket.extension-command-request conversation family history=latest fork=initial
pocket.folder-favorites session
pocket.gate-notices conversation history=latest fork=initial
pocket.goal conversation history=latest fork=initial
pocket.held conversation history=latest fork=initial
pocket.hooks session
pocket.linked-session-calls conversation history=latest fork=initial
pocket.linked-session-peers conversation history=latest fork=initial
pocket.linked-session-relay conversation history=latest fork=initial
pocket.memory session
pocket.noid-compaction conversation history=latest fork=initial
pocket.notes conversation history=latest fork=current
pocket.pins conversation history=latest fork=current
pocket.pr-watch conversation history=latest fork=initial
pocket.provider-asked conversation history=latest fork=initial
pocket.reactions conversation history=latest fork=current
pocket.repo-watches session
pocket.schedules conversation history=latest fork=initial
pocket.session-follows conversation history=latest fork=initial
pocket.sessions session
pocket.shell-requests conversation history=latest fork=initial
pocket.spend session
pocket.subagents conversation history=latest fork=initial
pocket.turns conversation history=latest fork=initial
x.nadi-apps.settings session
x.nadi-radar.state session
x.nadi-radar.widget-state session
x.nadi.attention session
x.nadi.pulse-log session
x.nadi.samskara-snapshot conversation history=latest fork=initial
x.noid-evals.runs session
x.noid-evals.settings session
x.noid-evals.templates session
x.noid.approval-rules session
x.noid.auto-review session
x.noid.bot-changes conversation history=latest fork=initial
x.noid.bot-mail-relay session
x.noid.bot-policies session
x.noid.codemode-budget task
x.noid.delegations session
x.noid.groups session
x.noid.lesson session
x.noid.mcp-catalog session
x.noid.mcp-servers session
x.noid.run-failure conversation history=latest fork=initial
`;

test("stored documents keep their kind, scope, history and fork settings", async () => {
    const src = fileURLToPath(new URL("../../../../src/", import.meta.url));
    const found: string[] = [];
    let calls = 0;

    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
        // The compatibility shim wraps defineDoc for drop-ins; it defines no document itself.
        if (!file.endsWith(".ts") || file.endsWith("extension-document-compat.ts")) {
            continue;
        }

        const count = readFileSync(join(src, file), "utf8").match(/\bdefineDoc(Family)?[<(]/g);

        if (!count) {
            continue;
        }

        calls += count.length;

        for (const value of Object.values(await import(pathToFileURL(join(src, file)).href))) {
            const doc = (value as { definition?: Record<string, unknown> } | null)?.definition;

            if (doc?.kind) {
                const parts = [doc.kind, doc.scope, doc.family ? "family" : undefined];

                if (doc.history) {
                    parts.push(`history=${doc.history}`, `fork=${doc.fork}`);
                }

                found.push(parts.filter(Boolean).join(" "));
            }
        }
    }

    assert.equal(found.length, calls, "export every document definition so it is checked here");
    assert.deepEqual(found.sort(), STORED.trim().split("\n").sort());
});
