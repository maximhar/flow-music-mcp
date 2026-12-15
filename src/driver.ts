import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import {
  DOWNLOAD_DIR,
  FLOW_MUSIC_ORIGIN,
  FLOW_MUSIC_URL,
  getDownloadSession,
  getMusicPage,
  installNoAutoplayGuard,
} from "./chrome.js";
import { extensionOf, moveFile, unpackArchive } from "./files.js";

export type AudioFormat = "wav" | "mp3" | "m4a" | "stems";

export interface MusicState {
  url: string;
  signedIn: boolean;
  sessionId?: string;
  account?: string;
  model?: string;
  interface?: "producer";
  credits_remaining?: number;
  hint?: string;
}

export interface SongCard {
  id: string;
  title: string;
  url: string;
  duration?: string;
  snippet?: string;
  hasMoreBtn: boolean;
}

export interface SessionSnapshot {
  url: string;
  songs: SongCard[];
  busy: boolean;
  progresses: string[];
  errors: string[];
}

const SYSTEM_DOWNLOADS = join(homedir(), "Downloads");
const POLICY_RE = /polic|violat|safety|not allowed|guideline|copyright|prohibited|artist|blocked/i;
const claimedDownloads = new Set<string>();

export function sessionIdFromUrl(url: string): string | undefined {
  return url.match(/\/session\/([0-9a-f-]{36})/i)?.[1];
}

export function isPolicyError(reason: string): boolean {
  return POLICY_RE.test(reason);
}

export function formatLengthInput(length: string | number): string {
  if (typeof length === "string") return length.trim();
  const total = Math.max(10, Math.round(length));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export async function silencePlayerFast(page: Page): Promise<void> {
  await installNoAutoplayGuard(page);
}

export async function dismissOverlaysFast(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const cookie = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "OK, got it") as HTMLElement | undefined;
      if (cookie && cookie.getBoundingClientRect().width > 0) cookie.click();
    })
    .catch(() => {});

  for (let i = 0; i < 3; i++) {
    const hasOpen = await page
      .evaluate(() => {
        const hasMenu = Boolean(document.querySelector('[role="menu"], [data-radix-popper-content-wrapper], [role="dialog"]'));
        const bodyLocked = getComputedStyle(document.body).pointerEvents === "none";
        return hasMenu || bodyLocked;
      })
      .catch(() => false);
    if (!hasOpen) return;
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(120);
  }
}

export async function readCreditsFast(page: Page): Promise<number | undefined> {
  await dismissOverlaysFast(page);
  const acct = page.getByRole("button", { name: "Settings menu" }).first();
  if (!(await acct.isVisible().catch(() => false))) return undefined;
  await acct.click({ timeout: 5000 });
  try {
    const menu = page.locator('[role="menu"]').first();
    await menu.waitFor({ state: "visible", timeout: 4000 });
    const text = await menu.innerText().catch(() => "");
    const m = text.match(/([\d,]+)\s+credits?/i);
    if (!m) return undefined;
    const n = Number(m[1].replace(/,/g, ""));
    return Number.isNaN(n) ? undefined : n;
  } finally {
    await dismissOverlaysFast(page);
  }
}

