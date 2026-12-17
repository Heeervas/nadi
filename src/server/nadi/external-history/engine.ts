import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { cutWhole } from "../../sessions/records/cut.ts";
import { HttpError } from "../../runtime/errors.ts";
import { defang } from "../../sessions/runs/fence.ts";
import type { NadiHost } from "../../extension-runtime/host.ts";
import {
    authorize,
    type HistoryTurnAccess,
    recheck,
    seal,
    sessionScope,
    sourcesFor,
    unseal,
} from "./auth.ts";
import {
    bounded,
    changedResolution,
    DEADLINE_MS,
    deadlineError,
    HistoryBudget,
    invalidHandle,
    MAX_BYTES,
    MAX_ENTRIES,
    MAX_OUTPUT,
    PROBE_DEADLINE_MS,
    sinceTime,
    unavailable,
    unsupported,
} from "./bounds.ts";
import { claude } from "./connectors/claude.ts";
import { codex } from "./connectors/codex.ts";
import { gemini } from "./connectors/gemini.ts";
import { queryHermes } from "./connectors/hermes-sqlite.ts";
import { jsonlRoot, openJsonlDir } from "./jsonl/jsonl-files.ts";
import { readJsonl, readJsonlMatch } from "./jsonl/jsonl-reader.ts";
import { searchJsonl } from "./jsonl/jsonl-search.ts";
import { fencedRecall, matchMetadata, matchPageBudget, recallBytes, words } from "./recall.ts";
import { pi } from "./connectors/pi.ts";
import type {
    HistoryHarness,
    HistorySource,
    Match,
    MatchRequest,
    Message,
    ReadArgs,
    RecallPoint,
    Resolution,
    SearchArgs,
    SearchRequest,
} from "./types.ts";

type Host = Pick<NadiHost, "dataDir"> & { externalHistory: HistoryTurnAccess };
type Progress = { index: number; position?: string; since: number; retry?: boolean };
type ResultSource = {
    source: string;
    coverage?: "partial";
    resolvedMode?: "live" | "snapshot";
    snapshotAgeSeconds?: number;
    error?: string;
    retryOnNextPage?: boolean;
    enumerationLimited?: boolean;
    omitted?: boolean;
    candidateOnly?: boolean;
    unstable?: boolean;
    harness?: HistoryHarness;
};

type Claim = Pick<MatchRequest, "point" | "includeSubagents" | "resolvedMode">;
const EXACT_ROW_BYTES = 1_640;

const JSONL_CONNECTORS = {
    "pi-jsonl": pi,
    "claude-jsonl": claude,
    "gemini-jsonl": gemini,
    "codex-jsonl": codex,
};

function jsonlConnector(harness: Exclude<HistoryHarness, "hermes-sqlite">) {
    if (!Object.hasOwn(JSONL_CONNECTORS, harness)) {
        throw unsupported();
    }

    return JSONL_CONNECTORS[harness];
}

function sourceSummary(source: HistorySource): Pick<ResultSource, "source" | "coverage"> {
    return source.harness === "gemini-jsonl"
        ? { source: source.id, coverage: "partial" }
        : { source: source.id };
}

function safeError(error: unknown) {
    return error instanceof HttpError ? error : unavailable();
}

// Limit total in-flight work even if a filesystem call or a native SQLite operation cannot be interrupted immediately.
let active = 0;
const MAX_CALLS = 4;

function boundedWork<T>(
    signal: AbortSignal | undefined,
    work: (budget: HistoryBudget, signal: AbortSignal) => Promise<T>,
    deadlineMs = DEADLINE_MS,
) {
    if (active >= MAX_CALLS) {
        throw new HttpError(429, "External history is busy. Try again shortly.");
    }

    const controller = new AbortController();
    const effective = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const budget = new HistoryBudget(effective, deadlineMs);

    if (!budget.remainingMs) {
        throw deadlineError();
    }

    active++;

    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(deadlineError());
        const timer = setTimeout(() => controller.abort(), budget.remainingMs);

        effective.addEventListener("abort", abort, { once: true });
        void work(budget, effective)
            .then(resolve, (error: unknown) => reject(safeError(error)))
            .finally(() => {
                active--;
                clearTimeout(timer);
                effective.removeEventListener("abort", abort);
            });
    });
}

