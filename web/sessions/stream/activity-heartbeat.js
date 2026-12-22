/** Count input, never a timer or a stream reconnect, as activity in the current chat. */
export function startActivityHeartbeat(send) {
    let next = 0;

    const ping = () => {
        const now = Date.now();

        if (document.visibilityState === "visible" && now >= next && send() !== false) {
            next = now + 2 * 60_000;
        }
    };

    for (const event of ["pointerdown", "keydown", "touchstart"]) {
        window.addEventListener(event, ping, { passive: true });
    }

    window.addEventListener("nadi:stream-hello", () => {
        next = 0;
    });
}
