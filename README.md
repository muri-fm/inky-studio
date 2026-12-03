# Inky Studio

A fork of [inkle's Inky](https://github.com/inkle/inky) (`0.15.2`) built for writing and pacing narrative dialogue in ink. Adds a custom-built screenplay/prose editor, a two-way visual node graph, and a timed playtester on top of the standard Inky compiler.

## What's new

- **4 view modes (`main | raw | graph | split`)**
  - **`main`**: Clean screenplay/book editor (`Cascadia Mono`) with color-coded `SPEAKER:` lines, `[SLUGLINES]`, narrator prose, drag-and-drop reordering, and a low-profile bottom inspector for line/choice tags (`#dur`, `#pause`, `#voice_offset`, `#timer`, `#cam`, `#somatic`, `#event`, `#cond`, etc.) without tag clutter inline.
  - **`raw`**: Ace ink editor with custom syntax highlighting for speakers, sluglines, prose, `// @key: value` header metadata, and categorized `#tags`.
  - **`graph`**: Two-way pan/zoom visual node graph for `=== knot ===` blocks and `->` choices/diverts. Drag wires to rewire branches, edit nodes directly, and save layout coordinates to `<file>.ink.graph.json`.
  - **`split`**: two of any of the mentioned modes at the same time.
- **Timed playtester**
  - Toggle between **Timed** (paces lines using `#dur:` or reading-speed fallback `max(1.5s, chars / 15)` + `#pause:` + `#voice_offset:` interruptions + `#timer:` choice countdowns) and **Instant**.
  - Click any line in the playtester—or click/gutter-click lines in the editor—to scrub playback directly and keep the active line synced across editor, writer, and graph. (like Spotify)
- **Sidebar & workflow extras**
  - Hover any file in the sidebar to set it as **Main**, or click **▶** on any knot to playtest directly from that knot.
  - Optional `app/renderer/hearth/localExtension.local.js` hook (gitignored) for plugging in project-specific toolbar buttons or external engine sync scripts without touching tracked files.

## Run from source

Requires [Node.js](https://nodejs.org/).

```bash
cd app
npm install
npm start
```

## Upstream & License

Forked from [inkle/inky](https://github.com/inkle/inky) under the MIT License.