export function probeSource(
    source: HistorySource,
    dataDir: string,
    signal?: AbortSignal,
): Promise<ResultSource> {
    return boundedWork(
        signal,
        async (budget, signal) => {
            const summary = sourceSummary(source);

            if (source.harness === "hermes-sqlite") {
                const result = await queryHermes(
                    source,
                    dataDir,
                    { kind: "probe" },
                    budget,
                    signal,
                );

                return {
                    ...summary,
                    resolvedMode: result.resolvedMode,
                    snapshotAgeSeconds: result.snapshotAgeSeconds,
                };
            }

            jsonlConnector(source.harness);
            const root = await jsonlRoot(source.path, dataDir);
            const dir = await openJsonlDir(root);

            if (!dir) {
                throw unavailable();
            }

            await dir.close();

            return { ...summary, resolvedMode: "live" as const };
        },
        PROBE_DEADLINE_MS,
    );
}

function searchRequest(args: SearchArgs, since: number): SearchRequest {
    const limit = args.limit === 0 ? undefined : args.limit;
    const exact = args.userTurnsOnly === true;

    return {
        since,
        project: args.project?.trim().toLowerCase() ?? "",
        query: args.query?.trim() ?? "",
        limit: bounded(limit, exact ? 3 : 10, 25),
        userTurnsOnly: exact || undefined,
        includeSubagents: args.includeSubagents === true,
        includeToolOutput: args.includeToolOutput === true,
    };
}

async function searchSource(
    source: HistorySource,
    dataDir: string,
    args: SearchRequest,
    budget: HistoryBudget,
    signal: AbortSignal,
    position?: string,
) {
    if (source.harness === "hermes-sqlite") {
        const result = await queryHermes(
            source,
            dataDir,
            { kind: "search", args, position, textBytes: MAX_BYTES - budget.bytes },
            budget,
            signal,
        );

        if (result.kind !== "search") {
            throw unavailable();
        }

        budget.bytes += result.bytesRead ?? 0;

        return result;
    }

    const connector = jsonlConnector(source.harness);
    const root = await jsonlRoot(source.path, dataDir);

    return {
        ...(await searchJsonl(connector, root, args, budget, position)),
        resolvedMode: "live" as const,
        snapshotAgeSeconds: undefined,
    };
}

function byteLength(value: unknown) {
    return Buffer.byteLength(defang(JSON.stringify(value)));
}

function resultMatch(
    bot: string,
    source: HistorySource,
    { session, anchor, role, text, at }: Match,
) {
    const scope = sessionScope(bot, source);
    const result = {
        source: source.id,
        sessionId: seal(session, scope),
        anchorId: seal(anchor, [...scope, session]),
        role,
        at,
        text: "",
    };
    let end = text.length;

    // Keep the whole 25-match response within 24 KiB, including UTF-8 and JSON escaping.
    do {
        result.text = cutWhole(text, end);
        end = Math.floor(end / 2);
    } while (byteLength(result) > 750 && result.text !== "");

    return result;
}

function matchScope(scope: unknown[], session: string, source: HistorySource) {
    return ["match", ...scope, session, source.revision];
}

function exactMatch(
    bot: string,
    source: HistorySource,
    hit: Match,
    point: RecallPoint,
    includeSubagents: boolean,
    resolvedMode: Resolution["resolvedMode"],
) {
    const scope = sessionScope(bot, source);
    const claim: Claim = { point, includeSubagents, resolvedMode };
    const row = {
        source: source.id,
        sessionId: seal(hit.session, scope),
        matchId: seal(JSON.stringify(claim), matchScope(scope, hit.session, source)),
        role: hit.role,
        at: hit.at,
        project: point.project,
        focus: point.focus,
        text: hit.text,
    };

    while (row.text && recallBytes(row) > EXACT_ROW_BYTES) {
        row.text = cutWhole(row.text, Math.floor(row.text.length / 2));
    }

    return row;
}

type SourceSearch = Awaited<ReturnType<typeof searchSource>>;

