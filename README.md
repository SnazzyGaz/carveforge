# CarveForge

**Open-Source Universal CNC Studio — Native 16/32-bit Depth-Map Relief, Direct 2.5D/3D SVG Carving, CAM, 3D Material Removal Simulation & Plug-and-Play Machine Control**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

CarveForge is a cross-platform, local-first CNC software suite designed to bridge hobbyist routers and shop machines with one unified, zero-subscription workflow. It pairs naturally with parametric CAD tools like **SolidCraft**, FreeCAD, and Blender (STL import) while delivering **native heightfield relief carving** and **direct 2.5D/3D SVG carving** without slow STL mesh conversion.

---

## Key Features

- **Native 32-bit Float Heightfield Relief Studio**
  - Direct **16-bit & 8-bit PNG / JPEG / TIFF** depth-map import (zero terracing) + **STL** import (great for SolidCraft exports).
  - Non-destructive layer stack (`Merge High`, `Merge Low`, `Add`, `Subtract`, `Multiply`), Z-height/depth scaling, invert, black-point zero-plane clipping, edge-preserving de-terracing smoothing, and dish/dome/vignette edge fading.
- **Direct 2.5D & 3D SVG Carving + Sign Studio**
  - Dedicated Sign & Vector Text Studio modal + drag-and-drop SVG import with hole-aware profile offsetting (circular-arc convex corner joins to preserve sharp star/letter tips), flat pocketing, variable-depth V-Carving, and 3D relief puffing (`Dome`, `Chisel`, `Flat`, `V-Cut`).
- **Discrete Heightfield Drop-Cutter CAM Engine**
  - Morphological drop-cutter toolpathing for **Flat Endmills, Ball Nose, Tapered Ball Nose, Bull Nose, and V-Bits** with conservative 4-cell max wall sampling and uncapped cutter kernels.
  - Multi-stage operations: **3D Z-Level Roughing** (clear-span 15° ramp entries and step-safe row moves), **Grain-Aligned Finishing**, optional **Rest Machining** (sweeping actual roughing moves), and **2.5D Perimeter Cutout** with configurable holding tabs.
  - Recursive 3D Ramer-Douglas-Peucker simplification within `0.015 mm` chord tolerance.
- **Real-Time 3D Material Removal Simulation & Pre-Flight Safety Gate**
  - Material PBR shaders (Walnut, Hard Maple, Cherry, 6061 Aluminum, Brass, Acrylic), Sculpt Clay, Elevation Heatmap, Accuracy Check, and Sanding Map.
  - Automated Pre-Flight checks for machine travel bounds, **3D segment-vs-AABB Clamp Keep-Out collisions**, V-bit validation, flute-depth safety, and board base margin.
- **Universal Machine Control & Software CNC Emulator (`cnc-daemon` + `cnc-virtual-machine`)**
  - **Direct Control (`cnc-daemon`):** Dedicated Rust OS-thread streaming for GRBL, grblHAL, and FluidNC over USB Serial or TCP, featuring `WCO` work-coordinate parsing, real-time feed/spindle overrides (`0x90–0x9D`), configurable touch-plate Z-probing (`G91 G38.2 → G10 L20 P1 Z<plate> → Retract +5mm`), origin-aware dry-run perimeter tracing, origin checks on HTTP + WebSocket handshakes, and token authentication.
  - **Software CNC Hardware-in-the-Loop Emulator (`cnc-virtual-machine`):** Standalone GRBL 1.1h TCP firmware simulator (`tcp://127.0.0.1:7411`) for end-to-end testing without physical hardware: timed motion through a 15-block planner, `Run`/`Jog`/`Hold` states, `M0` pauses, feed hold, overrides, GRBL error/alarm codes (including critical limit alarms). Set `CARVEFORGE_VIRTUAL_CNC_SPEEDUP=20` to run motion 20× faster in tests.
  - **Universal Post-Processors:** Unit-tested G-code export + Job Setup Sheets for **GRBL / grblHAL / FluidNC, LinuxCNC, Mach3/Mach4, Masso G3, Centroid Acorn, and Haas/Fanuc**.

---

## Architecture

