#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { composeSchema, referenceSchema, remixSchema } from "./inputs.js";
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

async function reply(work: () => unknown): Promise<ToolResult> {
  try {
    const data = await work();
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  } catch (err) {
    return {
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }, null, 2) }],
      isError: true,
    };
  }
}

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
  ({ detailed }) => reply(() => manager.status(detailed)),
);

server.registerTool(
  "music_generate",
  {
    title: "Queue fast concurrent Flow Music generations",
    description:
      "Queue 1-50 Flow Music tracks. Use Producer chat for text or supply audio_path for a musical reference. Optional clip_start_seconds and clip_end_seconds send only a local FFmpeg excerpt. Requests Lyria 4 by default. Model, lyrics, timing and seed are instructions to Producer, not guaranteed controls. Runs up to FLOW_MUSIC_CONCURRENCY (default 3) concurrently with instant CDP text input, silent no-autoplay playback guard, and automatic lossless WAV/MP3/M4A downloads. Returns job IDs immediately; poll with music_wait.",
    inputSchema: {
      project: z.string().min(1).describe("Output folder name under FLOW_MUSIC_OUTPUT_DIR (default ~/flow-music-out)."),
      tracks: z.array(z.union([referenceSchema, composeSchema])).min(1).max(50),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ project, tracks }) => reply(() => manager.enqueue(project, tracks)),
);

server.registerTool(
  "music_remix",
  {
    title: "Remix existing Flow Music songs",
    description:
      "Create new songs from Flow song UUIDs. Cover uses strength (0 similar to 1 different, default 0.5). Replace or extend require start_seconds and end_seconds as absolute timeline positions. Producer interprets these as requests. Exact edit boundaries and strength are not guaranteed. These are paid generations. Use music_wait for files.",
    inputSchema: {
      project: z.string().min(1).describe("Output folder name."),
      tracks: z.array(remixSchema).min(1).max(50),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ project, tracks }) => reply(() => manager.enqueue(project, tracks)),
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
  ({ job_ids, timeout_seconds }) => reply(() => manager.wait(job_ids, timeout_seconds)),
);

server.registerTool(
  "music_cancel",
  {
    title: "Cancel a queued Flow Music job",
    description: "Cancel a queued job that has not been submitted yet.",
    inputSchema: { job_id: z.string().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  ({ job_id }) => reply(() => manager.view(manager.cancel(job_id))),
);

server.registerTool(
  "music_retry",
  {
    title: "Retry failed or cancelled music jobs",
    description: "Re-queue failed or cancelled music jobs with their original settings.",
    inputSchema: { job_ids: z.array(z.string()).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ job_ids }) => reply(() => ({ jobs: manager.retry(job_ids).map((j) => manager.view(j)) })),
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
  ({ scope }) => reply(() => manager.listSongs(scope)),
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
  ({ project, songs, format }) => reply(() => manager.downloadExisting(project, songs, format)),
);

server.registerTool(
  "music_new_session",
  {
    title: "Start a new Flow Music studio session",
    description: "Open a fresh Google Flow Music studio session with Producer chat ready.",
    inputSchema: {},
    annotations: { openWorldHint: true },
  },
  () => reply(() => manager.newSession()),
);

await server.connect(new StdioServerTransport());
