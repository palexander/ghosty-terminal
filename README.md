<p align="center">
  <img src="assets/icon.png" alt="Ghosty Terminal" width="96" height="96" />
</p>

<h1 align="center">Ghosty Terminal</h1>

<p align="center">
  <strong>GPU-accelerated Ghostty terminal plugin for <a href="https://paseo.sh">Paseo</a></strong><br />
  Powered by <code>ghostty-webgpu</code> (<code>libghostty-vt</code> WASM) + <code>node-pty</code> · WebGPU / WebGL2 / Canvas 2D · Font Ligatures · Kitty Graphics · MCP Agent Tools
</p>

<p align="center">
  <img src="assets/screenshot-terminal.png" alt="Ghosty Terminal running in WebGPU mode with ligatures, TrueColor spectrum, and clickable file links" width="100%" />
</p>

---

## Highlights

- **WebGPU & WebGL2 GPU renderer (`ghostty-webgpu`):** Uses real `libghostty-vt` compiled to WebAssembly with automatic fallback (`WebGPU -> WebGL2 -> Canvas 2D SIMD`). All WASM binaries are embedded at install time — **zero external network fetches** and **~51 ms cold mount**.
- **23×–94× faster than xterm.js:** Sustained **116–133 MB/s** stream throughput, **54 ms** for 1,000 full-screen TUI redraws, and **33 ms** for 50,000-line scrollback replay.
- **OpenType ligatures, Nerd Fonts & live typography:** Auto-detects installed monospace and Nerd Fonts on host and client, pairs any coding font with an automatic Nerd Font icon fallback + emoji stack, and updates font family, size (`10–24 px`), line height (`1.0–1.5`), and ligatures live without restarting the shell.
- **Kitty Graphics Protocol:** Client-side APC (`\x1b_G...\x1b\\`) support for `a=q` queries, chunked PNG/RGB/RGBA uploads (`a=t`, `a=T`), placements (`a=p`), deletion (`a=d`), and scrollback-anchored rendering.
- **Regex find & clickable file links:** `Ctrl/Cmd+F` search with case-sensitive and regex toggles across viewport and scrollback; `Ctrl/Cmd+Click` opens URLs or resolves printed paths (`file.ts:42:5`) against live OSC 7 working directories (`Shift`/`Alt+Click` opens beside).
- **Live Paseo Dark & Light theme sync:** Updates terminal colors immediately when Paseo's theme changes without dropping the PTY or scrollback.
- **Agent-driveable via MCP + composer integration:** Injects five `ghostty_*` MCP tools into interactive Paseo agents, adds **Ghostty Terminal** to the composer attachment picker, and adds **Insert Ghostty terminal output** to the agent Command Center.
- **Native Paseo notifications, sidebar badges & clean lifecycle:** Parses OSC `0`/`2` titles, OSC `7` cwd, OSC `9`/`99`/`777` alerts, and OSC `133` prompt marks; displays live running badges in the workspace sidebar; kills PTYs immediately when tabs close or workspaces archive.

---

## Screenshots

### Inline Kitty Graphics & Regex Find

<img src="assets/screenshot-find-kitty.png" alt="Inline PNG rendered via Kitty Graphics Protocol alongside regex find highlights" width="100%" />

### Live Paseo Dark & Light Theme Sync

<img src="assets/screenshot-themes.png" alt="Side-by-side comparison of Ghosty Terminal in Paseo Dark and Paseo Light themes" width="100%" />

---

## Benchmarks

Head-to-head in headless Chrome 152 (Windows 11 x64, Intel Xe-3LPG, Bun 1.4.5, identical 960×540 viewport), comparing `ghostty-webgpu 0.3.37` against `ghostty-web 0.4.0` (Canvas 2D) and `@xterm/xterm 6.0.0 + @xterm/addon-webgl 0.19.0` (Paseo built-in):

<img src="assets/screenshot-benchmarks.png" alt="Real-browser benchmark comparison chart" width="100%" />

| Benchmark | Ghosty (`WebGPU`) | Ghosty (`WebGL2`) | `ghostty-web` 0.4.0 | `xterm.js` 6.0 + WebGL2 | Speedup vs xterm.js |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Plain ASCII Stream (5 MB)** | **116.4 MB/s** | **133.5 MB/s** | 40.4 MB/s | 5.0 MB/s | **23.3× – 26.7×** |
| **24-bit TrueColor SGR (5 MB)** | **87.3 MB/s** | **108.2 MB/s** | 31.2 MB/s | 6.2 MB/s | **14.1× – 17.5×** |
| **1,000 Full-Screen TUI Redraws** | **54 ms** | **49 ms** | 173 ms | 5,074 ms | **94× – 104×** |
| **50,000-Line Scrollback Replay** | **33 ms** | **33 ms** | 150 ms | 1,209 ms | **36.6×** |
| **Cold Mount** | **51.3 ms** | **35.3 ms** | — | 51.8 ms | Parity |