export async function getMusicState(detailed = false): Promise<MusicState> {
  const page = await getMusicPage();
  await silencePlayerFast(page);
  // A fresh /session may still be redirecting when Chrome first connects.
  await page.locator('button[aria-label="Settings menu"]').or(page.getByRole("button", { name: /^(Log in|Sign up)$/i }))
    .first().waitFor({ timeout: 10000 }).catch(() => {});
  const url = page.url();
  const quick = await page
    .evaluate(() => {
      const loginBtn = [...document.querySelectorAll("button")].find(
        (b) => /^(Log in|Sign up)$/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0,
      );
      const acctBtn = document.querySelector('button[aria-label="Settings menu"]') as HTMLElement | null;
      const modelBtn = [...document.querySelectorAll("label")]
        .find((l) => l.textContent?.trim() === "Model")
        ?.parentElement?.querySelector("button") as HTMLElement | null;
      return {
        producer: Boolean(document.querySelector('textarea[aria-label="Chat message"]')),
        hasLogin: Boolean(loginBtn),
        account: acctBtn?.innerText?.replace(/\s+/g, " ").trim() || undefined,
        model: modelBtn?.innerText?.replace(/\s+/g, " ").trim() || undefined,
      };
    })
    .catch(() => ({ producer: false, hasLogin: false, account: undefined, model: undefined }));

  const signedIn = !quick.hasLogin && !/accounts\.google\.com/i.test(url) && Boolean(quick.account);
  const sessionId = sessionIdFromUrl(url);
  const state: MusicState = {
    url,
    signedIn,
    sessionId,
    account: quick.account,
    model: quick.model,
    interface: quick.producer ? "producer" : undefined,
  };
  if (!signedIn) {
    state.hint = "Not signed in to Google Flow Music. Run `fast-flow-music-mcp login` (or open flowmusic.app in Flow Chrome) and sign in with Google.";
    return state;
  }
  if (detailed) {
    state.credits_remaining = await readCreditsFast(page).catch(() => undefined);
  }
  return state;
}

export async function snapshotSessionSongs(page: Page): Promise<SessionSnapshot> {
  await silencePlayerFast(page);
  return page.evaluate(() => {
    const byId = new Map<string, SongCard>();
    const links = [...document.querySelectorAll('a[href*="/song/"]')];
    for (const a of links) {
      const href = a.getAttribute("href") || "";
      const id = href.match(/\/song\/([0-9a-f-]{36})/i)?.[1];
      if (!id) continue;
      const title = (a.textContent || "").replace(/\s+/g, " ").trim();
      const card = a.closest("[data-song-id], article, li, div.group") || a.parentElement?.parentElement;
      const cardText = (card?.textContent || "").replace(/\s+/g, " ").trim();
      const rawDur = cardText.match(/\b(\d+:\d{2})\b(?!.*\b\d+:\d{2}\b)/)?.[1];
      const duration = rawDur && rawDur !== "0:00" ? rawDur : undefined;
      const moreBtn =
        (title ? document.querySelector(`button[aria-label="More options for ${CSS.escape(title)}"]`) : null) ||
        card?.querySelector('button[aria-label*="More options"]');
      const existing = byId.get(id);
      if (!existing) {
        byId.set(id, {
          id,
          title,
          url: new URL(href, location.origin).toString(),
          duration,
          hasMoreBtn: Boolean(moreBtn),
        });
      } else {
        if (!existing.title && title) existing.title = title;
        if (!existing.duration && duration) existing.duration = duration;
        if (!existing.hasMoreBtn && moreBtn) existing.hasMoreBtn = true;
      }
    }

    // Look for generation progress percentages / status indicators in the main conversation area
    const main = document.querySelector("main") || document.body;
    const mainText = (main as HTMLElement).innerText || "";
    const progresses = [...mainText.matchAll(/\b(\d{1,3}%)\b/g)].map((m) => m[1]);
    const busy = /\b(Generating|Creating)\b/i.test(mainText) || progresses.length > 0;

    // Detect real error toasts/banners (ignore Next.js route announcer <next-route-announcer> which uses role="alert")
    const errors: string[] = [];
    document
      .querySelectorAll('[data-sonner-toast][data-type="error"], .toast-error, [role="alert"]')
      .forEach((el) => {
        if (el.closest("next-route-announcer") || el.id === "__next-route-announcer__") return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!t || /^google flow music$/i.test(t)) return;
        if (/(error|fail|unable|limit|polic|violat|blocked|couldn't|cannot|try again|invalid)/i.test(t) || el.matches('[data-type="error"], .toast-error')) {
          errors.push(t);
        }
      });

    return {
      url: location.href,
      songs: [...byId.values()],
      busy,
      progresses: [...new Set(progresses)],
      errors,
    };
  });
}

