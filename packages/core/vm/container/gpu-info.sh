#!/bin/sh
# What this machine can draw with, in one call.
#
# A machine usually has no graphics device: a display server and the CPU
# are all it has, and every renderer in it is a software one. That is not a
# fault, but an application that wants a GPU context shows a blank window
# instead of saying so, and the agent that opened it cannot tell the two
# apart from a screenshot. This prints the evidence: which devices exist,
# which GL and Vulkan renderers answer, and the flags the machine's
# Chromium runs with. The desktop-apps skill tells the agent to run it
# before spending turns on a window that draws nothing.
set -u

echo "== DRM devices =="
if [ -d /dev/dri ] && ls /dev/dri >/dev/null 2>&1; then
  for device in /dev/dri/*; do
    node=$(basename "$device")
    driver=$(readlink -f "/sys/class/drm/$node/device/driver" 2>/dev/null)
    printf '%s driver=%s\n' "$device" "$(basename "${driver:-unknown}")"
  done
else
  echo "none: no GPU was passed to this machine"
fi

echo "== GL =="
if command -v glxinfo >/dev/null 2>&1; then
  glxinfo -B 2>&1 | grep -E '^(direct rendering|OpenGL renderer|OpenGL version|Accelerated)' || echo "glxinfo could not reach the screen"
else
  echo "glxinfo is not installed"
fi

echo "== Vulkan =="
if command -v vulkaninfo >/dev/null 2>&1; then
  vulkaninfo --summary 2>&1 | grep -E 'driverName|deviceName|deviceType' | head -6 || echo "vulkaninfo found no device"
else
  echo "vulkaninfo is not installed"
fi

echo "== Chromium flags =="
CHROMIUM_FLAGS=""
# The same file Chromium sources, so the answer is the flags a browser here
# really gets rather than a second copy of them.
. /etc/chromium.d/50-lumisca-gpu 2>/dev/null || true
printf '%s\n' "${CHROMIUM_FLAGS:-}"
