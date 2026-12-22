/**
 * What extension modules add to the app over HTTP: `/api/x/:module/…`, the routes a module registered (after the API's
 * sign-in, and with the `X-Nadi` header on every method), and `/x/:module/:rev/…`, the files of its browser module.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NadiApp } from "../app.ts";
import type { User } from "../runtime/config.ts";
import { describe, HttpError } from "../runtime/errors.ts";
import {
    exposedError,
    isBinaryResponse,
    MAX_FILE_BYTES,
    type RouteMatch,
} from "../extension-runtime/extension-web.ts";
import { ExtensionRequest } from "../extension-runtime/extension-request.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ConversationWebRequest } from "../extension-runtime/host.ts";
import {
    accepted,
    compressFile,
    compressible,
    type Encoding,
    MIN_COMPRESS_BYTES,
} from "./compress.ts";
import {
    type ApiRequest,
    hasApiHeader,
    json,
    readJson,
    send,
    SVG_CSP,
    withCheckedFile,
} from "./io.ts";

type Representation = { body: Buffer; etag: string };
type Asset = {
    version: string;
    plain: Representation;
    encoded: Map<Encoding, Representation | Promise<Representation>>;
};

// Bound retained source bytes; at most two compressed variants are kept per file.
const ASSET_CACHE_BYTES = 32 * 1024 * 1024;
const ASSET_CACHE_FILES = 128;
const assets = new Map<string, Asset>();
let assetBytes = 0;

function representation(body: Buffer): Representation {
    return { body, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
}

function assetFor(found: { file: string; dev: number; ino: number }): Asset {
    return withCheckedFile(
        found,
        MAX_FILE_BYTES,
        `A browser module's file is at most ${MAX_FILE_BYTES / 1024 / 1024} MB`,
        (fd, stats) => {
            const { file } = found;
            const version = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
            const cached = assets.get(file);

            if (cached !== undefined) {
                assets.delete(file);
                assetBytes -= cached.plain.body.length;
            }

            const asset =
                cached?.version === version
                    ? cached
                    : { version, plain: representation(readFileSync(fd)), encoded: new Map() };

            assets.set(file, asset);
            assetBytes += asset.plain.body.length;

            while (assetBytes > ASSET_CACHE_BYTES || assets.size > ASSET_CACHE_FILES) {
                const oldest = assets.keys().next().value!;

                assetBytes -= assets.get(oldest)!.plain.body.length;
                assets.delete(oldest);
            }

            return asset;
        },
    );
}

function encodedAsset(asset: Asset, encoding: Encoding): Representation | Promise<Representation> {
    const cached = asset.encoded.get(encoding);

    if (cached !== undefined) {
        return cached;
    }

    const pending = compressFile(asset.plain.body, encoding).then(
        (body) => {
            const result = representation(body);

            asset.encoded.set(encoding, result);

            return result;
        },
        (error: unknown) => {
            asset.encoded.delete(encoding);

            throw error;
        },
    );

    asset.encoded.set(encoding, pending);

    return pending;
}

function matchRoute({ app, request, response, user }: ApiRequest, parts: string[]) {
    // First, on a GET too: the sign-in cookie goes along with a link from another site, and a module's GET may change
    // things. The app's own calls always send the header. Before the route is looked up, so such a request learns
    // nothing of the routes.
    if (!hasApiHeader(request)) {
        throw new HttpError(403, "Missing X-Nadi header");
    }

    const [module, ...path] = parts;
    const method = request.method ?? "GET";
    // Only routes this person may use: one they may not is not there for them (404), and its methods are not told.
    const match = module === undefined ? undefined : app.webs.match(module, method, path, user);

    if (match === undefined) {
        throw new HttpError(404, "Unknown extension route");
    }

    if ("allow" in match) {
        response.setHeader("allow", match.allow.join(", "));

        throw new HttpError(405, `That route takes ${match.allow.join(", ")}`);
    }

    // The path was decoded before it was split, so `..%2F` is a part `..`: a handler that makes a file's path of a
    // part must never get one that leads elsewhere.
    if (
        Object.values(match.params).some(
            (value) =>
                value === "." || value === ".." || value.includes("\\") || value.includes("\0"),
        )
    ) {
        throw new HttpError(400, "Bad path");
    }

    return match;
}

function sourceId({
    route,
    params,
}: Exclude<RouteMatch, { allow: unknown }>): ConversationId | undefined {
    const source = route.conversation === undefined ? undefined : params[route.conversation];

    if (
        source !== undefined &&
        (!/^[1-9]\d*$/.test(source) || !Number.isSafeInteger(Number(source)))
    ) {
        throw new HttpError(400, "Bad source conversation id");
    }

    return source === undefined ? undefined : (Number(source) as ConversationId);
}

async function boundConversation(
    app: NadiApp,
    scope: ExtensionRequest,
    id: ConversationId | undefined,
) {
    if (id === undefined) {
        return {};
    }

    const agent = await app.agentState(id);

    scope.current();
    scope.bindSource(agent ?? {});

    return {
        conversation: {
            id,
            title: app.sessionMeta(id)!.title ?? "New session",
            cwd: agent?.cwd ?? app.cwdOf(id),
            ...(agent?.model === undefined ? {} : { model: structuredClone(agent.model) }),
            thinkingLevel: agent?.thinkingLevel ?? "off",
        },
        linkedSessions: app.linkedSessions.forRequest(id, scope),
    };
}

function disconnectSignal(
    request: IncomingMessage,
    response: ServerResponse,
    scope: ExtensionRequest,
) {
    const clientCancelled = new AbortController();

    // Preserve the existing signal's disconnect-only lifetime, including while the answer is being sent.
    response.once("close", () => {
        if (!response.writableFinished) {
            clientCancelled.abort();
            scope.close();
        }
    });

    if (response.destroyed || request.aborted) {
        clientCancelled.abort();
        scope.close();
    }

    return clientCancelled.signal;
}

/** A request to a module's route: `parts` is the path after `/api/x/`. */
export async function extensionRoute(input: ApiRequest, parts: string[]): Promise<void> {
    const { app, request, response, url, user } = input;
    const match = matchRoute(input, parts);
    const { route, part, params } = match;
    const body =
        route.method === "GET" || route.method === "DELETE"
            ? {}
            : await readJson<Record<string, unknown>>(request);
    const id = sourceId(match);
    const scope = new ExtensionRequest(app, user.id, route.access, id);
    const signal = disconnectSignal(request, response, scope);
    let result: unknown;

    try {
        await app.harness.commit(
            (tx) => scope.authorize(tx, id !== undefined && route.method !== "GET"),
            scope.context,
        );

        const bound = await boundConversation(app, scope, id);
        const current = scope.current();
        const request = {
            method: route.method,
            params,
            query: url.searchParams,
            body,
            user: { id: current.id, name: current.name, role: current.role },
            signal,
            context: scope.context,
            // Internal owner routes can check a destination named in the body at commit time.
            canOpen:
                route.access === "owner"
                    ? (room: ConversationId) => app.canOpen(scope.current(), room)
                    : undefined,
            snapshot: scope.snapshot,
            commit: scope.commit,
            ...bound,
        };

        result = await route.handle(request as ConversationWebRequest);

        if (isBinaryResponse(result) && scope.current().role !== "owner") {
            throw new HttpError(404, "Unknown extension route");
        }
    } catch (error) {
        // The browser went away: nobody waits for an answer, and the handler stopping is no failure.
        if (signal.aborted) {
            return;
        }

        return failed(response, error, part.file, user);
    } finally {
        scope.close();
    }

    answerRoute(response, result, part.file, user);
}

