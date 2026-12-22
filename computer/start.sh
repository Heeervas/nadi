#!/bin/sh
# Desktop bootstrap can run before the container gets the canonical name. Stay off the mounted
# home, Brew prefix and host folders, including implicit X11/session-bus files.
set -eu
cd /
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export DISPLAY="${DISPLAY:-:100}"
runtime=/tmp/nadi
export HOME="$runtime/desktop-home"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_CACHE_HOME="$HOME/.cache"
export XDG_RUNTIME_DIR="$runtime/runtime"
mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
# The display, started again from here when it stops (below). /tmp survives `docker restart`, and a display that stopped
# hard leaves its lock and socket: Xvfb would refuse to start, and a program would find the socket and fail on it.
display() {
    rm -f /tmp/.X100-lock /tmp/.X11-unix/X100
    Xvfb :100 -screen 0 1280x800x24 -nolisten tcp >>"$runtime/xvfb.log" 2>&1 &
    xvfb=$!

    i=0
    while [ ! -S /tmp/.X11-unix/X100 ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
}

# Fluxbox writes back to its own disposable home, not the mounted data.
desktop() {
    mkdir -p "$runtime/fluxbox/.fluxbox"
    cp /etc/nadi/fluxbox/init "$runtime/fluxbox/.fluxbox/init"
    HOME="$runtime/fluxbox" fluxbox -rc "$runtime/fluxbox/.fluxbox/init" >>"$runtime/fluxbox.log" 2>&1 &
    fluxbox=$!
}

a11y() {
    atspi=""
    for bin in /usr/libexec/at-spi-bus-launcher /usr/lib/at-spi2-core/at-spi-bus-launcher; do
        if [ -x "$bin" ]; then
            "$bin" --launch-immediately >>"$runtime/atspi.log" 2>&1 &
            atspi=$!
            return 0
        fi
    done
}

: >"$runtime/xvfb.log"
: >"$runtime/fluxbox.log"
: >"$runtime/atspi.log"
display

# Chromium and accessible GUI apps share one session bus and AT-SPI2 environment via this file.
eval "$(dbus-launch --sh-syntax)"
export ACCESSIBILITY_ENABLED=1 GTK_MODULES=gail:atk-bridge QT_ACCESSIBILITY=1 NO_AT_BRIDGE=0
cat >"$runtime/dbus-session" <<EOF
export DBUS_SESSION_BUS_ADDRESS='$DBUS_SESSION_BUS_ADDRESS'
export ACCESSIBILITY_ENABLED=1
export GTK_MODULES=gail:atk-bridge
export QT_ACCESSIBILITY=1
export NO_AT_BRIDGE=0
EOF

a11y
desktop

# A container whose display died still shows as running, and every desktop and browser action would fail on it until
# someone restarted the computer: the display and the desktop come back by themselves instead, within a few seconds.
# The browser went with the display; Nadi starts it again when a bot or the owner next needs it.
# Running, not gone or a zombie not yet reaped (`kill -0` takes a zombie for running).
alive() {
    [ -r "/proc/$1/stat" ] && [ "$(cut -d' ' -f3 "/proc/$1/stat")" != Z ]
}

while sleep 2; do
    if ! alive "$xvfb"; then
        echo "Nadi: the display stopped; starting it again" >>"$runtime/xvfb.log"
        kill "$fluxbox" 2>/dev/null || true
        [ -n "$atspi" ] && kill "$atspi" 2>/dev/null || true
        display
        a11y
        desktop
    elif ! alive "$fluxbox"; then
        echo "Nadi: the desktop stopped; starting it again" >>"$runtime/fluxbox.log"
        desktop
    elif [ -n "$atspi" ] && ! alive "$atspi"; then
        echo "Nadi: the accessibility bus stopped; starting it again" >>"$runtime/atspi.log"
        a11y
    fi
done
