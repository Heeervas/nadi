import {
    arr,
    bool,
    compile,
    int,
    lit,
    nullable,
    num,
    obj,
    type Static,
    str,
    union,
} from "@earendil-works/pi-schema";

export const APP_WATCHDOG_MS = 120_000;
export const APP_STATUS_MS = 10_000;
export const APP_FIRST_PORT = 12100;
const APP_LAST_PORT = 12109;
const APP_PORT_COUNT = APP_LAST_PORT - APP_FIRST_PORT + 1;

export const APP_RUNTIME = ["/usr/bin/python3", "-BI", "/opt/nadi/app-home/app_runtime.py"];
const APP_PORT = int({ minimum: APP_FIRST_PORT, maximum: APP_LAST_PORT });
const APP_SLOT = obj({
    port: APP_PORT,
    status: union([lit("open"), lit("closed")]),
    registered: bool(),
    enrolled: bool(),
    title: str(),
    project: nullable(str()),
    purpose: nullable(str()),
    lifecycle: nullable(str()),
    deadline: nullable(num()),
    dataPath: nullable(str()),
    routes: arr(str(), { maxItems: 24 }),
    internalUrl: str(),
});
const APP_STATUS = compile(
    obj({ ports: arr(APP_SLOT, { minItems: APP_PORT_COUNT, maxItems: APP_PORT_COUNT }) }),
);

export type ComputerAppSlot = Static<typeof APP_SLOT>;
export type ComputerAppsState =
    "unconfigured" | "stopped" | "detached" | "image-outdated" | "ready";
export type ComputerAppsSnapshot = {
    state: ComputerAppsState;
    appNetwork?: string;
    checkedAt: number;
    ports: ComputerAppSlot[];
};

export type ComputerAppsBridge = {
    appsSnapshot: (options?: { fresh?: boolean }) => Promise<ComputerAppsSnapshot>;
    restartApp: (port: number) => Promise<ComputerAppsSnapshot>;
    startApps?: () => Promise<void>;
};

export class ComputerAppError extends Error {
    readonly code: "invalid-port" | "unavailable" | "not-enrolled" | "failed";

    constructor(code: ComputerAppError["code"], message: string) {
        super(message);
        this.code = code;
    }
}

export const isComputerAppPort = compile(APP_PORT).check;

function appInternalUrl(port: number): string {
    return `http://nadi-computer:${port}/`;
}

export function emptyAppSlots(): ComputerAppSlot[] {
    return Array.from({ length: APP_PORT_COUNT }, (_, index) => {
        const port = APP_FIRST_PORT + index;

        return {
            port,
            status: "closed",
            registered: false,
            enrolled: false,
            title: `Service on ${port}`,
            project: null,
            purpose: null,
            lifecycle: null,
            deadline: null,
            dataPath: null,
            routes: [],
            internalUrl: appInternalUrl(port),
        };
    });
}

export function readAppPorts(stdout: string): ComputerAppSlot[] {
    const result: unknown = JSON.parse(stdout);

    if (
        !APP_STATUS.check(result) ||
        !result.ports.every(
            ({ port, internalUrl }, index) =>
                port === APP_FIRST_PORT + index && internalUrl === appInternalUrl(port),
        )
    ) {
        throw new Error("The Computer returned invalid app status.");
    }

    return result.ports;
}
