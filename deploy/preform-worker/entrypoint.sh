#!/usr/bin/env bash
set -euo pipefail

# Preserve the official Formlabs image's virtual-display setup before replacing
# its entrypoint with supervision of PreFormServer and the authenticated worker.
export DISPLAY=:99
# A container restart preserves /tmp even though its old Xvfb process is gone.
# Remove only this container's fixed display lock/socket before starting it.
rm -f -- /tmp/.X99-lock /tmp/.X11-unix/X99
# The upstream script waits forever when Xvfb fails. Fail startup instead so the
# platform can replace an unhealthy container.
timeout 30s /opt/setup-virtual-xorg-display.sh >/dev/null
exec node /app/deploy/preform-worker/supervisor.js
