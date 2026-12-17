// Agent Teams' browser module: how calls of its team tool show, in a line in transcripts and peek tiles, and in
// the summary of a group of calls. It only describes; it adds no routes.
export const nadiApi = 1;

const LABELS = {
    start: "start worker",
    send: "message worker",
    ask: "ask worker",
    reply: "reply to worker",
    list: "list workers",
    status: "check worker",
    stop: "stop worker",
    read: "read worker",
    accept: "accept worktree",
};

const SUMMARIES = {
    start: { verb: "started", noun: "worker" },
    send: { verb: "messaged", noun: "worker", by: "to" },
    ask: { verb: "asked", noun: "worker", by: "to" },
    reply: { verb: "replied to", noun: "worker", by: "to" },
    list: { verb: "listed workers" },
    status: { verb: "checked", noun: "worker", by: "to" },
    stop: { verb: "stopped", noun: "worker", by: "to" },
    read: { verb: "read", noun: "worker", by: "to" },
    accept: { verb: "accepted worktree", noun: "worker", by: "to" },
};

const text = (value) => (typeof value === "string" ? value.trim() : "");

function subjectOf(args) {
    const target = text(args.name) || text(args.to) || text(args.title);
    const body = text(args.message) || text(args.question) || text(args.answer);

    return [target, body].filter((part) => part !== "").join(" · ");
}

export default function setup(nadi) {
    nadi.toolCall({
        tool: "team",
        icon: "fork",
        label: (args) => LABELS[args.action] ?? "team",
        subject: subjectOf,
        summary: (args) => SUMMARIES[args.action] ?? { verb: "checked workers" },
    });
}
