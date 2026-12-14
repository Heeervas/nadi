export type HistoryHarness =
    "hermes-sqlite" | "hermes-jsonl" | "pi-jsonl" | "claude-jsonl" | "gemini-jsonl" | "codex-jsonl";

export type HistorySource = {
    id: string;
    label?: string;
    harness: HistoryHarness;
    path: string;
    mode: "live" | "snapshot";
    snapshotDir?: string;
    /** Exact EH0 manifest label, defaulting to the standard Hermes discovery layout. */
    snapshotLabel?: string;
    enabled: boolean;
    revision: string;
    pathDigest: string;
};

export type HistoryGrant = Pick<HistorySource, "pathDigest"> & { sourceId: string };
export type HistorySettings = {
    sources: HistorySource[];
    grants: Record<string, HistoryGrant[]>;
};

export type SearchArgs = {
    harness?: "hermes" | "pi" | "claude" | "gemini" | "codex";
    query?: string;
    sources?: string[];
    project?: string;
    since?: string;
    limit?: number;
    includeSubagents?: boolean;
    includeToolOutput?: boolean;
    userTurnsOnly?: boolean;
    withinSessionId?: string;
    cursor?: string;
};

export type ReadArgs = {
    source: string;
    sessionId: string;
    mode?: "head_tail" | "around" | "range" | "match";
    aroundId?: string;
    matchId?: string;
    beforeChar?: number;
    fromChar?: number;
    window?: number;
    includeToolOutput?: boolean;
    offset?: number;
    maxBytes?: number;
};

export type SearchRequest = {
    query: string;
    project: string;
    since: number;
    limit: number;
    includeSubagents: boolean;
    includeToolOutput: boolean;
    userTurnsOnly?: boolean;
    session?: string;
};

export type ReadRequest = {
    session: string;
    mode: Exclude<NonNullable<ReadArgs["mode"]>, "match">;
    around?: string;
    window: number;
    offset: number;
    includeToolOutput: boolean;
};

export type Message = { anchor: string; role: string; text: string; at?: number; offset?: number };
export type Focus = { start: number; end: number; literal: boolean };
export type RecallTurn = {
    role: "user" | "assistant";
    parts: string[];
    at?: number;
    project?: string;
};
export type RecallPoint = {
    anchor: string;
    focus: Focus;
    digest: string;
    project?: string;
    file?: [number, number];
};
export type Match = Message & { session: string; point?: RecallPoint };
export type MatchRequest = {
    session: string;
    point: RecallPoint;
    includeSubagents: boolean;
    resolvedMode: Resolution["resolvedMode"];
    direction?: { before: number } | { from: number };
    limit: number;
};
export type MatchPage = {
    role: "user";
    at?: number;
    project?: string;
    focus: Focus;
    chunk: { text: string; start: number; end: number; length: number; breaks: number[] };
    previousChunkEnd?: number;
    nextChunkStart?: number;
    reply?: { text: string; at?: number; clipped: boolean; breaks: number[] };
    replyStatus?: "found" | "none" | "unverified";
};
export type Resolution = { resolvedMode: "live" | "snapshot"; snapshotAgeSeconds?: number };
export type SearchPage = {
    matches: Match[];
    next?: string;
    truncated: boolean;
    enumerationLimited?: boolean;
    omitted?: boolean;
    bytesRead?: number;
};
export type ReadPage = { messages: Message[]; truncated: boolean; nextOffset?: number };
