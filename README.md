# fast-flow-music-mcp

Fast, lean local MCP server & CLI for **Google Flow Music** (`https://www.flowmusic.app/`, powered by **Lyria 4**).

Mirrors `fast-flow-mcp` and shares the same signed-in Flow Chrome CDP session (`127.0.0.1:9333`) on its own `flowmusic.app` tab:

- **Silent no-autoplay guard:** Patches `HTMLMediaElement.prototype.play` + live `AudioContext.prototype.resume` and auto-pauses the player so generated tracks never autoplay out loud.
- **Producer chat** opens one side chat per job. Each job checks its submitted message and finds the resulting song by UUID within that conversation. The requested title still determines the local filename.
- **Lossless WAV / MP3 / M4A / Stems downloads:** Event-driven CDP downloads (`Browser.downloadWillBegin` + `Browser.downloadProgress`) with magic-byte extension verification.
- **Concurrent queue:** Runs up to `FLOW_MUSIC_CONCURRENCY` (default `3`, max `6`) simultaneous generations in parallel.

## MCP Tools

- `music_status` — check session, signed-in account, model, optional credit balance, and queue state.
- `music_generate` — queue 1–50 Producer tracks or attach `audio_path` as described below (`prompt`, `title?`, `instrumental?`, `lyrics?`, `model?`, `bpm?`, `length?`, `seed?`, `format?` (`wav`|`mp3`|`m4a`|`stems`), `retries?`).
- `music_remix` — create covers, replace a region or extend an existing Flow song by UUID.
- `music_wait` — wait up to 40s for jobs to complete and return downloaded file paths + timings.
- `music_cancel` / `music_retry` — manage queued/failed jobs.
- `music_songs` — list songs in your Flow Music library or active session.
- `music_download` — download existing songs (0 credits) by UUID or title prefix.
- `music_new_session` — start a clean studio session.

## Audio references and remixes

Use `music_generate` with an absolute `audio_path` to attach music you have permission to upload to Flow Music. For a motif, provide both clip bounds in seconds. FFmpeg must be on PATH for clips. Only the excerpt is uploaded, as a temporary 48 kHz stereo WAV. The full source stays local. Without clip bounds the entire file goes to Flow, including any embedded metadata. Supported extensions are WAV, MP3, M4A, OGG, FLAC, AAC and WebM. The upload limit is 40 MB and clips can span up to 200 seconds.

```json
{
  "project": "theme",
  "tracks": [{
    "title": "Horizon",
    "audio_path": "C:/Music/theme.wav",
    "clip_start_seconds": 30.46,
    "clip_end_seconds": 60.78,
    "prompt": "Extend this phrase into a new orchestral score. Restate the melody on solo woodwinds after the opening.",
    "instrumental": true,
    "bpm": 63,
    "length": "2:42"
  }]
}
```

Text and reference jobs request Lyria 4 by default. Producer interprets the title, lyrics, tempo, instrumental mode, duration, seed and model as instructions. Older model names remain valid requests, but the model and seed cannot be pinned. Check the song page for the model used. Producer can rename a song or ask a follow-up question. Inspect `session_url` before retrying a failed job.

Use `music_remix` with an existing Flow `song_id` from `music_songs` or a completed job. Each track creates a new song and can consume credits. Example showing three **separate** jobs on the same source, with an illustrative UUID:

```json
{
  "project": "variations",
  "tracks": [
    {"song_id":"63afe335-b453-45f1-b231-c8f5deacff25","mode":"cover","strength":0.35,"prompt":"Keep the tune, change the orchestration to piano and horn."},
    {"song_id":"63afe335-b453-45f1-b231-c8f5deacff25","mode":"replace","start_seconds":10.1,"end_seconds":27.5,"prompt":"Give the melody to a bass clarinet."},
    {"song_id":"63afe335-b453-45f1-b231-c8f5deacff25","mode":"extend","start_seconds":145.2,"end_seconds":180,"prompt":"Develop a quiet coda."}
  ]
}
```

- **Cover** reinterprets the whole track. Strength runs from 0 (similar) to 1 (different) in 0.01 increments, default 0.5.
- **Replace** edits a single selection. **Extend** starts at a selected point and generates until the specified end, so the existing tail can change. Both times are absolute seconds in 0.1-second steps. Producer now receives these boundaries and cover strength in the prompt. Verify the resulting edit by ear because Flow no longer exposes the old timeline controls here.
- Remixes accept an optional `seed`. Both new routes accept `title`, `format` and `retries` (default 0). They use separate guarded tabs, share the queue and close their own tabs on completion. Follow jobs with `music_wait` on the same server process. Inspect any failed session before retrying to avoid duplicate charges.
- CLI usage is `node dist/index.js generate <project> '<tracks JSON array>'` for all modes. After rebuilding, restart any running stdio client connection to discover the new schema. Run `npm test` for local checks without Flow credits.

## Build & CLI

```bash
npm install
npm run build
node dist/index.js status --detailed
node dist/index.js songs library
```
