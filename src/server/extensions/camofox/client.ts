import { BrowserError } from "../../browser/backend.ts";

export const MAX_REPLY = 12 * 1024 * 1024;

export type BusyDetail = { holder?: string; holderAgeMs?: number };

export class CamofoxError extends BrowserError {
    readonly status: number;
    readonly detail?: BusyDetail;

    constructor(
        message: string,
        status = 0,
        detail?: BusyDetail,
        options?: { rejected?: boolean },
    ) {
        super(message, options);
        this.status = status;

        if (detail !== undefined) {
            this.detail = detail;
        }
    }
}

export type Call = {
    body?: object;
    method?: "POST" | "DELETE";
    signal?: AbortSignal;
    timeoutMs?: number;
    uncertain?: string;
};

export interface CamofoxTransport {
    call<T>(path: string, options?: Call): Promise<T>;
}

async function json(response: Response): Promise<unknown> {
    if (!response.body || Number(response.headers.get("content-length")) > MAX_REPLY) {
        await response.body?.cancel();

        throw new CamofoxError("Camofox returned an oversized or missing response.");
    }

    const chunks: Uint8Array[] = [];
    let total = 0;

    for await (const chunk of response.body) {
        total += chunk.byteLength;

        if (total > MAX_REPLY) {
            throw new CamofoxError("Camofox returned too much data.");
        }

        chunks.push(chunk);
    }

    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** A request Camofox refused. Its plugin answers 409 while the page is busy with another action. */
export function refused(status: number, detail?: BusyDetail): CamofoxError {
    return new CamofoxError(
        status === 409
            ? "The page is busy with the last action. Try again in a moment."
            : `Camofox request failed (HTTP ${status}).`,
        status,
        detail,
    );
}

function parseBusyDetail(raw: string): BusyDetail | undefined {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const holder =
        typeof parsed.holder === "string" && /^[a-z-]+$/.test(parsed.holder)
            ? parsed.holder
            : undefined;
    const holderAgeMs =
        typeof parsed.holderAgeMs === "number" &&
        Number.isFinite(parsed.holderAgeMs) &&
        parsed.holderAgeMs >= 0
            ? Math.round(parsed.holderAgeMs)
            : undefined;

    if (holder === undefined && holderAgeMs === undefined) {
        return undefined;
    }

    return {
        ...(holder === undefined ? {} : { holder }),
        ...(holderAgeMs === undefined ? {} : { holderAgeMs }),
    };
}

async function readSmallErrorBody(
    response: Response,
): Promise<Record<string, unknown> | undefined> {
    if (!response.body || Number(response.headers.get("content-length")) > 512) {
        await response.body?.cancel();

        return undefined;
    }

    try {
        const chunks: Uint8Array[] = [];
        let total = 0;

        for await (const chunk of response.body) {
            total += chunk.byteLength;

            if (total > 512) {
                await response.body.cancel();

                return undefined;
            }

            chunks.push(chunk);
        }

        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

/** Extract allowlisted busy-holder or pre-dispatch rejection fields from a small 409/422 JSON body. */
async function readErrorResponse(response: Response): Promise<CamofoxError> {
    if (response.status === 409) {
        const parsed = await readSmallErrorBody(response);

        return refused(409, parsed ? parseBusyDetail(JSON.stringify(parsed)) : undefined);
    }

    if (response.status === 422) {
        const parsed = await readSmallErrorBody(response);

        if (parsed?.rejected === true && typeof parsed.error === "string") {
            return new CamofoxError(parsed.error.slice(0, 300), 422, undefined, { rejected: true });
        }

        return new CamofoxError(`Camofox request failed (HTTP 422).`, 422);
    }

    await response.body?.cancel();

    return refused(response.status);
}

export function callError(error: unknown, uncertain?: string): CamofoxError {
    if (error instanceof CamofoxError && error.status === 422 && uncertain === "the upload") {
        return new CamofoxError(
            "Uploads must be regular files in this chat's workspace, up to 100 MB total.",
            422,
            undefined,
            { rejected: true },
        );
    }

    if (error instanceof CamofoxError && error.rejected) {
        return error;
    }

    if (error instanceof CamofoxError && [401, 403, 404, 409].includes(error.status)) {
        return error;
    }

    if (uncertain !== undefined) {
        return new CamofoxError(
            `Camofox did not confirm ${uncertain}. Its outcome is unknown: check the page before trying again.`,
        );
    }

    return error instanceof CamofoxError
        ? error
        : new CamofoxError("Camofox did not answer the request.");
}

/** Only the parent worker handshake supplies the address. No redirects, retries, or remote/server-supplied URLs. */
export class CamofoxClient {
    readonly #base: string;
    readonly #key: string;

    constructor(base: string, key: string) {
        const url = new URL(base);

        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || !url.port) {
            throw new CamofoxError("Camofox must run on a loopback port.");
        }

        this.#base = base;
        this.#key = key;
    }

    async call<T>(path: string, options: Call = {}): Promise<T> {
        options.signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(options.timeoutMs ?? 8000);
        const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;

        try {
            const response = await fetch(`${this.#base}${path}`, {
                method: options.method ?? "POST",
                redirect: "error",
                signal,
                headers: {
                    authorization: `Bearer ${this.#key}`,
                    "content-type": "application/json",
                },
                ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
            });

            if (!response.ok) {
                throw await readErrorResponse(response);
            }

            return (await json(response)) as T;
        } catch (error) {
            throw callError(error, options.uncertain);
        }
    }
}
