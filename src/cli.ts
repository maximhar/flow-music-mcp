#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { closeBrowser, getMusicPage } from "./chrome.js";
import type { AudioFormat } from "./driver.js";
import { FlowMusicManager, type TrackInput } from "./queue.js";
import { runSetup } from "./setup.js";

const HELP = `fast-flow-music-mcp — Fast local MCP server & CLI for Google Flow Music (Lyria 3.5)

Usage:
  fast-flow-music-mcp                         Start MCP stdio server (default)
  fast-flow-music-mcp setup [options]         Guided first-time setup (Chrome login + MCP config)
    --check                                   Diagnostics only (non-interactive)
    --install <client>                        Auto-register in: claude-desktop | cursor | antigravity
  fast-flow-music-mcp login                   Open Flow Music in Chrome to sign in
  fast-flow-music-mcp status [--detailed]     Show Flow Music session, model, credits, and queue
  fast-flow-music-mcp songs [library|session] List songs in your library or active session
  fast-flow-music-mcp download <project> [--format wav|mp3|m4a|stems] <idOrTitle...>
                                              Download existing songs (0 credits)
  fast-flow-music-mcp new-session             Start a fresh studio session
  fast-flow-music-mcp generate <project> '<tracks json>'
                                              Generate one or more songs concurrently

Environment variables:
  FLOW_MUSIC_CONCURRENCY=3    Simultaneous generations (1-6)
  FLOW_MUSIC_PAUSE_MS=0       Delay between submissions in ms
  FLOW_MUSIC_CDP_PORT=9333    Chrome remote debugging port (shares Flow Chrome by default)
  FLOW_MUSIC_PROFILE_DIR      Chrome profile directory (reuses fast-flow profile if present)
  FLOW_MUSIC_OUTPUT_DIR       Output directory for downloaded audio (default ~/flow-music-out)
`;

export async function runCli(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log("0.1.0");
    return;
  }
  if (cmd === "setup" || cmd === "init") {
    await runSetup(rest);
    return;
  }
  if (cmd === "login") {
    const page = await getMusicPage();
    console.log("Flow Music Chrome is open at:", page.url());
    console.log("Sign in with Google in the Flow Music tab.");
    await closeBrowser();
    return;
  }

  const manager = new FlowMusicManager();
  try {
    if (cmd === "status") {
      const detailed = rest.includes("--detailed");
      console.log(JSON.stringify(await manager.status(detailed), null, 2));
    } else if (cmd === "songs") {
      const scope = (rest[0] === "session" ? "session" : "library") as "library" | "session";
      console.log(JSON.stringify(await manager.listSongs(scope), null, 2));
    } else if (cmd === "download") {
      let format: AudioFormat = "wav";
      const args: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--format" && rest[i + 1]) {
          format = rest[++i] as AudioFormat;
        } else {
          args.push(rest[i]);
        }
      }
      const [project, ...songs] = args;
      if (!project || !songs.length) {
        throw new Error("Usage: fast-flow-music-mcp download <project> [--format wav|mp3|m4a|stems] <idOrTitle...>");
      }
      console.log(JSON.stringify(await manager.downloadExisting(project, songs, format), null, 2));
    } else if (cmd === "new-session") {
      console.log(JSON.stringify(await manager.newSession(), null, 2));
    } else if (cmd === "generate") {
      const [project, tracksJson] = rest;
      if (!project || !tracksJson) {
        throw new Error("Usage: fast-flow-music-mcp generate <project> '<tracks json>'");
      }
      const rawTracks = JSON.parse(tracksJson) as Partial<TrackInput>[];
      const tracks: TrackInput[] = rawTracks.map((t) => ({
        prompt: t.prompt ?? "",
        ...t,
      }));
      const queued = manager.enqueue(project, tracks);
      console.log("QUEUED:", JSON.stringify(queued, null, 2));
      for (;;) {
        const res = await manager.wait(undefined, 10);
        const summary = res.jobs.map((j) => `${j.track}:${j.status}${j.progress ? `(${j.progress})` : ""}`).join("  ");
        console.error(`[${new Date().toISOString().slice(11, 19)}] ${summary}`);
        if (res.finished) {
          console.log("RESULT:", JSON.stringify(res, null, 2));
          break;
        }
      }
    } else {
      console.error(`Unknown command: "${cmd}"\n`);
      console.log(HELP);
      process.exitCode = 1;
    }
  } finally {
    await closeBrowser();
  }
}

const isDirect = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirect) {
  await runCli(process.argv.slice(2));
}
