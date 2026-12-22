// Architectural regression guard: keep server value-import SCCs small and leaf doc descriptors identity-preserving.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { DelegationsDoc as LeafDelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegation-provenance.ts";
import { DelegationsDoc as CompatDelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import { GroupsDoc as LeafGroupsDoc } from "../../../src/server/nadi/bots/coordination/group-docs.ts";
import { GroupsDoc as CompatGroupsDoc } from "../../../src/server/nadi/bots/coordination/groups.ts";
import {
    BotMailRelayDoc as LeafBotMailRelayDoc,
    RELAY_CAP as LeafRelayCap,
} from "../../../src/server/nadi/bots/coordination/intercom-docs.ts";
import {
    BotMailRelayDoc as CompatBotMailRelayDoc,
    RELAY_CAP as CompatRelayCap,
} from "../../../src/server/nadi/bots/coordination/intercom.ts";
import { DESKTOP_EXTENSION as CompatDesktopExtension } from "../../../src/server/nadi/computer/access/desktop.ts";
import { SAMSKARA_TOOL_NAMES as CompatSamskaraTools } from "../../../src/server/nadi/context/samskara-tools.ts";
import { CAPABILITY_REQUEST_TOOL as CompatCapabilityTool } from "../../../src/server/nadi/tools/capability-request.ts";
import {
    CAPABILITY_REQUEST_TOOL as LeafCapabilityTool,
    DESKTOP_EXTENSION as LeafDesktopExtension,
    SAMSKARA_TOOL_NAMES as LeafSamskaraTools,
    TOOL_POLICY_GUARD as LeafToolPolicyGuard,
} from "../../../src/server/nadi/tools/policy-types.ts";
import { TOOL_POLICY_GUARD as CompatToolPolicyGuard } from "../../../src/server/nadi/tools/tool-policy.ts";

const SERVER_ROOT = fileURLToPath(new URL("../../../src/server/", import.meta.url));

function listServerFiles(root: string): string[] {
    return readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts"))
        .map((file) => resolve(root, file))
        .sort();
}

function resolveRelative(
    from: string,
    specifier: string,
    files: ReadonlySet<string>,
): string | null {
    if (!specifier.startsWith(".")) {
        return null;
    }

    const base = resolve(dirname(from), specifier);

    for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
        if (files.has(candidate)) {
            return candidate;
        }
    }

    return null;
}

function importValueSpecifier(statement: ts.ImportDeclaration): string | null {
    if (!ts.isStringLiteral(statement.moduleSpecifier)) {
        return null;
    }

    const clause = statement.importClause;

    if (!clause) {
        return statement.moduleSpecifier.text;
    }

    if (clause.isTypeOnly) {
        return null;
    }

    const hasValueBinding =
        clause.namedBindings !== undefined &&
        (ts.isNamespaceImport(clause.namedBindings) ||
            clause.namedBindings.elements.some((el) => !el.isTypeOnly));

    return clause.name || hasValueBinding ? statement.moduleSpecifier.text : null;
}

function exportValueSpecifier(statement: ts.ExportDeclaration): string | null {
    if (
        statement.isTypeOnly ||
        !statement.moduleSpecifier ||
        !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
        return null;
    }

    const hasOnlyTypeExports =
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause) &&
        !statement.exportClause.elements.some((el) => !el.isTypeOnly);

    return hasOnlyTypeExports ? null : statement.moduleSpecifier.text;
}

function valueImportSpecifier(statement: ts.Statement): string | null {
    if (ts.isImportDeclaration(statement)) {
        return importValueSpecifier(statement);
    }

    if (ts.isExportDeclaration(statement)) {
        return exportValueSpecifier(statement);
    }

    return null;
}

function valueImportGraph(root: string): Map<string, string[]> {
    const files = listServerFiles(root);
    const fileSet = new Set(files);
    const graph = new Map<string, string[]>();

    for (const file of files) {
        const source = ts.createSourceFile(
            file,
            readFileSync(file, "utf8"),
            ts.ScriptTarget.Latest,
            true,
        );
        const deps = new Set<string>();

        for (const statement of source.statements) {
            const specifier = valueImportSpecifier(statement);
            const target = specifier === null ? null : resolveRelative(file, specifier, fileSet);

            if (target !== null) {
                deps.add(target);
            }
        }

        graph.set(
            relative(root, file).replaceAll("\\", "/"),
            [...deps].map((dep) => relative(root, dep).replaceAll("\\", "/")).sort(),
        );
    }

    return graph;
}