function searchStatus(
    source: HistorySource,
    args: SearchRequest,
    result: SourceSearch,
): ResultSource {
    const status = {
        ...sourceSummary(source),
        harness: source.harness,
        resolvedMode: result.resolvedMode,
        snapshotAgeSeconds: result.snapshotAgeSeconds,
        enumerationLimited: result.enumerationLimited,
    };

    if (!args.userTurnsOnly) {
        return status;
    }

    return {
        ...status,
        omitted: result.omitted || undefined,
        candidateOnly: !args.session || undefined,
        unstable: result.resolvedMode === "live" || undefined,
    };
}

function searchBudgetExhausted(args: SearchRequest, budget: HistoryBudget, source: HistorySource) {
    if (!budget.remainingMs || (args.userTurnsOnly && budget.bytes >= MAX_BYTES)) {
        return true;
    }

    return source.harness !== "hermes-sqlite" && (!budget.canRead || budget.entries >= MAX_ENTRIES);
}

function searchFailure(
    error: unknown,
    source: HistorySource,
    args: SearchRequest,
    budget: HistoryBudget,
    position?: string,
) {
    if (error instanceof HttpError && error.status === 504) {
        throw error;
    }

    if (args.userTurnsOnly) {
        if (
            position &&
            error instanceof HttpError &&
            (error.status === 400 || error.status === 409)
        ) {
            throw error;
        }

        // A worker that did not return cannot report how many content bytes it consumed.
        if (source.harness === "hermes-sqlite") {
            budget.bytes = MAX_BYTES;
        }
    }

    return { ...sourceSummary(source), error: safeError(error).message };
}

type Page = {
    matches: (ReturnType<typeof resultMatch> | ReturnType<typeof exactMatch>)[];
    sources: ResultSource[];
    truncated: boolean;
    scannedFiles: number;
    next?: Omit<Progress, "since">;
};

async function scanSources(
    dataDir: string,
    bot: string,
    sources: HistorySource[],
    args: SearchRequest,
    page: Page,
    budget: HistoryBudget,
    signal: AbortSignal,
) {
    while (page.next) {
        const { index, position } = page.next;
        const source = sources[index]!;

        if (page.matches.length === args.limit || searchBudgetExhausted(args, budget, source)) {
            break;
        }

        try {
            const result = await searchSource(
                source,
                dataDir,
                { ...args, limit: args.limit - page.matches.length },
                budget,
                signal,
                position,
            );

            if (signal.aborted) {
                return;
            }

            page.sources.push(searchStatus(source, args, result));

            for (const match of result.matches) {
                page.matches.push(
                    match.point
                        ? exactMatch(
                              bot,
                              source,
                              match,
                              match.point,
                              args.includeSubagents,
                              result.resolvedMode,
                          )
                        : resultMatch(bot, source, match),
                );
            }

            page.truncated ||= result.truncated;

            if (result.next) {
                page.next = { index, position: result.next };
                break;
            }
        } catch (error) {
            if (signal.aborted) {
                return;
            }

            page.sources.push(searchFailure(error, source, args, budget, position));
            page.truncated = true;
        }

        page.scannedFiles = budget.scannedFiles;
        page.next = index + 1 < sources.length ? { index: index + 1 } : undefined;
    }

    page.scannedFiles = budget.scannedFiles;
    page.truncated ||= Boolean(page.next);
}

async function searchPage(
    dataDir: string,
    bot: string,
    sources: HistorySource[],
    args: SearchRequest,
    start: Progress,
    signal?: AbortSignal,
) {
    // Only completed sources advance this checkpoint. The worker and the outer timer
    // can finish in either order. Never turn caller cancellation into a partial page.
    const page: Page = { matches: [], sources: [], truncated: false, scannedFiles: 0, next: start };

    try {
        await boundedWork(signal, (budget, effective) =>
            scanSources(dataDir, bot, sources, args, page, budget, effective),
        );
    } catch (error) {
        if (
            signal?.aborted ||
            !(error instanceof HttpError) ||
            error.status !== 504 ||
            !page.next
        ) {
            throw error;
        }

        const { index, position, retry } = page.next;
        const source = sources[index]!;
        // SQLite positions are replayable. JSONL resumes consume a single-use token.
        const retryable = !retry && (!position || source.harness === "hermes-sqlite");

        page.sources.push({
            ...sourceSummary(source),
            error: error.message,
            retryOnNextPage: retryable,
        });
        page.truncated = true;
        page.next = index + 1 < sources.length ? { index: index + 1 } : undefined;

        if (retryable) {
            page.next = { index, position, retry: true };
        }
    }

    return page;
}

