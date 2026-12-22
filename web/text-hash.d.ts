// Types for web/text-hash.js, which the server imports to check what a tab has (src/server/sessions/room.ts).
export declare function fingerprint(text: string): string;
export declare function contentHash(entry: object): string;
export declare function prefixKey(
    order: readonly number[],
    from: number,
    count: number,
    entryAt: (index: number) => object | undefined,
): string | undefined;
