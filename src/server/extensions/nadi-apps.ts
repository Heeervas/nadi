/** Apps: see the Computer's app ports and restart enrolled apps. */
import { defineDoc } from "@earendil-works/pi-durable";
import type { ExtensionWeb, NadiHost } from "../extension-runtime/host.ts";
import { ComputerAppError, isComputerAppPort } from "../nadi/computer/computer.ts";

export const Settings = defineDoc<{ publicHost: string }>({
    kind: "x.nadi-apps.settings",
    version: 1,
    scope: "session",
    initial: () => ({ publicHost: "" }),
    checkpointWhen: () => true,
});
const HOSTNAME =
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const RESTART_STATUS = { "invalid-port": 400, "not-enrolled": 409, unavailable: 503, failed: 500 };

export default function createNadiApps(host: NadiHost, web?: ExtensionWeb) {
    const apps = host.computerApps;

    if (!web || typeof apps?.appsSnapshot !== "function" || typeof apps.restartApp !== "function") {
        return;
    }

    // Owner-only: the client and the routes all use the default access.
    web.client("nadi-apps");

    const startApps = apps.startApps;

    if (typeof startApps === "function") {
        web.route("POST", "start", async () => {
            await startApps();

            return { ok: true };
        });
    }

    web.route("GET", "status", async ({ query, snapshot, context }) => ({
        canStart: typeof startApps === "function",
        snapshot: await apps.appsSnapshot({ fresh: query.get("fresh") === "1" }),
        settings: (await snapshot(Settings, context)) ?? { publicHost: "" },
    }));

    web.route("POST", "restart", async ({ body }) => {
        const { port } = body;

        if (!isComputerAppPort(port)) {
            throw web.error(400, "Choose an app port from 12100 to 12109.");
        }

        try {
            return { snapshot: await apps.restartApp(port) };
        } catch (error) {
            if (error instanceof ComputerAppError) {
                throw web.error(RESTART_STATUS[error.code], error.message);
            }

            throw error;
        }
    });

    web.route("PUT", "settings", async ({ body, commit }) => {
        const { publicHost } = body;

        if (
            typeof publicHost !== "string" ||
            publicHost.length > 253 ||
            (publicHost !== "" && (publicHost.trim() !== publicHost || !HOSTNAME.test(publicHost)))
        ) {
            throw web.error(
                400,
                "Enter a hostname without a scheme, port, or path, or leave it empty.",
            );
        }

        await commit(async (tx) => {
            (await tx.doc(Settings)).publicHost = publicHost;
        });

        return { settings: { publicHost } };
    });
}