function exactSearchSession(
    args: SearchArgs,
    sources: HistorySource[],
    requestedSources: string[] | undefined,
    bot: string,
) {
    const handle = args.withinSessionId?.trim();

    if (args.userTurnsOnly !== true) {
        if (handle) {
            throw new HttpError(400, "withinSessionId requires userTurnsOnly.");
        }

        return undefined;
    }

    const terms = words(args.query ?? "");

    if (terms.length < 1 || terms.length > 24 || args.includeToolOutput === true) {
        throw new HttpError(400, "Exact recall requires 1–24 words and excludes tool output.");
    }

    if (!handle) {
        return undefined;
    }

    if (requestedSources?.length !== 1 || sources.length !== 1) {
        throw new HttpError(400, "withinSessionId requires one explicit external history source.");
    }

    return unseal(handle, sessionScope(bot, sources[0]!));
}

function hasSearchArguments(args: SearchArgs): boolean {
    return (
        [
            args.harness,
            args.query,
            args.project,
            args.since,
            args.withinSessionId,
            args.cursor,
        ].some((value) => Boolean(value?.trim())) ||
        args.sources?.some((source) => Boolean(source.trim())) === true ||
        (args.limit !== undefined && args.limit !== 0) ||
        [args.includeSubagents, args.includeToolOutput, args.userTurnsOnly].includes(true)
    );
}

export async function externalSourceIndex(host: Host, api: ToolExecutionApi, args: SearchArgs) {
    const scope = await authorize(host.externalHistory, api);

    if (hasSearchArguments(args)) {
        throw new HttpError(400, "Use listSources: true alone, without search arguments.");
    }

    // The registry bounds source count, ID and label length; this reads only current grant metadata.
    const availableSources = sourcesFor(scope).map(({ id, label, harness }) => ({
        id,
        label: label ?? id,
        harness,
    }));

    return fencedRecall({ availableSources });
}

function filterHarness(sources: HistorySource[], args: SearchArgs, explicit: boolean) {
    if (args.harness === undefined) {
        return sources;
    }

    const selected = sources.filter(({ harness }) => harness.split("-")[0] === args.harness);

    if (!selected.length || (explicit && sources.length !== selected.length)) {
        throw new HttpError(
            403,
            "No matching grant for that selection. Use listSources: true alone to check IDs and harnesses.",
        );
    }

    return selected;
}

function formatSearch(page: Omit<Page, "next"> & { nextCursor?: string }, args: SearchRequest) {
    const render = args.userTurnsOnly ? fencedRecall : fenced;
    let room = MAX_OUTPUT - Buffer.byteLength(render(page));

    if (room < 0) {
        throw new HttpError(
            413,
            "External history results exceeded the output limit; request a smaller limit.",
        );
    }

    // Keep legacy fields and the cursor even when duplicating long handles would overflow.
    const matches = page.matches.map((hit) => {
        const { source, sessionId } = hit;
        const readArgs: ReadArgs =
            "matchId" in hit
                ? { source, sessionId, mode: "match", matchId: hit.matchId }
                : {
                      source,
                      sessionId,
                      mode: "around",
                      aroundId: hit.anchorId,
                      includeToolOutput: args.includeToolOutput || undefined,
                  };
        const cost = byteLength({ readArgs }) - 1;

        if (cost > room) {
            return hit;
        }

        room -= cost;

        return { ...hit, readArgs };
    });

    return render({ ...page, matches });
}

