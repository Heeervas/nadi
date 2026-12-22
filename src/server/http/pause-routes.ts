/** The owner's Stop all (`pause-all.ts`): `POST /api/system/stop-all` and `POST /api/system/resume-all`. */
import { HttpError } from "../runtime/errors.ts";
import { type ApiRequest, json } from "./io.ts";

export async function pauseRoutes(
    { app, response, user }: ApiRequest,
    parts: string[],
    method: string,
) {
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can stop or resume everything.");
    }

    if (method === "POST" && parts.length === 2 && parts[1] === "stop-all") {
        return json(response, 200, await app.pauseAll.stopAll(user));
    }

    if (method === "POST" && parts.length === 2 && parts[1] === "resume-all") {
        return json(response, 200, app.pauseAll.resumeAll());
    }

    throw new HttpError(404, "Unknown API route");
}
