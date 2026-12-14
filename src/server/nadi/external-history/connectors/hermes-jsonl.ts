import { directoryEntries, EntryWalk, jsonlCandidate, safeKey } from "../jsonl/jsonl-files.ts";
import {
    parseRecord,
    recallTurn,
    textOf,
    textParts,
    transcriptMessage,
    type JsonlConnector,
    type SearchDecoder,
} from "../jsonl/jsonl-reader.ts";
import type { SearchRequest } from "../types.ts";

const MESSAGE_TEXT = new Set(["text", "input_text", "output_text"]);

type HermesRecord = {
    role?: unknown;
    content?: unknown;
    timestamp?: unknown;
    cwd?: unknown;
    source?: unknown;
    platform?: unknown;
    parent_session_id?: unknown;
    subagent?: unknown;
    is_subagent?: unknown;
};

function hermesFile(key: string) {
    const parts = key.split("/");

    return parts.length === 1 && safeKey(key, parts) && key.endsWith(".jsonl") ? key : undefined;
}

async function* hermesFiles(root: string) {
    for await (const item of directoryEntries(root)) {
        yield item.isFile() ? hermesFile(item.name) : undefined;
    }
}

function isSubagentMeta(record: HermesRecord) {
    return (
        record.subagent === true ||
        record.is_subagent === true ||
        record.source === "subagent" ||
        record.platform === "subagent" ||
        (typeof record.parent_session_id === "string" && record.parent_session_id.trim() !== "")
    );
}

function hermesMessage(record: HermesRecord | undefined, includeToolOutput: boolean) {
    if (!record || typeof record.role !== "string") {
        return undefined;
    }

    if (record.role === "user" || record.role === "assistant") {
        return transcriptMessage(
            record.role,
            textOf(record.content, MESSAGE_TEXT),
            record.timestamp,
        );
    }

    if (includeToolOutput && record.role === "tool") {
        return transcriptMessage(
            "toolResult",
            textOf(record.content, MESSAGE_TEXT),
            record.timestamp,
        );
    }

    return undefined;
}

function hermesRecall(record: HermesRecord | undefined, cwd?: string) {
    if (!record) {
        return "unreadable" as const;
    }

    if (
        record.role === "session_meta" ||
        record.role === "tool" ||
        record.role === "system" ||
        record.role === "developer"
    ) {
        return undefined;
    }

    if (typeof record.role !== "string") {
        return "unreadable" as const;
    }

    return recallTurn(
        record.role,
        textParts(record.content, MESSAGE_TEXT),
        record.timestamp,
        cwd ?? record.cwd,
    );
}

function hermesSearchDecoder(args: SearchRequest): SearchDecoder {
    let cwd: string | undefined;

    return ({ text }) => {
        const record = parseRecord<HermesRecord>(text);

        if (!record) {
            return args.userTurnsOnly ? "unreadable" : undefined;
        }

        if (record.role === "session_meta") {
            if (!args.includeSubagents && isSubagentMeta(record)) {
                return null;
            }

            if (typeof record.cwd === "string") {
                cwd = record.cwd;
            }

            return undefined;
        }

        if (cwd === undefined && typeof record.cwd === "string") {
            cwd = record.cwd;
        }

        if (args.project && !cwd?.toLowerCase().includes(args.project)) {
            return undefined;
        }

        return args.userTurnsOnly
            ? hermesRecall(record, cwd)
            : hermesMessage(record, args.includeToolOutput);
    };
}

export const hermesJsonl: JsonlConnector = {
    fileKey: hermesFile,
    walk: (root) =>
        new EntryWalk(hermesFiles(root), (key, since) => jsonlCandidate(root, key, since)),
    message: (line, includeToolOutput) =>
        hermesMessage(parseRecord<HermesRecord>(line), includeToolOutput),
    recall: (line) => hermesRecall(parseRecord<HermesRecord>(line)),
    searchDecoder: hermesSearchDecoder,
};
