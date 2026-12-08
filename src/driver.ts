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
export type MusicModel = "Lyria 3.5" | "Lyria 3 Pro";

export interface MusicState {
  url: string;
  signedIn: boolean;
  sessionId?: string;
  account?: string;
  model?: string;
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

export interface ComposeSpec {
  prompt: string;
  title: string;
  instrumental?: boolean;
  lyrics?: string;
  model?: string;
  bpm?: number;
  length?: string | number;
  seed?: number;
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
        hasLogin: Boolean(loginBtn),
        account: acctBtn?.innerText?.replace(/\s+/g, " ").trim() || undefined,
        model: modelBtn?.innerText?.replace(/\s+/g, " ").trim() || undefined,
      };
    })
    .catch(() => ({ hasLogin: false, account: undefined, model: undefined }));

  const signedIn = !quick.hasLogin && !/accounts\.google\.com/i.test(url) && Boolean(quick.account);
  const sessionId = sessionIdFromUrl(url);
  const state: MusicState = {
    url,
    signedIn,
    sessionId,
    account: quick.account,
    model: quick.model,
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

async function isComposeExpanded(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const genBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Generate") as HTMLElement | undefined;
      if (!genBtn) return false;
      const rect = genBtn.getBoundingClientRect();
      if (rect.width < 30 || rect.height < 16) return false;
      const panel = genBtn.closest("[data-panel]") as HTMLElement | null;
      if (panel) {
        const size = parseFloat(panel.getAttribute("data-panel-size") || "100");
        const op = parseFloat(getComputedStyle(panel).opacity || "1");
        if (size < 5 || op < 0.2) return false;
      }
      return true;
    })
    .catch(() => false);
}

export async function ensureSessionComposeFast(page: Page): Promise<void> {
  await dismissOverlaysFast(page);
  if (!/\/session(\/|$|\?)/i.test(page.url())) {
    await page.goto(FLOW_MUSIC_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector('button[aria-label="Toggle compose panel"], button[aria-label="Open compose panel"], textarea[aria-label="Sound description"]', {
      timeout: 15_000,
    });
    await silencePlayerFast(page);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    if (await isComposeExpanded(page)) return;
    const toggle = page.locator('button[aria-label="Toggle compose panel"], button[aria-label="Open compose panel"]').first();
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click({ timeout: 5000 });
    }
    const opened = await page
      .waitForFunction(
        () => {
          const genBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Generate") as HTMLElement | undefined;
          if (!genBtn) return false;
          const r = genBtn.getBoundingClientRect();
          if (r.width < 30 || r.height < 16) return false;
          const panel = genBtn.closest("[data-panel]") as HTMLElement | null;
          if (panel) {
            const size = parseFloat(panel.getAttribute("data-panel-size") || "100");
            const op = parseFloat(getComputedStyle(panel).opacity || "1");
            if (size < 5 || op < 0.2) return false;
          }
          return true;
        },
        null,
        { timeout: 3500 },
      )
      .then(() => true, () => false);
    if (opened) return;
    await page.waitForTimeout(250);
  }
  throw new Error("Could not open the Compose panel in Google Flow Music.");
}

async function setSwitchState(page: Page, ariaLabel: string, wantOn: boolean): Promise<void> {
  const sw = page.locator(`button[role="switch"][aria-label="${ariaLabel}"]`).first();
  await sw.waitFor({ state: "visible", timeout: 5000 });
  const cur = (await sw.getAttribute("aria-checked")) === "true";
  if (cur === wantOn) return;
  await sw.scrollIntoViewIfNeeded().catch(() => {});
  await sw.click({ timeout: 5000 });
  await page
    .waitForFunction(
      ({ label, expected }) => {
        const el = document.querySelector(`button[role="switch"][aria-label="${label}"]`);
        return el?.getAttribute("aria-checked") === String(expected);
      },
      { label: ariaLabel, expected: wantOn },
      { timeout: 3000 },
    )
    .catch(() => {});
}

async function expandSectionIfCollapsed(page: Page, sectionName: "Lyrics" | "Sound" | "Details"): Promise<void> {
  const btn = page.locator(`button[aria-label="Expand ${sectionName} section"]`).first();
  if (await btn.isVisible().catch(() => false)) {
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click({ timeout: 4000 });
    await page.waitForTimeout(180);
  }
}

async function setInputValueFast(page: Page, selector: string, text: string): Promise<void> {
  const el = page.locator(selector).first();
  await el.waitFor({ state: "visible", timeout: 5000 });
  await el.scrollIntoViewIfNeeded().catch(() => {});
  await el.click({ timeout: 4000 });
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  if (text.length > 0) {
    await page.keyboard.insertText(text);
  }
}

async function setAdvancedFieldFast(page: Page, labelText: "BPM" | "Length" | "Seed", value?: string): Promise<void> {
  const input = page.locator("label", { hasText: new RegExp(`^${labelText}$`) }).locator("..").locator("input").first();
  if (!(await input.isVisible().catch(() => false))) return;
  await input.scrollIntoViewIfNeeded().catch(() => {});
  await input.click({ timeout: 4000 });
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  if (value !== undefined && value.length > 0) {
    await page.keyboard.insertText(value);
  }
  await input.blur().catch(() => {});
}