function tarjanSccs(graph: ReadonlyMap<string, readonly string[]>): string[][] {
    let nextIndex = 0;
    const index = new Map<string, number>();
    const low = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const sccs: string[][] = [];

    const visit = (node: string) => {
        index.set(node, nextIndex);
        low.set(node, nextIndex);
        nextIndex++;
        stack.push(node);
        onStack.add(node);

        for (const dep of graph.get(node) ?? []) {
            if (!index.has(dep)) {
                visit(dep);
                low.set(node, Math.min(low.get(node)!, low.get(dep)!));
            } else if (onStack.has(dep)) {
                low.set(node, Math.min(low.get(node)!, index.get(dep)!));
            }
        }

        if (low.get(node) === index.get(node)) {
            const component: string[] = [];

            for (;;) {
                const member = stack.pop()!;

                onStack.delete(member);
                component.push(member);

                if (member === node) {
                    break;
                }
            }

            if (component.length > 1) {
                sccs.push(component.sort());
            }
        }
    };

    for (const node of graph.keys()) {
        if (!index.has(node)) {
            visit(node);
        }
    }

    return sccs.sort((a, b) => b.length - a.length);
}

test("server value-import graph keeps largest SCC <= 12 and isolates cleanup/commands from coordination engines", () => {
    const graph = valueImportGraph(SERVER_ROOT);
    const sccs = tarjanSccs(graph);
    const largest = sccs[0] ?? [];

    assert.ok(
        largest.length <= 12,
        `expected largest server SCC <= 12, got ${largest.length}: ${largest.join(", ")}`,
    );

    const sccOf = new Map<string, string[]>();

    for (const component of sccs) {
        for (const member of component) {
            sccOf.set(member, component);
        }
    }

    const engines = [
        "nadi/bots/coordination/groups.ts",
        "nadi/bots/coordination/intercom.ts",
        "nadi/bots/coordination/delegations.ts",
    ];

    for (const caller of [
        "sessions/lifecycle/session-cleanup.ts",
        "sessions/submissions/commands.ts",
    ]) {
        const component = sccOf.get(caller) ?? [];

        for (const engine of engines) {
            assert.ok(
                !component.includes(engine),
                `${caller} must not share an SCC with ${engine} (SCC: ${component.join(", ")})`,
            );
        }
    }

    const forbiddenTargets = new Set([
        ...engines,
        "app.ts",
        "sessions/lifecycle/session-cleanup.ts",
        "sessions/submissions/commands.ts",
    ]);

    for (const leaf of [
        "nadi/bots/coordination/group-docs.ts",
        "nadi/bots/coordination/intercom-docs.ts",
        "nadi/bots/coordination/delegation-provenance.ts",
        "nadi/tools/policy-types.ts",
    ]) {
        const badDeps = (graph.get(leaf) ?? []).filter((dep) => forbiddenTargets.has(dep));

        assert.deepEqual(badDeps, [], `${leaf} must stay a leaf without back-dependencies`);
    }
});

test("coordination doc descriptors and constant re-exports preserve exact identity and stored schema", () => {
    assert.strictEqual(CompatGroupsDoc, LeafGroupsDoc);
    assert.strictEqual(CompatBotMailRelayDoc, LeafBotMailRelayDoc);
    assert.strictEqual(CompatDelegationsDoc, LeafDelegationsDoc);

    const assertSessionDoc = (
        def: { kind: string; version: number; scope: string; initial: () => unknown },
        kind: string,
        initial: unknown,
    ) => {
        const raw = def as Record<string, unknown>;

        assert.equal(def.kind, kind);
        assert.equal(def.version, 1);
        assert.equal(def.scope, "session");
        assert.equal(raw.history, undefined);
        assert.equal(raw.fork, undefined);
        assert.deepEqual(def.initial(), initial);
    };

    assertSessionDoc(LeafGroupsDoc.definition, "x.noid.groups", { groups: {} });
    assertSessionDoc(LeafBotMailRelayDoc.definition, "x.noid.bot-mail-relay", { pairs: {} });
    assertSessionDoc(LeafDelegationsDoc.definition, "x.noid.delegations", { items: {} });

    assert.strictEqual(CompatRelayCap, LeafRelayCap);
    assert.strictEqual(CompatToolPolicyGuard, LeafToolPolicyGuard);
    assert.strictEqual(CompatDesktopExtension, LeafDesktopExtension);
    assert.strictEqual(CompatCapabilityTool, LeafCapabilityTool);
    assert.strictEqual(CompatSamskaraTools, LeafSamskaraTools);
});