function snapshotDownloadFolders(): Set<string> {
  const seen = new Set<string>();
  for (const dir of [DOWNLOAD_DIR, SYSTEM_DOWNLOADS]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) seen.add(`${dir}/${f}`);
  }
  return seen;
}

async function pollFallbackDownload(before: Set<string>, timeoutMs: number, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let stable: { path: string; size: number } | undefined;
  while (!signal.aborted && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if (signal.aborted) break;
    for (const dir of [DOWNLOAD_DIR, SYSTEM_DOWNLOADS]) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (before.has(`${dir}/${f}`) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
        const full = join(dir, f);
        const size = statSync(full).size;
        if (stable?.path === full && stable.size === size && size > 0) return full;
        stable = { path: full, size };
      }
    }
  }
  throw new Error(signal.aborted ? "Fallback download poller aborted." : "Flow Music started the download but no file arrived.");
}

function formatMenuLabel(format: AudioFormat): RegExp {
  if (format === "wav") return /^WAV$/i;
  if (format === "mp3") return /^MP3$/i;
  if (format === "m4a") return /^M4A$/i;
  return /^Get stems$/i;
}

async function openMoreMenuForSong(page: Page, songIdOrTitle: string): Promise<void> {
  await dismissOverlaysFast(page);
  const clicked = await page.evaluate((needle) => {
    const isVisible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isUuid = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(needle);
    if (isUuid) {
      const links = [...document.querySelectorAll(`a[href*="/song/${needle}"]`)];
      for (const a of links) {
        let cur: Element | null = a;
        for (let depth = 0; depth < 6 && cur; depth++, cur = cur.parentElement) {
          const btn = cur.querySelector('button[aria-label*="More options"]') as HTMLElement | null;
          if (btn && isVisible(btn)) {
            btn.scrollIntoView({ block: "center" });
            return { found: true as const, aria: btn.getAttribute("aria-label") || "" };
          }
        }
      }
    }
    const lower = needle.toLowerCase();
    const btns = [...document.querySelectorAll('button[aria-label*="More options"]')] as HTMLElement[];
    const exact = btns.find((b) => isVisible(b) && (b.getAttribute("aria-label") || "").toLowerCase() === `more options for ${lower}`);
    const prefix =
      exact ||
      btns.find((b) => isVisible(b) && (b.getAttribute("aria-label") || "").toLowerCase().startsWith(`more options for ${lower}`));
    if (prefix) {
      prefix.scrollIntoView({ block: "center" });
      return { found: true as const, aria: prefix.getAttribute("aria-label") || "" };
    }
    return { found: false as const, aria: "" };
  }, songIdOrTitle);

  if (!clicked.found) {
    throw new Error(`Could not find "More options" button for song "${songIdOrTitle}".`);
  }

  const btn = page.locator(`button[aria-label="${clicked.aria.replace(/"/g, '\\"')}"]`).first();
  await btn.click({ timeout: 5000 });
}

