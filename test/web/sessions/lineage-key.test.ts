import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: browser module without types.
import * as lineageKey from "../../../web/sessions/list/lineage-key.js";

const { groupLineageSignature, hasGroupLineageNodes, hasLineageInput, sessionLineageSignature } =
    lineageKey;
const baseSessions = () => [
    { id: 1, title: "Root", busy: false, waiting: false, failed: false, archived: false },
    { id: 2, title: "Worker", busy: false, linkedFrom: { id: 1, role: "builder" } },
    { id: 3, title: "Fork", busy: false, forkedFrom: { id: 2 } },
    { id: 99, title: "Unrelated chat", busy: false, waiting: false, failed: false },
];

test("unrelated session mutations keep 1:1 lineage signature identical (0 refetches)", () => {
    const sessions = baseSessions();
    const sig = (list: unknown[]) =>
        sessionLineageSignature({ conversationId: 1, sessions: list, open: false });
    const mutated = [
        ...sessions.slice(0, 3),
        {
            id: 99,
            title: "Streaming",
            busy: true,
            waiting: true,
            failed: true,
            subagents: { working: 2 },
        },
        { id: 100, title: "New unrelated", busy: true },
    ];

    assert.equal(sig(mutated), sig(sessions));
});

test("same-count family changes update 1:1 signature and subagent chats track parent family", () => {
    const sig = (sessions: unknown[], extra: Record<string, unknown> = {}) =>
        sessionLineageSignature({ conversationId: 1, sessions, open: false, ...extra });
    const base = baseSessions();
    const baseline = sig(base);
    const changes: Array<[number, Record<string, unknown>]> = [
        [2, { busy: true }],
        [2, { waiting: true }],
        [2, { failed: true }],
        [2, { title: "Renamed" }],
        [2, { archived: true }],
        [3, { subagents: { working: 1, total: 1 } }],
        [3, { background: 1 }],
        [2, { linkedFrom: undefined }],
    ];

    for (const [id, patch] of changes) {
        assert.notEqual(sig(base.map((s) => (s.id === id ? { ...s, ...patch } : s))), baseline);
    }

    const sub = (list: unknown[]) =>
        sig(list, { conversationId: 500, here: true, view: { parent: { id: 1 } } });

    assert.notEqual(sub(base.map((s) => (s.id === 2 ? { ...s, busy: true } : s))), sub(base));
});

test("groupLineageSignature ignores unrelated chats/groups and tracks own family and tasks", () => {
    const sessions = [
        { id: 10, title: "Room A", groupRoom: { groupId: "g-a", botId: "b1" }, busy: false },
        { id: 11, title: "Child A", delegatedFrom: { id: 10 }, busy: false },
        { id: 20, title: "Room B", groupRoom: { groupId: "g-b", botId: "b2" }, busy: false },
        { id: 99, title: "Other 1:1", busy: false },
    ];
    const group = { id: "g-a", tasks: [{ id: "t1", target: 11, state: "Running" }], live: [] };
    const gsig = (g: unknown, s: unknown[]) =>
        groupLineageSignature({ group: g, sessions: s, open: false });
    const before = gsig(group, sessions);
    const patch = (ids: number[]) =>
        sessions.map((s) => (ids.includes(s.id) ? { ...s, busy: true } : s));

    assert.equal(gsig(group, patch([20, 99])), before);
    assert.notEqual(gsig(group, patch([11])), before);
    assert.notEqual(
        gsig({ ...group, tasks: [{ id: "t1", target: 11, state: "Returned" }] }, sessions),
        before,
    );
});

test("hasLineageInput and hasGroupLineageNodes short-circuit empty trees", () => {
    const empty = { currentId: 1, root: { id: 1, children: [] } };
    const withChild = { currentId: 1, root: { id: 1, children: [{}] } };

    assert.equal(hasLineageInput(empty, 1, [], []), false);
    assert.equal(hasLineageInput(withChild, 1, [], []), true);
    assert.equal(hasLineageInput(empty, 1, [{ conversationId: 9 }], []), true);
    assert.equal(hasGroupLineageNodes(empty), false);
    assert.equal(hasGroupLineageNodes(withChild), true);
});
