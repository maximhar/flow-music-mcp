# fast-flow-music-mcp

Fast, lean local MCP server & CLI for **Google Flow Music** (`https://www.flowmusic.app/`, powered by **Lyria 3.5** and **Lyria 3 Pro**).

Mirrors `fast-flow-mcp` and shares the same signed-in Flow Chrome CDP session (`127.0.0.1:9333`) on its own `flowmusic.app` tab:

- **Silent no-autoplay guard:** Patches `HTMLMediaElement.prototype.play` + live `AudioContext.prototype.resume` and auto-pauses the player so generated tracks never autoplay out loud.
- **Direct Compose panel control:** Instrumental toggle, Lyrics, Sound description, Advanced (`BPM`, `Length`, `Seed`, `Model`), and deterministic Title assignment for unambiguous concurrent job matching.
- **Lossless WAV / MP3 / M4A / Stems downloads:** Event-driven CDP downloads (`Browser.downloadWillBegin` + `Browser.downloadProgress`) with magic-byte extension verification.
- **Concurrent queue:** Runs up to `FLOW_MUSIC_CONCURRENCY` (default `3`, max `6`) simultaneous generations in parallel.

## MCP Tools

- `music_status` — check session, signed-in account, model, optional credit balance, and queue state.
- `music_generate` — queue 1–50 tracks (`prompt`, `title?`, `instrumental?`, `lyrics?`, `model?`, `bpm?`, `length?`, `seed?`, `format?` (`wav`|`mp3`|`m4a`|`stems`), `retries?`).
- `music_wait` — wait up to 40s for jobs to complete and return downloaded file paths + timings.
- `music_cancel` / `music_retry` — manage queued/failed jobs.
- `music_songs` — list songs in your Flow Music library or active session.
- `music_download` — download existing songs (0 credits) by UUID or title prefix.
- `music_new_session` — start a clean studio session.

## Build & CLI

```bash
npm install
npm run build
node dist/index.js status --detailed
node dist/index.js songs library
```