export async function downloadSongFast(
  page: Page,
  songIdOrTitle: string,
  targetStem: string,
  format: AudioFormat = "wav",
  onStarted?: () => void,
): Promise<string[]> {
  const cdp = await getDownloadSession();
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      onStarted?.();
    }
  };

  let targetGuid: string | undefined;
  let armed = false;
  let resolveDone!: (filePath: string) => void;
  let rejectDone!: (err: Error) => void;
  const cdpDone = new Promise<string>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  const onWillBegin = (ev: { guid: string }) => {
    if (!armed || targetGuid || claimedDownloads.has(ev.guid)) return;
    targetGuid = ev.guid;
    claimedDownloads.add(ev.guid);
    releaseOnce();
  };
  const onProgress = (ev: { guid: string; state: string; filePath?: string }) => {
    if (!targetGuid || ev.guid !== targetGuid) return;
    if (ev.state === "completed") {
      resolveDone(ev.filePath || join(DOWNLOAD_DIR, ev.guid));
    } else if (ev.state === "canceled") {
      rejectDone(new Error("Chrome canceled the Flow Music download."));
    }
  };
  cdp.on("Browser.downloadWillBegin", onWillBegin);
  cdp.on("Browser.downloadProgress", onProgress);

  const pollAbort = new AbortController();
  try {
    const beforeFiles = snapshotDownloadFolders();
    const fmtRe = formatMenuLabel(format);
    let triggered = false;
    let lastErr: unknown;

    for (let attempt = 0; attempt < 3 && !triggered; attempt++) {
      try {
        await openMoreMenuForSong(page, songIdOrTitle);
        const dlItem = page.locator('[role="menuitem"]').filter({ hasText: /^Download$/i }).first();
        await dlItem.waitFor({ state: "visible", timeout: 4000 });
        await dlItem.hover();

        const fmtItem = page.locator('[role="menuitem"]').filter({ hasText: fmtRe }).first();
        const subOpened = await fmtItem.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false);
        if (!subOpened) {
          await dlItem.focus().catch(() => {});
          await page.keyboard.press("ArrowRight").catch(() => {});
          await fmtItem.waitFor({ state: "visible", timeout: 3000 });
        }

        armed = true;
        // Direct DOM click avoids Radix submenu hover-close on diagonal mouse travel.
        await fmtItem.evaluate((el) => (el as HTMLElement).click());
        triggered = true;
      } catch (err) {
        lastErr = err;
        await dismissOverlaysFast(page);
        await page.waitForTimeout(250);
      }
    }
    if (!triggered) throw lastErr;

    await dismissOverlaysFast(page);

    // Wait briefly for downloadWillBegin so uiLock can be released while WAV streams.
    await new Promise<void>((r) => {
      const check = setInterval(() => {
        if (released) {
          clearInterval(check);
          r();
        }
      }, 50);
      setTimeout(() => {
        clearInterval(check);
        r();
      }, 4000);
    });
    releaseOnce();

    const file = await Promise.race([cdpDone, pollFallbackDownload(beforeFiles, 180_000, pollAbort.signal)]);
    pollAbort.abort();
    const ext = extensionOf(file);
    if (ext === ".zip") {
      return await unpackArchive(file, targetStem);
    }
    const finalExt = ext === ".bin" ? `.${format === "stems" ? "zip" : format}` : ext;
    const target = `${targetStem}${finalExt}`;
    moveFile(file, target);
    return [target];
  } finally {
    pollAbort.abort();
    releaseOnce();
    cdp.off("Browser.downloadWillBegin", onWillBegin);
    cdp.off("Browser.downloadProgress", onProgress);
    if (targetGuid) claimedDownloads.delete(targetGuid);
    await silencePlayerFast(page);
  }
}

export async function listSongsFast(page: Page, scope: "library" | "session" = "library"): Promise<SongCard[]> {
  await dismissOverlaysFast(page);
  if (scope === "library" && !/\/library\/my-songs/i.test(page.url())) {
    await page.goto(`${FLOW_MUSIC_ORIGIN}/library/my-songs`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1200);
    await silencePlayerFast(page);
  }
  const snap = await snapshotSessionSongs(page);
  return snap.songs;
}

export async function newSessionFast(page: Page): Promise<{ url: string }> {
  await dismissOverlaysFast(page);
  // The unqualified /session redirects to the last conversation, including its songs.
  await page.goto(FLOW_MUSIC_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.locator('button[aria-label="Settings menu"]').waitFor({ timeout: 20000 });
  await page.waitForURL(/\/session\/[0-9a-f-]{36}/i, { timeout: 20000 });
  await page.getByRole("button", { name: "New side chat", exact: true }).last().click();
  await page.waitForURL(/\/session\?side=1/);
  await page.getByRole("button", { name: "Side chat options" }).waitFor({ timeout: 20000 });
  await silencePlayerFast(page);
  await page.getByRole("textbox", { name: "Chat message" }).waitFor({ timeout: 20000 });
  return { url: page.url() };
}
