import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseTrack, referenceSchema } from "../dist/inputs.js";

const prompt = "Slow piano";
const song_id = "63afe335-b453-45f1-b231-c8f5deacff25";
const cover = { prompt, song_id, mode: "cover" };
const selection = { start_seconds: 0, end_seconds: 12.3 };

test("compose preserves legacy defaults and optional fields", () => {
  const track = { prompt, lyrics: "Hello", model: "Lyria 3 Pro", length: "2:30", bpm: 90, seed: 1 };
  assert.deepEqual(parseTrack(track), { ...track, instrumental: false, format: "wav", retries: 1 });
  assert.throws(() => parseTrack({ prompt, audioPath: "melody.wav" }));
  assert.throws(() => parseTrack({ prompt, clip_start_seconds: 1, clip_end_seconds: 3 }));
});

test("reference paths must be local and absolute with an audio extension", () => {
  for (const audio_path of ["song.wav", "../song.wav", "https://example.com/song.wav",
    "//server/share/song.wav", String.raw`\\server\share\song.wav`, String.raw`\\?\C:\song.wav`,
    join(tmpdir(), "song.wav.exe")]) {
    assert.equal(referenceSchema.safeParse({ prompt, audio_path }).success, false, audio_path);
  }
  for (const ext of ["WAV", "mp3", "m4a", "ogg", "flac", "aac", "webm"]) {
    referenceSchema.parse({ prompt, audio_path: join(tmpdir(), "song." + ext) });
  }
});

test("reference validation checks real files, size boundaries, options and conflicting modes", t => {
  const dir = mkdtempSync(join(tmpdir(), "flow-inputs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const audio_path = join(dir, "piano.wav");
  const track = { prompt, audio_path, length: "2:30", bpm: 100, instrumental: true };
  assert.throws(() => parseTrack(track), /ENOENT/);
  const folder = join(dir, "folder.wav");
  mkdirSync(folder);
  assert.throws(() => parseTrack({ ...track, audio_path: folder }), /regular audio file/);
  writeFileSync(audio_path, "");
  assert.throws(() => parseTrack(track), /nonempty/);
  truncateSync(audio_path, 40_000_000);
  assert.deepEqual(parseTrack(track), { ...track, audio_path: realpathSync.native(audio_path), retries: 0, format: "wav" });
  for (const length of ["0:15", "5:00", 15, 300]) parseTrack({ ...track, length });
  for (const overrides of [{ prompt: " " }, { length: "1:60" }, { length: "0:14" }, { length: "5:01" },
    { length: 301 }, { length: "120" }, { bpm: 29 }, { lyrics: "hey" }, { seed: 0 }, cover]) {
    assert.throws(() => parseTrack({ ...track, ...overrides }));
  }
  truncateSync(audio_path, 40_000_001);
  assert.throws(() => parseTrack(track), /40,000,000/);
  const clipped = { ...track, clip_start_seconds: 0, clip_end_seconds: 200 };
  assert.equal(parseTrack(clipped).clip_end_seconds, 200);
  parseTrack({ ...clipped, clip_start_seconds: 325.15, clip_end_seconds: 525.15 });
  for (const overrides of [{ clip_start_seconds: undefined }, { clip_end_seconds: undefined },
    { clip_start_seconds: -1 }, { clip_end_seconds: 0 }, { clip_start_seconds: 201 }, { clip_end_seconds: 200.01 }]) {
    assert.throws(() => parseTrack({ ...clipped, ...overrides }), /clip_start_seconds/);
  }
});

test("cover accepts hundredths and excludes selection fields", () => {
  for (const strength of [0, 0.29, 1]) {
    const track = { ...cover, strength, seed: 0 };
    assert.deepEqual(parseTrack(track), { ...track, retries: 0, format: "wav" });
  }
  for (const overrides of [{ strength: -0.01 }, { strength: 1.01 }, { strength: 0.123 },
    { start_seconds: 0 }, { end_seconds: 1 }, { seed: -1 }, { seed: 0.1 }, { model: "Lyria 3 Pro" }]) {
    assert.throws(() => parseTrack({ ...cover, ...overrides }));
  }
});

for (const mode of ["replace", "extend"]) {
  test(mode + " requires an ordered selection in 0.1 second steps", () => {
    const track = { ...cover, mode, ...selection, seed: 10, retries: 2, format: "mp3" };
    assert.deepEqual(parseTrack(track), track);
    for (const overrides of [{ start_seconds: undefined }, { end_seconds: undefined }, { start_seconds: -1 },
      { end_seconds: 0 }, { start_seconds: 15 }, { end_seconds: 0.01 }, { strength: 0 }]) {
      assert.throws(() => parseTrack({ ...track, ...overrides }));
    }
  });
}

test("incomplete or invalid remix inputs never fall through to compose", () => {
  for (const track of [{ prompt, song_id }, { prompt, mode: "cover" }, { ...cover, mode: "other" },
    { ...cover, song_id: "title" }, { ...cover, prompt: " " }, { song_id, mode: "cover" }]) {
    assert.throws(() => parseTrack(track));
  }
});