function answerRoute(response: ServerResponse, result: unknown, file: string, user: User): void {
    if (isBinaryResponse(result)) {
        send(response, 200, Buffer.from(result.body), result.contentType, {
            ...result.headers,
            "x-content-type-options": "nosniff",
            "cross-origin-resource-policy": "same-origin",
            "cache-control": "private, no-store",
        });

        return;
    }

    let text: string | undefined;

    try {
        text = JSON.stringify(result ?? {}) as string | undefined;
    } catch (error) {
        return failed(
            response,
            new Error(`its answer is not JSON: ${describe(error)}`),
            file,
            user,
        );
    }

    send(response, 200, text ?? "{}", "application/json");
}

/**
 * Answer with what a handler threw: `web.error` or a core request API's HttpError, as it is; anything else, a 500 whose
 * words only the owner gets. A library's error can carry a `status` and words not meant for everyone (a provider's 401 that quotes a
 * key): only `web.error` or a core HttpError says they are. A 500 is logged here, with the extension's own stack, and answered here, so the
 * HTTP layer does not log it again.
 */
function failed(response: ServerResponse, error: unknown, file: string, user: User): void {
    const exposed = error instanceof HttpError ? error : exposedError(error);

    if (exposed !== undefined) {
        if (exposed.status >= 500) {
            console.error(`Extension ${file} answered ${exposed.status}:`, error);
        }

        json(response, exposed.status, { error: exposed.message });

        return;
    }

    console.error(`Extension ${file} failed to answer:`, error);
    json(response, 500, {
        error:
            user.role === "owner"
                ? `${file} failed: ${describe(error)}`
                : "The extension failed to answer.",
    });
}