export async function externalSearch(
    host: Host,
    api: ToolExecutionApi,
    args: SearchArgs,
    signal?: AbortSignal,
) {
    const { bot, settings } = await authorize(host.externalHistory, api);
    const requestedSources = args.sources?.map((id) => id.trim()).filter(Boolean);
    const cursor = args.cursor?.trim() || undefined;
    const grants = sourcesFor(
        { bot, settings },
        requestedSources?.length ? requestedSources : undefined,
    );
    const sources = filterHarness(grants, args, Boolean(requestedSources?.length));
    const session = exactSearchSession(args, sources, requestedSources, bot);
    const exact = args.userTurnsOnly === true;
    const scope = [
        "cursor",
        bot,
        sources.map(({ id, pathDigest, revision }) =>
            exact ? [id, pathDigest, revision] : [id, pathDigest],
        ),
        {
            ...searchRequest(args, 0),
            harness: args.harness,
            session,
            since: args.since?.trim() ?? "",
            limit: 0,
        },
    ];
    const progress = cursor
        ? (JSON.parse(unseal(cursor, scope)) as Progress)
        : { index: 0, since: sinceTime(args.since?.trim() ?? "", Date.now()) };
    const filters = { ...searchRequest(args, progress.since), session };

    if (exact) {
        filters.limit = Math.min(
            filters.limit,
            Math.floor((MAX_OUTPUT - 700 - sources.length * 320) / EXACT_ROW_BYTES),
        );
    }

    const { next, ...result } = await searchPage(
        host.dataDir,
        bot,
        sources,
        filters,
        progress,
        signal,
    );

    await recheck(host.externalHistory, api, bot, sources);

    const page = {
        ...result,
        nextCursor: next && seal(JSON.stringify({ ...next, since: progress.since }), scope),
    };

    return formatSearch(page, filters);
}

function readRequest(args: ReadArgs, scope: unknown[]) {
    const session = unseal(args.sessionId, scope);
    const aroundId = args.aroundId?.trim() || undefined;
    const window = args.window === 0 ? undefined : args.window;
    const legacy = args.mode === "match" ? undefined : args.mode;
    const mode = legacy ?? (args.offset !== undefined && args.offset > 0 ? "range" : "head_tail");

    if (mode === "around" && !aroundId) {
        throw invalidHandle();
    }

    return {
        session,
        mode,
        around: aroundId && unseal(aroundId, [...scope, session]),
        window: bounded(window, 10, 30),
        offset: bounded(args.offset, 0, Number.MAX_SAFE_INTEGER, 0),
        includeToolOutput: args.includeToolOutput === true,
    };
}

async function readSource(
    source: HistorySource,
    dataDir: string,
    request: ReturnType<typeof readRequest>,
    budget: HistoryBudget,
    signal: AbortSignal,
) {
    if (source.harness === "hermes-sqlite") {
        const result = await queryHermes(
            source,
            dataDir,
            { kind: "read", args: request },
            budget,
            signal,
        );

        if (result.kind !== "read") {
            throw unavailable();
        }

        return result;
    }

    const connector = jsonlConnector(source.harness);
    const root = await jsonlRoot(source.path, dataDir);

    return {
        ...(await readJsonl(connector, root, request, budget)),
        resolvedMode: "live" as const,
        snapshotAgeSeconds: undefined,
    };
}

type ReadResult = Awaited<ReturnType<typeof readSource>>;

function readMessage(row: Message, scope: unknown[]) {
    return {
        anchorId: seal(row.anchor, scope),
        role: row.role,
        text: row.text,
        at: row.at,
        offset: row.offset,
    };
}

function fits(value: unknown, limit: number) {
    return Buffer.byteLength(fenced(value)) <= limit;
}

function formatRead(source: HistorySource, result: ReadResult, scope: unknown[], limit: number) {
    const { messages, resolvedMode, snapshotAgeSeconds } = result;
    const page = {
        ...sourceSummary(source),
        resolvedMode,
        snapshotAgeSeconds,
        messages: [] as ReturnType<typeof readMessage>[],
        truncated: result.truncated,
        nextOffset: result.nextOffset,
    };

    for (const [index, row] of messages.entries()) {
        const message = readMessage(row, scope);

        page.messages.push(message);

        if (fits(page, limit - 36)) {
            continue;
        }

        page.truncated = true;

        if (index === 0) {
            const next = messages[index + 1]?.offset;

            page.nextOffset = earlierOffset(page.nextOffset, next);

            while (message.text && !fits(page, limit)) {
                message.text = cutWhole(message.text, Math.floor(message.text.length / 2));
            }

            if (!fits(page, limit)) {
                page.messages.pop();
                page.nextOffset = row.offset;
            }
        } else {
            page.messages.pop();
            page.nextOffset = earlierOffset(page.nextOffset, row.offset);
        }

        break;
    }

    return fenced(page);
}