---

## Installation

### From GitHub (recommended)

```bash
paseo plugin install https://github.com/palexander/ghosty-terminal.git --ref paul/macos-linux-compat
```

### Local development install

```bash
git clone --branch paul/macos-linux-compat https://github.com/palexander/ghosty-terminal.git
cd ghosty-terminal
npm install
paseo plugin install ./
```

Reload after local edits:

```bash
paseo plugin reload paseo-ghostty-terminal
```

> **Requirements:** Paseo 0.19.0 or later on both the app and the daemon.

### What installation runs

Paseo runs the four commands in `paseo-plugin.json` `build`:

1. `npm ci --omit=dev --ignore-scripts` installs the locked runtime dependencies (`ghostty-webgpu`, `node-pty`) without lifecycle scripts.
2. `npm rebuild node-pty` runs only `node-pty`'s own scripts. They select the prebuilt binary on Windows and macOS (and copy `conpty.dll` on Windows), or compile it on Linux. Linux needs Python 3, `make`, and a C++ compiler.
3. `node scripts/prepare-pty.mjs` records the Node executable used for installation and restores execute permission on the macOS PTY helper. Electron builds of Paseo try that Node executable first. If it cannot load the native PTY module, Ghosty tries the Node executable on the daemon’s PATH.
4. `node scripts/embed-wasm.mjs` copies the `ghostty-webgpu` WebAssembly files into `client/ghostty-wasm-assets.ts` and guards the package's `import.meta.url` lookups, because Paseo bundles client code as CommonJS.

---

## Agent Tools (MCP)

When **Allow agents to control Ghostty terminals** is enabled in **Settings -> Terminal** (on by default), interactive Paseo agents automatically receive five tools via the `agent.open.before` hook:

| Tool | Description |
| --- | --- |
| `ghostty_list_terminals` | List active Ghostty terminals in the current workspace (or `all: true` across all workspaces) with dynamic title, cwd, shell, busy state, and dimensions. |
| `ghostty_create_terminal` | Start a new Ghostty terminal in the workspace with optional `name`, `cwd`, `command`, `args`, `initialInput`, `cols`, and `rows`. |
| `ghostty_send_keys` | Send text or key tokens (`Enter`, `C-c`, `C-d`, `Tab`, `S-Tab`, `Escape`, arrows, `F1`–`F12`, or `literal: true`) to a session. |
| `ghostty_capture_terminal` | Capture the latest output lines (`lines`, `stripAnsi` default `true`) from a session's ring buffer. |
| `ghostty_kill_terminal` | Terminate a Ghostty session and its underlying shell process. |

Users can also attach terminal output manually via the composer **+** menu (**Ghostty Terminal**) or **Ctrl+K -> Insert Ghostty terminal output**.

---

## Image paste and file drop

Paste an image from the clipboard, or drag files onto the terminal, and the plugin uploads them to the daemon host and types their absolute paths at the prompt. Agent CLIs such as Claude Code and Codex read the file from that path. Paths are space separated and quoted for the host shell (PowerShell and cmd on Windows, POSIX shells elsewhere), and use bracketed paste when the running program enabled it. Text paste is unchanged: a paste without files, or one whose text is real content (for example spreadsheet cells), pastes as text.

- **Limits:** 8 files per paste or drop, 24 MiB per file, 128 MiB in total. Uploads travel in 1 MiB chunks over the plugin RPC, so they work through remote daemons.
- **Where files are stored:** a private folder `paseo-ghostty-attachments-<random>` under the daemon host's temp directory (owner-only permissions), created on first upload. Each file is saved under a sanitized name in its own subfolder.
- **When files are deleted:** 30 minutes after upload, oldest-first when the total passes 128 MiB, and all at once when the plugin stops or reloads. Folders left by a crashed daemon are removed by the next upload once idle for an hour.

---

## Open Paseo's Terminal button as Ghostty (opt-in)

Turn on **Settings -> Terminal -> Shell -> Open Paseo's Terminal button as Ghostty** and a terminal you start from Paseo (its Terminal button, the CLI, or the SDK: every request whose source is `client`) opens as a Ghostty tab instead. It is **off by default**.

