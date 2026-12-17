import { randomUUID } from "node:crypto";
import { excerpt, expiredCursor, invalidHandle, MAX_BYTES, type HistoryBudget } from "../bounds.ts";
import { openJsonl, type Candidate, type EntryWalk } from "./jsonl-files.ts";
import { anchored, type JsonlConnector, type SearchDecoder } from "./jsonl-reader.ts";
import { JsonlStream } from "./jsonl-stream.ts";
import { recallExcerpt, recallMatcher, recallPoint } from "../recall.ts";
import type { Match, SearchPage, SearchRequest } from "../types.ts";

type Position = {
    offset: number;
    dropping: boolean;
    dev: number;
    ino: number;
    decode: SearchDecoder;
};
type Scan = {
    connector: JsonlConnector;
    root: string;
    walk?: EntryWalk;
    candidates: Candidate[];
    index: number;
    resume?: Position;
};

const MAX_PAUSED = 32;
const PAUSED_MS = 600_000;
const paused = new Map<string, { scan: Scan; expires: number }>();

type SearchRow = Exclude<ReturnType<SearchDecoder>, null | undefined | "unreadable">;

function matchRow(
    row: SearchRow,
    start: number,
    query: string,
    exact: ReturnType<typeof recallMatcher>,
): Omit<Match, "session"> | undefined {
    if ("parts" in row) {
        if (row.role !== "user") {
            return undefined;
        }

        const focus = exact(row);

        return (
            focus && {
                anchor: String(start),
                text: recallExcerpt(row, focus),
                role: row.role,
                at: row.at,
                point: recallPoint(row, String(start), focus),
            }
        );
    }

    if (row.text.toLowerCase().includes(query)) {
        return { ...anchored(row, start), text: excerpt(row.text, query, 360) };
    }

    return undefined;
}

async function scanRows(
    stream: JsonlStream,
    args: SearchRequest,
    decode: SearchDecoder,
    candidate: Candidate,
    file: [number, number],
) {
    const query = args.query.toLowerCase();
    const exact = recallMatcher(args.query);
    const matches: Match[] = [];
    const limit = args.session === undefined ? 1 : args.limit;
    let omitted = false;

    for await (const line of stream) {
        const row = decode(line);

        if (row === null) {
            return { matches, omitted, stop: true };
        }

        if (row === "unreadable") {
            omitted = true;
            continue;
        }

        if (!row || (args.since !== 0 && (row.at ?? 0) < args.since)) {
            continue;
        }

        const hit = matchRow(row, line.start, query, exact);

        if (hit) {
            if (hit.point) {
                hit.point.file = file;
            }

            matches.push({ ...hit, session: candidate.key });
        }

        if (matches.length === limit) {
            break;
        }
    }

    return { matches, omitted, stop: false };
}

function resumeFile(
    resume: Position | undefined,
    info: { dev: number; ino: number; size: number },
    exact?: boolean,
) {
    if (resume?.dev === info.dev && resume.ino === info.ino && resume.offset <= info.size) {
        return resume;
    }

    if (exact && resume) {
        throw invalidHandle();
    }

    return undefined;
}

function canResume(
    stream: JsonlStream,
    result: Awaited<ReturnType<typeof scanRows>>,
    args: SearchRequest,
    budget: HistoryBudget,
) {
    if (result.stop || !stream.unfinished) {
        return false;
    }

    return (
        args.session !== undefined ||
        (!result.matches.length && (budget.remainingMs === 0 || budget.bytes >= MAX_BYTES))
    );
}

async function scanFile(
    scan: Scan,
    candidate: Candidate,
    args: SearchRequest,
    budget: HistoryBudget,
) {
    const { connector, root, resume } = scan;
    const key = connector.fileKey(
        candidate.key,
        args.userTurnsOnly ? args.includeSubagents : undefined,
    );
    const { file, info } = await openJsonl(root, key, budget);

    try {
        const stream = new JsonlStream(file, info.size, budget);
        const previous = resumeFile(resume, info, args.userTurnsOnly);
        const decode: SearchDecoder =
            previous?.decode ??
            connector.searchDecoder?.(args) ??
            ((line) => connector.message(line.text, args.includeToolOutput));

        if (previous) {
            stream.seek(previous.offset, previous.dropping);
        }

        const result = await scanRows(stream, args, decode, candidate, [info.dev, info.ino]);

        return {
            matches: result.matches,
            omitted: stream.omitted || result.omitted,
            resume: canResume(stream, result, args, budget)
                ? {
                      offset: stream.resumeAt,
                      dropping: stream.dropping,
                      dev: info.dev,
                      ino: info.ino,
                      decode,
                  }
                : undefined,
        };
    } finally {
        await file.close();
    }
}

async function discardPaused(id: string, scan: Scan) {
    paused.delete(id);
    await scan.walk?.close();
}

async function resumeScan(
    connector: JsonlConnector,
    root: string,
    args: SearchRequest,
    position?: string,
) {
    const now = performance.now();

    for (const [id, { scan, expires }] of paused) {
        if (expires <= now) {
            await discardPaused(id, scan);
        }
    }

    if (position === undefined) {
        return {
            connector,
            root,
            walk: args.session === undefined ? connector.walk(root, args) : undefined,
            candidates: args.session === undefined ? [] : [{ key: args.session, mtime: 0 }],
            index: 0,
        } satisfies Scan;
    }

    const entry = paused.get(position);

    if (!entry) {
        throw expiredCursor();
    }

    if (entry.scan.root !== root || entry.scan.connector !== connector) {
        throw invalidHandle();
    }

    paused.delete(position);

    return entry.scan;
}

async function pauseScan(scan: Scan) {
    while (paused.size >= MAX_PAUSED) {
        const [id, oldest] = paused.entries().next().value!;

        await discardPaused(id, oldest.scan);
    }

    const next = randomUUID();

    paused.set(next, { scan, expires: performance.now() + PAUSED_MS });

    return next;
}

async function scanBatch(scan: Scan, args: SearchRequest, budget: HistoryBudget) {
    const matches: Match[] = [];
    let omitted = false;

    while (scan.index < scan.candidates.length && budget.canRead && matches.length < args.limit) {
        const candidate = scan.candidates[scan.index]!;
        const result = await scanFile(
            scan,
            candidate,
            { ...args, limit: args.limit - matches.length },
            budget,
        );

        omitted ||= result.omitted;
        scan.resume = result.resume;
        matches.push(...result.matches);

        if (scan.resume) {
            break;
        }

        scan.index++;
    }

    return { matches, omitted };
}

export async function searchJsonl(
    connector: JsonlConnector,
    root: string,
    args: SearchRequest,
    budget: HistoryBudget,
    position?: string,
): Promise<SearchPage> {
    const scan = await resumeScan(connector, root, args, position);

    try {
        if (scan.walk && scan.index === scan.candidates.length) {
            scan.candidates = await scan.walk.collect(budget, args.since);
            scan.index = 0;
        }

        const { matches, omitted } = await scanBatch(scan, args, budget);
        const enumerationLimited = scan.walk !== undefined && !scan.walk.done;
        const more = enumerationLimited || scan.index < scan.candidates.length;

        if (!more) {
            await scan.walk?.close();
        }

        return {
            matches,
            next: more ? await pauseScan(scan) : undefined,
            truncated: more || omitted,
            enumerationLimited,
            omitted,
        };
    } catch (error) {
        await scan.walk?.close();

        throw error;
    }
}
