import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";

export const FLOW_MUSIC_URL = "https://www.flowmusic.app/session";
export const FLOW_MUSIC_ORIGIN = "https://www.flowmusic.app";
const FLOW_MUSIC_HOSTS = /^https:\/\/(www\.)?flowmusic\.app(\/|$)/i;

export const HOME_DIR = process.env.FAST_FLOW_MUSIC_HOME ?? join(homedir(), ".fast-flow-music-mcp");

function resolveProfileDir(): string {
  if (process.env.FLOW_MUSIC_PROFILE_DIR) return process.env.FLOW_MUSIC_PROFILE_DIR;
  if (process.env.FLOW_PROFILE_DIR) return process.env.FLOW_PROFILE_DIR;
  // Share the existing signed-in Google Flow Chrome profile when available so one login serves both MCPs.
  const flowOwn = join(homedir(), ".fast-flow-mcp", "chrome-profile");
  const flowLegacy = join(homedir(), ".flow-mcp", "chrome-profile");
  const own = join(HOME_DIR, "chrome-profile");
  if (existsSync(flowOwn)) return flowOwn;
  if (existsSync(flowLegacy)) return flowLegacy;
  return own;
}

function resolveOutputRoot(): string {
  if (process.env.FLOW_MUSIC_OUTPUT_DIR) return process.env.FLOW_MUSIC_OUTPUT_DIR;
  return join(homedir(), "flow-music-out");
}

export const PROFILE_DIR = resolveProfileDir();
export const DOWNLOAD_DIR = join(HOME_DIR, "downloads");
export const OUTPUT_ROOT = resolveOutputRoot();
export const CDP_PORT = Number(
  process.env.FLOW_MUSIC_CDP_PORT ?? process.env.FLOW_CDP_PORT ?? process.env.FLOW_MCP_CDP_PORT ?? 9333,
);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;

