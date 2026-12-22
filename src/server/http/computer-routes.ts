import type { NadiApp } from "../app.ts";
import type { User } from "../runtime/config.ts";
import { HttpError } from "../runtime/errors.ts";
import type { BindEdit } from "../nadi/computer/computer-binds.ts";
import { PACKAGE_REQUEST_BYTES } from "../nadi/computer/computer-packages.ts";
import { requireOwner } from "../nadi/bots/owner.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

export async function computerRoutes(
    app: NadiApp,
    user: User,
    request: ApiRequest["request"],
    response: ApiRequest["response"],
    action: string | undefined,
): Promise<void> {
    requireOwner(user, "Only the owner can manage the computer.");

    const { computer, config } = app;

    switch (`${request.method} ${action ?? ""}`) {
        case "GET ":
            return json(response, 200, await computer.status());
        case "GET installed-tools":
            return json(response, 200, await computer.installedTools());
        case "GET startup":
            return json(response, 200, { startOnBoot: config.computerStartOnBoot });

        case "PUT startup": {
            const body = await readJson<{ startOnBoot?: unknown } | null>(request, 256);

            return json(response, 200, {
                startOnBoot: config.setComputerStartOnBoot(body?.startOnBoot),
            });
        }

        case "PUT binds":
            return json(response, 200, await computer.saveBinds(await readJson<BindEdit>(request)));

        case "PUT packages": {
            const edit = await readJson<Record<string, unknown>>(request, PACKAGE_REQUEST_BYTES);

            return json(response, 200, computer.savePackages(edit));
        }

        case "POST rebuild": {
            const { revision } = await readJson<{ revision?: unknown }>(request, 256);

            return json(response, 202, computer.requestRebuild(revision));
        }

        case "POST restart":
            return json(response, 202, computer.requestMaintenance("restart"));
        case "POST recreate":
            return json(response, 202, computer.requestMaintenance("recreate"));
        case "DELETE waiting":
            computer.cancelMaintenance();

            return json(response, 200, { ok: true });
        default:
            throw new HttpError(404, "Unknown computer route");
    }
}

export async function desktopRoutes(
    app: NadiApp,
    user: User,
    request: ApiRequest["request"],
    response: ApiRequest["response"],
    action: string | undefined,
): Promise<void> {
    requireOwner(user, "Only the owner can see or use the desktop.");

    if (request.method === "GET" && action === undefined) {
        return json(
            response,
            200,
            await app.computer.use("the desktop", () => app.desktop.view(user)),
        );
    }

    if (request.method !== "POST") {
        throw new HttpError(404, "Unknown desktop route");
    }

    const body = await readJson<Record<string, unknown>>(request);

    return app.computer.use("the desktop", async () => {
        if (action === "teach") {
            await app.desktop.teach(user, body);

            return json(response, 200, { ok: true });
        }

        if (action === "learned") {
            return json(response, 200, await app.desktop.learned(user, body.save === true));
        }

        if (action === "input") {
            return json(response, 200, { ok: true, ...(await app.desktop.act(user, body)) });
        }

        throw new HttpError(404, "Unknown desktop route");
    });
}