```text
carveforge/
├── crates/
│   ├── cnc-core/            # Stock, Tools, Materials, Machine Profiles, Feeds/Speeds Physics
│   ├── cnc-relief/          # 32-bit float heightfield engine, 16-bit PNG loader, non-destructive layers
│   ├── cnc-cam/             # Discrete drop-cutter, step-safe roughing, finishing, rest, 3D preflight
│   ├── cnc-post/            # Universal G-code post-processors (RDP, RPM clamping, comment sanitization)
│   ├── cnc-verify/          # Independent checker: simulates the posted G-code against the design (the Start gate)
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

### 1-Click Launch on Windows (Easiest for First-Time Testers)
After installing **Node.js 20+** and **Rust**, simply double-click **`Start-CarveForge.bat`** in the repository root. It automatically installs UI packages on first run, starts the Software CNC emulator (`:7411`), starts the safety-checked hardware daemon (`:7410`), starts the Studio UI (`:5173`), and opens `http://localhost:5173/` in your browser.

To practice with zero physical hardware plugged in, open **Tab 4 (Export & Run)**, pick **`TCP-GRBL://127.0.0.1:7411`**, and click **Connect**.

### 1. Run the Web UI & CAM Tests
```bash
cd apps/ui
npm install
npm test        # Runs the automated Vitest browser CAM & safety test suite
npm run dev     # Launches UI at http://localhost:5173
```

### 2. Run the Native Rust Engine, Daemon & Software CNC Emulator
```bash
# Run all Rust unit tests across all 7 crates
cargo test --workspace

# (Optional) Launch the standalone GRBL 1.1h Software CNC emulator on tcp://127.0.0.1:7411
cargo run -p cnc-virtual-machine
# ...or with motion 20x faster for quick end-to-end testing
CARVEFORGE_VIRTUAL_CNC_SPEEDUP=20 cargo run -p cnc-virtual-machine

# Launch the native hardware bridge daemon on http://127.0.0.1:7410
cargo run --release -p cnc-daemon
```

> **Security & LAN / Tablet Mode:** `cnc-daemon` binds to `127.0.0.1` by default, checks `Origin` headers on **both** HTTP API and WebSocket (`/ws/machine`) handshakes, and requires `X-CarveForge-Token`. To control a shop PC from a LAN tablet, launch with `CARVEFORGE_HOST=0.0.0.0 CARVEFORGE_TOKEN=<your-secret>` (and optional comma-separated `CARVEFORGE_ALLOWED_ORIGINS`), then open `http://<pc-lan-ip>:5173/?token=<your-secret>` on the tablet.
>
> **The Start gate:** before any job streams to a controller, the UI sends the exact G-code plus the design (relief surface, SVG shapes and depths, tools, clamps) to `cnc-verify` through the daemon (`POST /api/verify`). It re-parses the G-code, models every bit (flutes and shank), and simulates material removal along every move. The daemon only streams a file whose SHA-256 matches one that passed. Anything else needs the typed override `RUN UNVERIFIED`, which is logged. Exported G-code is checked the same way when the daemon is running.
>
> What "pass" means: no cut more than 0.02 mm below the design (0.05 mm sideways at walls, plus half the design grid), no rapid into material, no cutting deeper than the flutes, no clamp hits, and no moves it can't verify. Leftover material (areas a bit can't reach) is reported but does not fail a job.
>
> **Golden corpus:** `cd apps/ui && npm run verify:corpus` builds `cnc-verify` and grades all 30 test cases (letters with holes, stars, open strokes, V-carves, pockets, profiles, reliefs with steep walls, rest machining with clear floor, 1024px detail grid, wide artwork letterboxing, 5 end-to-end Start-gate packages, and clamp/perimeter failure cases) against exact design geometry. Add a case for every bug you find.
>
> **Streaming:** jobs use GRBL character counting (128-byte RX buffer, as in grbl's `stream.py`). If GRBL rejects a line mid-job, the daemon stops sending and feed-holds, because later lines are already buffered.
>
> **Shop Safety Reminder:** As with any CAM software, always verify your toolpaths in preview and run an air-cut above your stock with your hand near the physical E-STOP before cutting real material.

---

## License

Released under the [MIT License](LICENSE).
