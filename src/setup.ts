import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CDP_PORT, OUTPUT_ROOT, PROFILE_DIR, cdpUp, closeBrowser, findChromeExecutable, getMusicPage } from "./chrome.js";
import { getMusicState } from "./driver.js";

interface ClientTarget {
  id: string;
  label: string;
  configPath: string;
}

function knownClients(): ClientTarget[] {
  const home = homedir();
  const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
  const claudeDesktop =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : process.platform === "win32"
        ? join(appData, "Claude", "claude_desktop_config.json")
        : join(home, ".config", "Claude", "claude_desktop_config.json");

  return [
    { id: "claude-desktop", label: "Claude Desktop", configPath: claudeDesktop },
    { id: "cursor", label: "Cursor", configPath: join(home, ".cursor", "mcp.json") },
    { id: "antigravity", label: "Antigravity / Gemini", configPath: join(home, ".gemini", "config", "mcp_config.json") },
  ];
}

function serverEntry(): { command: string; args: string[] } {
  const distIndex = resolve(dirname(fileURLToPath(import.meta.url)), "index.js").replace(/\\/g, "/");
  return { command: "node", args: [distIndex] };
}

function installIntoJsonConfig(configPath: string, entry: { command: string; args: string[] }): void {
  mkdirSync(dirname(configPath), { recursive: true });
  let parsed: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8").trim();
    if (raw) parsed = JSON.parse(raw) as Record<string, unknown>;
  }
  const servers = (parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {}) as Record<string, unknown>;
  servers["fast-flow-music"] = entry;
  parsed.mcpServers = servers;
  writeFileSync(configPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
}

export async function runSetup(argv: string[]): Promise<void> {
  const checkOnly = argv.includes("--check");
  const installArgIdx = argv.indexOf("--install");
  const installTarget = installArgIdx >= 0 ? argv[installArgIdx + 1] : undefined;

  console.log("\n=== fast-flow-music-mcp setup ===\n");

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  console.log(`[${nodeMajor >= 20 ? "OK" : "WARN"}] Node.js v${process.versions.node}`);

  const chrome = findChromeExecutable();
  if (!chrome) {
    console.error("[FAIL] Google Chrome not found. Install Chrome or set FLOW_MUSIC_CHROME_PATH.");
    process.exitCode = 1;
    return;
  }
  console.log(`[OK] Chrome         : ${chrome}`);
  console.log(`[INFO] Chrome profile : ${PROFILE_DIR}`);
  console.log(`[INFO] Output folder  : ${OUTPUT_ROOT}`);
  console.log(`[INFO] CDP port       : ${CDP_PORT}`);

  const alreadyRunning = await cdpUp();
  if (!alreadyRunning && checkOnly) {
    console.log(`[WARN] Chrome is not running on CDP port ${CDP_PORT}. Run \`fast-flow-music-mcp setup\` to launch.`);
  } else {
    await getMusicPage();
    let state = await getMusicState(false);
    if (!state.signedIn) {
      if (checkOnly) {
        console.log("[WARN] Not signed in to Google Flow Music yet.");
      } else {
        console.log("\n-> Sign in to Google Flow Music in the Chrome window (waiting up to 5 min)...");
        const deadline = Date.now() + 5 * 60_000;
        while (!state.signedIn && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1500));
          state = await getMusicState(false).catch(() => state);
        }
        if (!state.signedIn) {
          console.error("[FAIL] Timed out waiting for Google Flow Music sign-in.");
          await closeBrowser();
          process.exitCode = 1;
          return;
        }
      }
    }
    if (state.signedIn) {
      const detailed = await getMusicState(true).catch(() => state);
      console.log(`[OK] Signed in      : ${detailed.account ?? "yes"}`);
      if (detailed.credits_remaining !== undefined) console.log(`[OK] Credits left   : ${detailed.credits_remaining}`);
    }
    await closeBrowser();
  }

  const entry = serverEntry();
  if (installTarget) {
    const match = knownClients().find((c) => c.id === installTarget);
    if (!match) {
      console.error(`Unknown --install target "${installTarget}".`);
      process.exitCode = 1;
      return;
    }
    installIntoJsonConfig(match.configPath, entry);
    console.log(`\n[OK] Registered "fast-flow-music" in ${match.label}: ${match.configPath}`);
  }

  console.log("\n--- MCP Configuration Snippet ---");
  console.log(JSON.stringify({ mcpServers: { "fast-flow-music": entry } }, null, 2));
}
