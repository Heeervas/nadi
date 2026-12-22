type Runtime =
    { kind: "native"; dir: string } | { kind: "docker"; image: string; cacheDir: string };
export function findWebKitRuntime(env?: NodeJS.ProcessEnv): Runtime | null;
export function runWebKitScript(
    runtime: Runtime,
    scriptSource: string,
    env?: Record<string, string>,
): Promise<unknown>;
