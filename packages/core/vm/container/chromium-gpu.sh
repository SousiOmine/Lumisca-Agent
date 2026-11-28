# Graphics flags for every Chromium started inside the machine.
#
# Sourced by Debian's /usr/bin/chromium through /etc/chromium.d, so the
# browser the desktop starts and any browser the agent starts by hand run
# with the same answer. Nothing here is a preference: a container has no
# graphics device unless the host passed one through (vm/host-gpu.ts), and
# on a software renderer Chromium BLOCKS WebGL and WebGPU instead of
# running them slowly. A page that needs either then fails at start-up with
# "Failed to initialize browser graphics" — measured on this image: WebGL1
# and WebGL2 "blocklisted", no WebGPU adapter — and the same page works once
# the flags below are present, drawn by ANGLE over SwiftShader.
#
# Keep the render-node test in step with vm/host-gpu.ts and the `--device`
# container-lifecycle.ts passes: the flags and the device must describe the
# same machine, or the browser looks for a GPU the container does not have.

CHROMIUM_FLAGS="${CHROMIUM_FLAGS:-}"

if ls /dev/dri/renderD* >/dev/null 2>&1; then
  # A device was passed through. Chromium picks it; SwiftShader stays
  # allowed as the fallback for a context the device cannot serve.
  CHROMIUM_FLAGS="$CHROMIUM_FLAGS --enable-unsafe-swiftshader"
else
  # No device: force the software path rather than letting Chromium decide
  # it has no renderer at all. WebGPU needs the Vulkan pair as well; without
  # them navigator.gpu.requestAdapter() answers null.
  CHROMIUM_FLAGS="$CHROMIUM_FLAGS --use-gl=angle --use-angle=swiftshader"
  CHROMIUM_FLAGS="$CHROMIUM_FLAGS --enable-unsafe-swiftshader"
  CHROMIUM_FLAGS="$CHROMIUM_FLAGS --enable-unsafe-webgpu"
  CHROMIUM_FLAGS="$CHROMIUM_FLAGS --enable-features=Vulkan"
  CHROMIUM_FLAGS="$CHROMIUM_FLAGS --use-vulkan=swiftshader"
fi

export CHROMIUM_FLAGS