const CHROME_PATHS = [
  process.env.FLOW_MUSIC_CHROME_PATH,
  process.env.FLOW_CHROME_PATH,
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

export function findChromeExecutable(): string | undefined {
  return CHROME_PATHS.find((p) => existsSync(p));
}

export function chromeExecutable(): string {
  const found = findChromeExecutable();
  if (!found) {
    throw new Error(
      "Google Chrome not found. Install Google Chrome or set FLOW_MUSIC_CHROME_PATH to your Chrome executable.",
    );
  }
  return found;
}

export async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

function enforceDownloadPrefs(): void {
  const file = join(PROFILE_DIR, "Default", "Preferences");
  try {
    mkdirSync(join(PROFILE_DIR, "Default"), { recursive: true });
    const prefs = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    prefs.download = { ...prefs.download, prompt_for_download: false, default_directory: DOWNLOAD_DIR, directory_upgrade: true };
    prefs.savefile = { ...prefs.savefile, default_directory: DOWNLOAD_DIR };
    prefs.profile ??= {};
    prefs.profile.default_content_setting_values = { ...prefs.profile.default_content_setting_values, automatic_downloads: 1 };
    writeFileSync(file, JSON.stringify(prefs));
  } catch (err) {
    console.error(`[fast-flow-music] Could not set download preferences in ${file}: ${err}`);
  }
}

export async function launchChrome(): Promise<void> {
  const chromePath = chromeExecutable();
  mkdirSync(PROFILE_DIR, { recursive: true });
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  enforceDownloadPrefs();
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      FLOW_MUSIC_URL,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Chrome started but CDP port ${CDP_PORT} did not open. Check if another process is using port ${CDP_PORT}.`);
}

let browser: Browser | null = null;
let cachedPage: Page | null = null;
let downloadSession: Promise<CDPSession> | null = null;

export async function getDownloadSession(): Promise<CDPSession> {
  const b = await getBrowser();
  downloadSession ??= b.newBrowserCDPSession();
  const session = await downloadSession.catch((err) => {
    downloadSession = null;
    throw err;
  });
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  await session.send("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    downloadPath: DOWNLOAD_DIR,
    eventsEnabled: true,
  });
  return session;
}

export async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  browser = null;
  cachedPage = null;
  if (!(await cdpUp())) await launchChrome();
  browser = await chromium.connectOverCDP(CDP_URL);
  browser.on("disconnected", () => {
    browser = null;
    cachedPage = null;
    downloadSession = null;
  });
  return browser;
}

// Prevents Flow Music from autoplaying newly finished tracks out loud.
// Installed both via addInitScript (future navigations) and evaluate (already-loaded page).
const NO_AUTOPLAY_SCRIPT = `(() => {
  if (window.__ffmNoAutoplayInstalled) return;
  window.__ffmNoAutoplayInstalled = true;
  window.__ffmNoAutoplay = true;

  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (window.__ffmNoAutoplay) {
      try {
        this.muted = true;
        this.volume = 0;
        this.pause();
      } catch {}
      return Promise.resolve();
    }
    return origPlay.apply(this, args);
  };

  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (Ctx && Ctx.prototype && !Ctx.prototype.__ffmPatched) {
    Ctx.prototype.__ffmPatched = true;
    const origResume = Ctx.prototype.resume;
    Ctx.prototype.resume = function (...args) {
      if (window.__ffmNoAutoplay && !(typeof OfflineAudioContext !== "undefined" && this instanceof OfflineAudioContext)) {
        try { this.suspend(); } catch {}
        return Promise.resolve();
      }
      return origResume.apply(this, args);
    };
  }

  const silenceAll = () => {
    if (!window.__ffmNoAutoplay) return;
    document.querySelectorAll("audio, video").forEach((m) => {
      try {
        m.muted = true;
        m.volume = 0;
        if (!m.paused) m.pause();
      } catch {}
    });
  };
  silenceAll();
  document.addEventListener("play", (e) => {
    if (!window.__ffmNoAutoplay) return;
    const t = e.target;
    if (t && typeof t.pause === "function") {
      try {
        t.muted = true;
        t.volume = 0;
        t.pause();
      } catch {}
    }
  }, true);
})();`;

export async function installNoAutoplayGuard(page: Page): Promise<void> {
  await page.addInitScript(NO_AUTOPLAY_SCRIPT).catch(() => {});
  await page.evaluate(NO_AUTOPLAY_SCRIPT).catch(() => {});
  // Pause the UI player if it was already playing before we attached.
  await page
    .evaluate(() => {
      const pauseBtn = document.querySelector('button[aria-label^="Pause"]') as HTMLElement | null;
      if (pauseBtn && pauseBtn.getBoundingClientRect().width > 0) pauseBtn.click();
    })
    .catch(() => {});
}

export async function getMusicPage(): Promise<Page> {
  if (cachedPage && !cachedPage.isClosed() && browser?.isConnected() && FLOW_MUSIC_HOSTS.test(cachedPage.url())) {
    await installNoAutoplayGuard(cachedPage);
    return cachedPage;
  }
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  const existing = context.pages().find((p) => FLOW_MUSIC_HOSTS.test(p.url()));
  if (existing) {
    await installNoAutoplayGuard(existing);
    cachedPage = existing;
    return existing;
  }
  const page = await context.newPage();
  await page.addInitScript(NO_AUTOPLAY_SCRIPT).catch(() => {});
  await page.goto(FLOW_MUSIC_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await installNoAutoplayGuard(page);
  cachedPage = page;
  return page;
}

export async function closeBrowser(): Promise<void> {
  cachedPage = null;
  if (downloadSession) {
    const s = await downloadSession.catch(() => null);
    downloadSession = null;
    if (s) await s.detach().catch(() => {});
  }
  if (browser?.isConnected()) {
    await browser.close().catch(() => {});
  }
  browser = null;
}