function earlierOffset(a?: number, b?: number) {
    if (a === undefined || b === undefined) {
        return a ?? b;
    }

    return Math.min(a, b);
}

function matchRequest(args: ReadArgs, source: HistorySource, scope: unknown[]): MatchRequest {
    const session = unseal(args.sessionId, scope);
    const handle = args.matchId?.trim();
    const beforeChar = args.beforeChar === 0 ? undefined : args.beforeChar;
    const fromChar = beforeChar !== undefined && args.fromChar === 0 ? undefined : args.fromChar;

    if (!handle || args.includeToolOutput || (beforeChar !== undefined && fromChar !== undefined)) {
        throw new HttpError(
            400,
            "Match reads require matchId, exclude tool output, and accept one chunk boundary.",
        );
    }

    const claim = JSON.parse(unseal(handle, matchScope(scope, session, source))) as Claim;
    let direction: MatchRequest["direction"];

    if (beforeChar !== undefined) {
        direction = { before: bounded(beforeChar, 0, Number.MAX_SAFE_INTEGER) };
    } else if (fromChar !== undefined) {
        direction = { from: bounded(fromChar, 0, Number.MAX_SAFE_INTEGER, 0) };
    }

    return {
        ...claim,
        session,
        direction,
        limit: bounded(args.maxBytes || undefined, MAX_OUTPUT, MAX_OUTPUT, 256),
    };
}

async function matchSource(
    host: Host,
    source: HistorySource,
    request: MatchRequest,
    budget: HistoryBudget,
    signal: AbortSignal,
) {
    if (source.harness === "hermes-sqlite") {
        const result = await queryHermes(
            source,
            host.dataDir,
            { kind: "match", args: request },
            budget,
            signal,
        );

        if (result.kind !== "match") {
            throw unavailable();
        }

        return {
            page: result.page,
            resolvedMode: result.resolvedMode,
            snapshotAgeSeconds: result.snapshotAgeSeconds,
        };
    }

    if (request.resolvedMode !== "live") {
        throw changedResolution();
    }

    const root = await jsonlRoot(source.path, host.dataDir);
    const resolution = { resolvedMode: "live" as const };
    const page = await readJsonlMatch(
        jsonlConnector(source.harness),
        root,
        matchPageBudget(request, source, resolution),
        budget,
    );

    return { page, ...resolution };
}

async function externalMatch(
    host: Host,
    api: ToolExecutionApi,
    bot: string,
    source: HistorySource,
    request: MatchRequest,
    signal?: AbortSignal,
) {
    const { page, ...resolution } = await boundedWork(signal, (budget, signal) =>
        matchSource(host, source, request, budget, signal),
    );

    await recheck(host.externalHistory, api, bot, [source]);

    return fencedRecall({ ...page, ...matchMetadata(source, resolution) });
}

export async function externalRead(
    host: Host,
    api: ToolExecutionApi,
    args: ReadArgs,
    signal?: AbortSignal,
) {
    const { bot, settings } = await authorize(host.externalHistory, api);
    const [source] = sourcesFor({ bot, settings }, [args.source]);
    const scope = sessionScope(bot, source!);

    if (args.mode === "match") {
        return externalMatch(host, api, bot, source!, matchRequest(args, source!, scope), signal);
    }

    const request = readRequest(args, scope);
    const maxBytes = args.maxBytes === 0 ? undefined : args.maxBytes;
    const limit = bounded(maxBytes, MAX_OUTPUT, MAX_OUTPUT, 256);
    const result = await boundedWork(signal, (budget, signal) =>
        readSource(source!, host.dataDir, request, budget, signal),
    );

    await recheck(host.externalHistory, api, bot, [source!]);

    return formatRead(source!, result, [...scope, request.session], limit);
}

function fenced(value: unknown) {
    return `<external_history>\n${defang(JSON.stringify(value))}\n</external_history>`;
}
