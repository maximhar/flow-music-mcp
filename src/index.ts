#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runCli } from "./cli.js";
import { FlowMusicManager } from "./queue.js";

// Unified entrypoint: subcommands run the CLI / setup wizard; no args starts the MCP stdio server.
const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0 && cliArgs[0] !== "--stdio") {
  await runCli(cliArgs);
  process.exit(process.exitCode ?? 0);
}

const manager = new FlowMusicManager();
const server = new McpServer({ name: "fast-flow-music-mcp", version: "0.1.0" });

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

async function reply(work: Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    const data = await work;
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  } catch (err) {
    return {
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }, null, 2) }],
      isError: true,
    };
  }
}

const trackSchema = z.object({
  prompt: z.string().min(1).describe("Sound description prompt (style, instrumentation, harmony, structure, dynamics, production)."),
  title: z.string().max(100).optional().describe("Optional song title (also used as output filename stem)."),
  instrumental: z.boolean().default(false).describe("true toggles Instrumental mode ON (no vocals/lyrics)."),
  lyrics: z.string().optional().describe("Optional lyrics when instrumental is false."),
  model: z.enum(["Lyria 3.5", "Lyria 3 Pro"]).optional().describe("Flow Music model (defaults to Lyria 3.5)."),
  bpm: z.number().int().min(30).max(240).optional().describe("Optional target tempo in BPM."),
  length: z
    .union([z.number().int().min(15).max(300), z.string().min(1)])
    .optional()
    .describe("Optional target length (seconds as number, e.g. 150, or 'm:ss' string, e.g. '2:30')."),
  seed: z.number().int().min(0).optional().describe("Optional deterministic generation seed."),
  format: z
    .enum(["wav", "mp3", "m4a", "stems"])
    .default("wav")
    .describe("Download format: 'wav' (lossless default), 'mp3', 'm4a', or 'stems'."),
  retries: z.number().int().min(0).max(3).default(1).describe("Auto-retries if Flow Music reports a transient generation error."),
});

server.registerTool(
  "music_status",
  {
    title: "Flow Music session & queue status",
    description:
      "Check the Google Flow Music Chrome session (signed in, active session, account, model, optional credit balance) and concurrent job queue.",
    inputSchema: {
      detailed: z.boolean().default(false).describe("true opens the Settings menu briefly to read exact credits_remaining."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ detailed }) => reply(manager.status(detailed)),
);

server.registerTool(
  "music_generate",
  {
    title: "Queue fast concurrent Flow Music generations",
    description:
      "Queue 1-50 Lyria 3.5 / Lyria 3 Pro music generations in Google Flow Music. Runs up to FLOW_MUSIC_CONCURRENCY (default 3) concurrently with instant CDP text input, silent no-autoplay playback guard, and automatic lossless WAV/MP3/M4A downloads. Returns job IDs immediately; poll with music_wait.",
    inputSchema: {
      project: z.string().min(1).describe("Output folder name under FLOW_MUSIC_OUTPUT_DIR (default ~/flow-music-out)."),
      tracks: z.array(trackSchema).min(1).max(50),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ project, tracks }) => reply(manager.enqueue(project, tracks)),
);

server.registerTool(
  "music_wait",
  {
    title: "Wait for Flow Music jobs",
    description:
      "Wait up to 40s for queued/active music jobs to finish, returning status, song URLs, downloaded file paths, and per-stage timings. Call again until finished is true.",
    inputSchema: {
      job_ids: z.array(z.string()).optional().describe("Specific job IDs to wait on (default: all jobs)."),
      timeout_seconds: z.number().int().min(1).max(40).default(40),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ job_ids, timeout_seconds }) => reply(manager.wait(job_ids, timeout_seconds)),
);

server.registerTool(
  "music_cancel",
  {
    title: "Cancel a queued Flow Music job",
    description: "Cancel a queued job that has not been submitted yet.",
    inputSchema: { job_id: z.string().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  ({ job_id }) => reply(manager.view(manager.cancel(job_id))),
);

server.registerTool(
  "music_retry",
  {
    title: "Retry failed or cancelled music jobs",
    description: "Re-queue failed or cancelled music jobs with their original settings.",
    inputSchema: { job_ids: z.array(z.string()).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ job_ids }) => reply({ jobs: manager.retry(job_ids).map((j) => manager.view(j)) }),
);

server.registerTool(
  "music_songs",
  {
    title: "List Flow Music songs",
    description: "List songs in your Flow Music library (/library/my-songs) or the active studio session.",
    inputSchema: {
      scope: z.enum(["library", "session"]).default("library"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ scope }) => reply(manager.listSongs(scope)),
);

server.registerTool(
  "music_download",
  {
    title: "Download existing Flow Music songs",
    description: "Download existing songs by song UUID or title prefix (0 credits) in WAV, MP3, M4A, or stems format via CDP downloads.",
    inputSchema: {
      project: z.string().min(1).describe("Output folder name."),
      songs: z.array(z.string().min(1)).min(1).max(30).describe("Song IDs or title prefixes from music_songs."),
      format: z.enum(["wav", "mp3", "m4a", "stems"]).default("wav"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  ({ project, songs, format }) => reply(manager.downloadExisting(project, songs, format)),
);

server.registerTool(
  "music_new_session",
  {
    title: "Start a new Flow Music studio session",
    description: "Open a fresh Google Flow Music studio session with the Compose panel ready.",
    inputSchema: {},
    annotations: { openWorldHint: true },
  },
  () => reply(manager.newSession()),
);

await server.connect(new StdioServerTransport());
