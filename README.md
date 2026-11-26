# CarveForge

**Open-Source Universal CNC Studio — Native 16/32-bit Depth-Map Relief, Direct 2.5D/3D SVG Carving, CAM, 3D Material Removal Simulation & Plug-and-Play Machine Control**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

CarveForge is a cross-platform, local-first CNC software suite designed to bridge hobbyist routers and pro shop machines with one unified, zero-subscription workflow. It pairs naturally with parametric CAD tools like **SolidCraft**, FreeCAD, and Blender (STL import) while delivering **native heightfield relief carving** and **direct 2.5D/3D SVG carving** without slow STL mesh conversion.

---

## Key Features

- **Native 32-bit Float Heightfield Relief Studio**
  - Direct **16-bit & 8-bit PNG / JPEG / TIFF** depth-map import (zero terracing) + **STL** import (great for SolidCraft exports!).
  - Non-destructive layer stack (`Merge High`, `Merge Low`, `Add`, `Subtract`, `Multiply`), Z-height/depth scaling, invert, black-point zero-plane clipping, edge-preserving de-terracing smoothing, and dish/dome/vignette edge fading.
- **Direct 2.5D & 3D SVG Carving + Sign Studio**
  - Dedicated Sign & Vector Text Studio modal + drag-and-drop SVG import with hole-aware profile offsetting, flat pocketing, true variable-depth V-Carving, and 3D relief puffing (`Dome`, `Chisel`, `Flat`, `V-Cut`).
- **Collision-Checked Morphological Drop-Cutter CAM Engine**
  - Exact Minkowski drop-cutter toolpathing for **Flat Endmills, Ball Nose, Tapered Ball Nose, Bull Nose, and V-Bits** with conservative wall-safe sampling and uncapped cutter kernels.
  - Multi-stage operations: **3D Z-Level Roughing** (surface-checked 15° ramp entry), **Grain-Aligned Finishing**, optional **Rest Machining** (sweeping actual roughing moves), and **2.5D Perimeter Cutout** with configurable holding tabs.
  - Exact recursive 3D Ramer-Douglas-Peucker simplification (strict `<= 0.015 mm` curve tolerance).
- **Real-Time 3D Material Removal Simulation & Pre-Flight Safety Gate**
  - Material PBR shaders (Walnut, Hard Maple, Cherry, 6061 Aluminum, Brass, Acrylic), Sculpt Clay, Elevation Heatmap, Accuracy Check, and Sanding Map.
  - Automated Pre-Flight checks for machine travel bounds, **3D segment-vs-AABB Clamp Keep-Out collisions**, V-bit validation, flute-depth safety, and board base margin.
- **Universal Machine Control & Software CNC Emulator (`cnc-daemon` + `cnc-virtual-machine`)**
  - **Direct Control (`cnc-daemon`):** Dedicated Rust OS-thread streaming for GRBL, grblHAL, and FluidNC over USB Serial or TCP, featuring real `WCO` work-coordinate parsing, real-time feed/spindle overrides (`0x90–0x9D`), real hardware Z-probe sequence (`G91 G38.2 → G10 L20 P1 Z0 → Retract +5mm`), strict CORS allowlist, and mandatory `X-CarveForge-Token` authentication.
  - **Software CNC Hardware-in-the-Loop Emulator (`cnc-virtual-machine`):** Standalone GRBL 1.1h TCP firmware simulator (`tcp://127.0.0.1:7411`) for safe end-to-end testing without physical hardware.
  - **Universal Post-Processors:** Clean, unit-tested G-code export + Job Setup Sheets for **GRBL / grblHAL / FluidNC, LinuxCNC, Mach3/Mach4, Masso G3, Centroid Acorn, and Haas/Fanuc**.

---

## Architecture

```text
carveforge/
├── crates/
│   ├── cnc-core/            # Stock, Tools, Materials, Machine Profiles, Feeds/Speeds Physics
│   ├── cnc-relief/          # 32-bit float heightfield engine, 16-bit PNG loader, non-destructive layers
│   ├── cnc-cam/             # Morphological drop-cutter, surface-checked roughing, finishing, rest, 3D preflight
│   ├── cnc-post/            # Universal G-code post-processors (RDP, RPM clamping, comment sanitization)
│   ├── cnc-daemon/          # Native Rust USB Serial / TCP GRBL bridge + authenticated HTTP/WS server (:7410)
│   └── cnc-virtual-machine/ # Standalone GRBL 1.1h Software CNC TCP firmware emulator (:7411)
└── apps/
    └── ui/                  # Cross-platform TypeScript + React + Three.js 3D Web/Desktop UI + Vitest CAM suite
```

---

## Quick Start

### Prerequisites
- **Node.js 20+** and **npm** (for the Web UI & Vitest CAM test suite)
- **Rust 1.80+** / Cargo (for the native daemon & Software CNC emulator)
- **Linux only:** install `libudev-dev` and `pkg-config` before building `cnc-daemon` (`sudo apt install libudev-dev pkg-config`) for USB serial enumeration.

### 1. Run the Web UI & CAM Tests
```bash
cd apps/ui
npm install
npm test        # Runs the automated Vitest browser CAM & safety test suite
npm run dev     # Launches UI at http://localhost:5173
```

### 2. Run the Native Rust Engine, Daemon & Software CNC Emulator
```bash
# Run all Rust unit tests across all 6 crates
cargo test --workspace

# (Optional) Launch the standalone GRBL 1.1h Software CNC emulator on tcp://127.0.0.1:7411
cargo run -p cnc-virtual-machine

# Launch the native hardware bridge daemon on http://127.0.0.1:7410
cargo run --release -p cnc-daemon
```

> **Security Note:** `cnc-daemon` binds to `127.0.0.1` by default, enforces an explicit CORS origin allowlist, and requires the `X-CarveForge-Token` header (`carveforge-local-session` locally, or set `CARVEFORGE_TOKEN=<secret>`). If you expose the daemon on your LAN via `CARVEFORGE_HOST=0.0.0.0`, setting a custom `CARVEFORGE_TOKEN` is mandatory (the daemon refuses to start without it).

---

## License

Released under the [MIT License](LICENSE).