function findBrowserFile(app: NadiApp, parts: string[], user: User | undefined) {
    if (user === undefined) {
        throw new HttpError(401, "Sign in first");
    }

    const [module, _rev, ...path] = parts;
    // The live mayUseClient and containment checks must run before touching the cache or answering 304.
    const found = module === undefined ? undefined : app.webs.file(module, path, user);

    if (found !== undefined) {
        return found;
    }

    // Deny alike for hidden and absent files; the status must not reveal a private module's existence.
    throw new HttpError(404, "Not found");
}

/** A file of a module's browser module: `parts` is the path after `/x/`, its version first and then the file's path. */
export async function extensionFile(
    app: NadiApp,
    request: IncomingMessage,
    response: ServerResponse,
    parts: string[],
    identify: () => User | undefined,
): Promise<void> {
    const user = identify();

    if (user === undefined) {
        throw new HttpError(401, "Sign in first");
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
        response.setHeader("allow", "GET, HEAD");

        throw new HttpError(405, "Files are only read");
    }

    const found = findBrowserFile(app, parts, user);
    const asset = assetFor(found);
    const vary = compressible(found.type) && asset.plain.body.length >= MIN_COMPRESS_BYTES;
    const encoding = vary ? accepted(request) : undefined;
    const selected = encoding === undefined ? asset.plain : encodedAsset(asset, encoding);
    let result: Representation;

    if (selected instanceof Promise) {
        result = await selected;
        // Compression yields to other requests. Recheck access and the file before sending bytes or a validator.
        const current = findBrowserFile(app, parts, identify());

        if (
            current.file !== found.file ||
            current.type !== found.type ||
            assetFor(current).version !== asset.version
        ) {
            throw new HttpError(404, "Not found");
        }
    } else {
        result = selected;
    }

    respondBrowserFile(request, response, found.type, { result, encoding, vary });
}

function respondBrowserFile(
    request: IncomingMessage,
    response: ServerResponse,
    type: string,
    {
        result,
        encoding,
        vary,
    }: { result: Representation; encoding: Encoding | undefined; vary: boolean },
): void {
    const tags = String(request.headers["if-none-match"] ?? "").split(",");
    const unmodified = tags.some((tag) => {
        const value = tag.trim();

        return value === "*" || value.replace(/^W\//, "") === result.etag;
    });

    // Versions start over on restart. A browser must revalidate, and other origins must not use a signed-in file.
    response.writeHead(unmodified ? 304 : 200, {
        "content-type": type,
        "cache-control": "private, no-cache",
        "cross-origin-resource-policy": "same-origin",
        etag: result.etag,
        ...(vary ? { vary: "accept-encoding" } : {}),
        ...(encoding === undefined ? {} : { "content-encoding": encoding }),
        ...(type === "image/svg+xml" ? { "content-security-policy": SVG_CSP } : {}),
    });
    response.end(unmodified || request.method === "HEAD" ? undefined : result.body);
}