async function pickModelFast(page: Page, model: string): Promise<void> {
  const btn = page.locator("label", { hasText: /^Model$/ }).locator("..").locator("button").first();
  await btn.waitFor({ state: "visible", timeout: 5000 });
  const current = (await btn.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  if (current.toLowerCase().includes(model.toLowerCase())) return;

  await btn.scrollIntoViewIfNeeded().catch(() => {});
  await btn.click({ timeout: 4000 });
  const items = page.locator('[role="menuitem"]');
  await items.first().waitFor({ state: "visible", timeout: 4000 });

  const clicked = await page.evaluate((target) => {
    const needle = target.toLowerCase();
    const list = [...document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];
    const match = list.find((el) => (el.innerText || "").toLowerCase().includes(needle));
    if (!match) return { ok: false as const, available: list.map((el) => (el.innerText || "").replace(/\s+/g, " ").trim()) };
    match.click();
    return { ok: true as const, picked: (match.innerText || "").replace(/\s+/g, " ").trim() };
  }, model);

  if (!clicked.ok) {
    await dismissOverlaysFast(page);
    throw new Error(`Model "${model}" not found. Available: ${clicked.available.join(", ")}`);
  }

  await page
    .waitForFunction(
      (needle) => {
        const label = [...document.querySelectorAll("label")].find((l) => l.textContent?.trim() === "Model");
        const b = label?.parentElement?.querySelector("button") as HTMLElement | null;
        return Boolean(b && b.innerText.toLowerCase().includes(needle));
      },
      model.toLowerCase(),
      { timeout: 3000 },
    )
    .catch(() => {});
}

async function setTitleFast(page: Page, title: string): Promise<void> {
  await expandSectionIfCollapsed(page, "Details");
  const focused = await page.evaluate(() => {
    const genBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Generate");
    let root = genBtn?.parentElement;
    while (root && !root.innerText.includes("Lyrics")) root = root.parentElement;
    if (!root) return false;
    const tas = [...root.querySelectorAll("textarea")] as HTMLTextAreaElement[];
    const titleTa = tas.find((ta) => !ta.getAttribute("aria-label") || /title/i.test(ta.getAttribute("aria-label") || ""));
    if (!titleTa) return false;
    titleTa.scrollIntoView({ block: "nearest" });
    titleTa.focus();
    return true;
  });
  if (!focused) throw new Error("Could not find the Title field inside the Details section.");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  if (title.trim()) {
    await page.keyboard.insertText(title.trim());
  }
}

export async function fillComposeAndSubmitFast(page: Page, spec: ComposeSpec): Promise<void> {
  await ensureSessionComposeFast(page);

  const instrumental = Boolean(spec.instrumental);
  await expandSectionIfCollapsed(page, "Lyrics");
  await setSwitchState(page, "Toggle instrumental mode", instrumental);
  if (!instrumental) {
    const lyricsText = (spec.lyrics ?? "").trim();
    const lyricsVisible = await page.locator('textarea[aria-label="Lyrics"]').first().isVisible().catch(() => false);
    if (lyricsVisible) {
      await setInputValueFast(page, 'textarea[aria-label="Lyrics"]', lyricsText);
    }
  }

  await expandSectionIfCollapsed(page, "Sound");
  const cleanPrompt = spec.prompt.replace(/\s*\n+\s*/g, " ").trim();
  await setInputValueFast(page, 'textarea[aria-label="Sound description"]', cleanPrompt);

  const needsAdvanced =
    spec.bpm !== undefined || spec.length !== undefined || spec.seed !== undefined || Boolean(spec.model);
  const advWasOn =
    (await page.locator('button[role="switch"][aria-label="Toggle advanced sound mode"]').first().getAttribute("aria-checked")) === "true";

  if (needsAdvanced || advWasOn) {
    await setSwitchState(page, "Toggle advanced sound mode", true);
    await setAdvancedFieldFast(page, "BPM", spec.bpm !== undefined ? String(spec.bpm) : "");
    await setAdvancedFieldFast(page, "Length", spec.length !== undefined ? formatLengthInput(spec.length) : "");
    await setAdvancedFieldFast(page, "Seed", spec.seed !== undefined ? String(spec.seed) : "");
    if (spec.model) {
      await pickModelFast(page, spec.model);
    }
    if (!needsAdvanced) {
      await setSwitchState(page, "Toggle advanced sound mode", false);
    }
  }

  await setTitleFast(page, spec.title);

  const genBtn = page.getByRole("button", { name: /^Generate$/i }).first();
  await genBtn.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForFunction(
    () => {
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Generate") as HTMLButtonElement | undefined;
      return Boolean(b && !b.disabled);
    },
    null,
    { timeout: 5000 },
  );

  await genBtn.click({ timeout: 5000 });
  await silencePlayerFast(page);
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
  await page.goto(FLOW_MUSIC_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await silencePlayerFast(page);
  await ensureSessionComposeFast(page);
  return { url: page.url() };
}
