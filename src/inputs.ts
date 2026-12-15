import { realpathSync, statSync } from "node:fs";
import { extname, isAbsolute } from "node:path";
import { z } from "zod";

export const composeSchema = z.strictObject({
  prompt: z.string().min(1).describe("Sound description prompt (style, instrumentation, harmony, structure, dynamics, production)."),
  title: z.string().max(100).optional().describe("Optional song title (also used as output filename stem)."),
  instrumental: z.boolean().default(false).describe("Request instrumental music without vocals or lyrics."),
  lyrics: z.string().optional().describe("Optional lyrics when instrumental is false."),
  model: z.enum(["Lyria 4", "Lyria 3.5", "Lyria 3 Pro"]).optional().describe("Requested model (default Lyria 4). Producer chooses the actual model."),
  bpm: z.number().int().min(30).max(240).optional().describe("Optional target tempo in BPM."),
  length: z
    .union([z.number().int().min(15).max(300), z.string().min(1)])
    .optional()
    .describe("Optional target length (seconds as number, e.g. 150, or 'm:ss' string, e.g. '2:30')."),
  seed: z.number().int().min(0).optional().describe("Requested seed. Producer does not guarantee reproducibility."),
  format: z
    .enum(["wav", "mp3", "m4a", "stems"])
    .default("wav")
    .describe("Download format: 'wav' (lossless default), 'mp3', 'm4a', or 'stems'."),
  retries: z.number().int().min(0).max(3).default(1).describe("Auto-retries if Flow Music reports a transient generation error."),
});

const advancedFields = {
  prompt: z.string().trim().min(1).describe("Describe the music to generate."),
  title: composeSchema.shape.title,
  format: composeSchema.shape.format,
  retries: composeSchema.shape.retries.default(0).describe("Automatic retries on transient generation errors (default 0)."),
};

function isLocalPath(path: string): boolean {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) return false;
  // Require a drive on Windows and exclude device paths and alternate data streams.
  return process.platform !== "win32" || /^[a-z]:[\\/][^:]*$/i.test(path);
}

const audioPath = z.string()
  .refine(isLocalPath, "Expected an absolute local path, without a network or device prefix.")
  .refine(path => /^\.(wav|mp3|m4a|ogg|flac|aac|webm)$/i.test(extname(path)), "Unsupported audio file extension.")
  .describe("Absolute local path to WAV, MP3, M4A, OGG, FLAC, AAC or WebM. Upload limit 40 MB after optional clipping.");

export const referenceSchema = z.strictObject({
  ...advancedFields,
  audio_path: audioPath,
  clip_start_seconds: z.number().nonnegative().optional().describe("Start of the local audio clip in seconds. Requires clip_end_seconds."),
  clip_end_seconds: z.number().nonnegative().optional().describe("End of the local audio clip in seconds, up to 200 seconds after clip_start_seconds."),
  instrumental: z.boolean().optional().describe("Generate instrumental music without vocals."),
  bpm: composeSchema.shape.bpm,
  length: z.union([
    z.number().int().min(15).max(300),
    z.string().regex(/^(?:0:(?:1[5-9]|[2-5]\d)|[1-4]:[0-5]\d|5:00)$/, "Expected m:ss from 0:15 to 5:00."),
  ]).optional().describe("Target duration in seconds (15–300) or m:ss."),
}).refine(({ clip_start_seconds: start, clip_end_seconds: end }) =>
  (start === undefined && end === undefined) ||
  (start !== undefined && end !== undefined && start < end && end <= start + 200),
  "Provide both clip_start_seconds and clip_end_seconds for a positive duration up to 200 seconds.",
);

const seconds = z.number().nonnegative().multipleOf(0.1).optional();

export const remixSchema = z.strictObject({
  ...advancedFields,
  song_id: z.uuid().describe("Source song UUID from music_songs."),
  mode: z.enum(["cover", "replace", "extend"]),
  seed: composeSchema.shape.seed,
  strength: z.number().min(0).max(1).multipleOf(0.01).optional().describe("Cover only, from 0 to 1 in steps of 0.01."),
  start_seconds: seconds.describe("Selection start for replace or extend, in seconds (0.1 s steps)."),
  end_seconds: seconds.describe("Selection end for replace or extend, in seconds (0.1 s steps)."),
}).superRefine(({ mode, strength, start_seconds, end_seconds }, ctx) => {
  if (mode === "cover") {
    if (start_seconds !== undefined || end_seconds !== undefined) {
      ctx.addIssue({ code: "custom", message: "Cover does not take a time selection." });
    }
    return;
  }
  if (strength !== undefined) {
    ctx.addIssue({ code: "custom", path: ["strength"], message: "Only cover supports strength." });
  }
  if (start_seconds === undefined || end_seconds === undefined || end_seconds <= start_seconds) {
    ctx.addIssue({ code: "custom", message: "Replace and extend require start_seconds < end_seconds." });
  }
});

export type TrackInput = z.input<typeof composeSchema> | z.input<typeof referenceSchema> | z.input<typeof remixSchema>;

export function parseTrack(input: unknown): TrackInput {
  if (typeof input === "object" && input !== null) {
    if ("audio_path" in input) {
      const track = referenceSchema.parse(input);
      const path = audioPath.parse(realpathSync.native(track.audio_path));
      const file = statSync(path);
      if (!file.isFile() || file.size === 0) throw new Error("Expected a nonempty regular audio file.");
      if (track.clip_start_seconds === undefined && file.size > 40_000_000) {
        throw new Error("Audio exceeds 40,000,000 bytes. Select a shorter clip to upload.");
      }
      return { ...track, audio_path: path };
    }
    if ("mode" in input || "song_id" in input) return remixSchema.parse(input);
  }
  return composeSchema.parse(input);
}
