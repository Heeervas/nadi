/**
 * A short fingerprint of a string, the same in the browser and on the server (which imports this file). It names what
 * a tab already has (`have` in `web/sessions/stream/store.js`, `Room.push`): equal fingerprints say the server's copy is the tab's.
 * 53 bits of cyrb53, as base 36: not for secrets, only to tell copies apart. Not named fingerprint.js: tracker
 * blockers stop a file of that name, and with it the whole app (pi-pocket #249).
 */
export function fingerprint(text) {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;

    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);

        a = Math.imul(a ^ code, 2654435761);
        b = Math.imul(b ^ code, 1597334677);
    }

    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);

    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** Each entry's content fingerprint, worked out once: an entry is never changed in place (a new one replaces it). */
const contents = new WeakMap();

/** The fingerprint of an entry as it is held: its JSON, which reads the same before it is sent and after it came. */
export function contentHash(entry) {
    let hash = contents.get(entry);

    if (hash === undefined) {
        hash = fingerprint(JSON.stringify(entry));
        contents.set(entry, hash);
    }

    return hash;
}

/**
 * Names the first `count` of an order by what it holds (protocol 7): the ids, and from `from` on each entry's content
 * too, so an entry another run, an edit, or a restored backup put under the same id gives another key. `entryAt(index)`
 * gives the entry there. Undefined when one is missing or still light (`partial`): nothing can vouch for it.
 */
export function prefixKey(order, from, count, entryAt) {
    const parts = [];

    for (let index = 0; index < count; index++) {
        const entry = index < from ? undefined : entryAt(index);

        if (index >= from && (entry == null || entry.partial)) {
            return undefined;
        }

        parts.push(index < from ? `${order[index]}` : `${order[index]}:${contentHash(entry)}`);
    }

    return fingerprint(parts.join(","));
}