- **Never changed:** agent, script, and worktree terminals, any request whose environment has `PASEO_GHOSTTY_BYPASS=1`, and any terminal another plugin already wrapped.
- **How it works:** Paseo's hook cannot cancel a terminal, only rewrite its launch. The plugin runs the terminal through a one-line Node script (`process.execPath -e`, with `ELECTRON_RUN_AS_NODE=1`). The script sends a single-use random token to a private local endpoint (a Windows named pipe, or a unix socket in an owner-only temp directory) and exits `0` once the plugin accepts it. The plugin then offers the launch to the clients that have that workspace on screen, and one Ghostty tab claims it (first claim wins) and starts the shell with the original working directory, command, input, and environment.
- **When it stays Paseo's terminal:** the plugin only wraps a terminal while a client that can show Ghostty (the desktop or web app) has that workspace's header on screen. If the endpoint cannot start, no client is watching, or the token is not accepted within 5 seconds, the script runs the original command in place, so the Paseo terminal works as usual.
- **Several clients:** every client with the workspace on screen opens a tab for the launch. Only the first to claim it keeps its tab. The others close theirs.
- **Paseo's own tab:** the daemon tries to learn which Paseo terminal the launch replaced. When it can, a client closes that tab if Paseo still shows it after the script exits. When it cannot (the lookup times out, or several terminals appeared at once), the exited Paseo tab stays until you close it.
- **Limits:** Paseo's own Terminal button keeps its xterm.js terminal on clients without the workspace on screen and on mobile. To hide the Ghostty header button, turn off **Show Ghostty in the workspace header** in **Settings → Plugins → Ghostty Terminal → Terminal**. This pauses takeovers and auto-open. Ghostty stays available in the Explorer and Command Center.

---

## Settings

Open **Settings -> Terminal** in Paseo to configure:

- **Font & Display:** Font family (auto-detected monospace/Nerd Fonts or custom CSS stack), Icon fallback font (auto-detected Nerd Font, explicit choice, or none), Font size (`10–24 px`), Line height (`1.0–1.5`), Font ligatures toggle, Rendering (`Immediate`, the default, paints output as soon as it arrives on a low-latency WebGL2 canvas; `Frame-synced` waits for the next display refresh), and live preview.
- **Shell:** Default shell (auto-detected `pwsh`, `powershell`, `cmd`, Git Bash, WSL, `nu`, `zsh`, `bash`, `fish`, or custom executable), extra arguments, and optional auto-open when entering a workspace.
- **Notifications & Agents:** Forward OSC `9`/`99`/`777` alerts, notify on non-zero shell exit or long-running detached OSC `133` commands, and enable/disable `ghostty_*` agent MCP tools.

---

## Architecture

```text
index.client.tsx          Registers workspace panel, settings screen, launcher, integrations
index.server.ts           Registers RPCs/streams, notifications, agent.open.before & workspace.archive.after hooks
shared/
  settings.ts             Zod settings schema (shell, fonts, ligatures, notifications, agentTools)
  terminal.ts             Binary stream opcodes & RPC/subscription contracts
client/
  web.ts                  ghostty-webgpu mount, live theme/font updates, link routing, find overlay
  kitty-graphics.ts       Kitty Graphics Protocol parser & scrollback-anchored image overlay
  ghostty-panel.tsx       React Native Web panel, live title header, find bar, tab activity & close tracking
  integrations.tsx        Shared session store, sidebar running badge, notification tap, attachment source
  fonts.ts                Client Canvas2D font probing and primary + Nerd Font + emoji stack builder
  settings-screen.tsx     Settings UI with live ligature/icon/box-drawing preview
server/
  sessions.ts             Daemon PTY session manager, 2 MB ByteRing scrollback, busy/title/cwd tracking
  osc-events.ts           Streaming OSC 0/2/9/99/777/133 parser, ANSI stripper, key-token expander
  agent-tools.ts          Five defineAgentTool handlers for interactive Paseo agents
  pty.ts / shells.ts      Cross-platform node-pty loader and shell discovery
  fonts.ts                Host font discovery (Windows registry, fontconfig, macOS font dirs)
scripts/
  embed-wasm.mjs          Inlines ghostty-webgpu WASM binaries and guards CJS/IIFE bundle imports
```

## Development

```bash
npm ci               # also runs postinstall, which generates client/ghostty-wasm-assets.ts
npm run typecheck    # tsc --noEmit, strict
npm test             # Vitest unit tests in tests/ (no Paseo daemon needed)
npm run smoke        # Chromium smoke test
```

`npm run smoke` bundles `client/web.ts` with esbuild, serves it locally, and mounts the real terminal in headless Chrome. It checks the renderer backend, rendering, text read-back through Find, a match across a soft wrap, cursor-position and Kitty replies, live theme and font changes, reset, and dispose. It fails if the page logs an error. It needs no GPU: the terminal falls back from WebGPU to WebGL2 to Canvas 2D.

It looks for Chrome in the usual install locations and on `PATH`. Set `CHROME_PATH` to use another executable. `SMOKE_CHROME_ARGS` adds extra Chrome flags.

GitHub Actions (`.github/workflows/ci.yml`) runs install, typecheck, tests, and the smoke test on every push to `main` and every pull request.

## License

[MIT](LICENSE)
