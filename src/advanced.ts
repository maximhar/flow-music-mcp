import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { Locator, Page } from "playwright-core";
import { FLOW_MUSIC_ORIGIN, installNoAutoplayGuard } from "./chrome.js";
import { formatLengthInput, newSessionFast, type SongCard } from "./driver.js";
import type { TrackInput } from "./inputs.js";

type Reference = Extract<TrackInput, { audio_path: string }>;
export function producerPrompt(track: TrackInput, title: string): string {
  const model = ("model" in track && track.model) || "Lyria 4";
  const request = [
    "Generate one finished song now. Use " + model + ". Title: " + title + ".",
    "Do not autoplay.",
  ];
  if ("song_id" in track) {
    if (track.mode === "cover") {
      request.push("Cover the attached song. Transformation strength " + (track.strength ?? 0.5) + " (0 similar, 1 different).");
    } else {
      const range = track.start_seconds + "s to " + track.end_seconds + "s";
      request.push(track.mode === "replace"
        ? "Replace only the region from " + range + " of the attached song. Preserve everything outside it."
        : "Extend the attached song from " + range + ". Preserve the audio before the start point.");
    }
  } else {
    if ("audio_path" in track) request.push("Use the attached audio as a musical reference.");
    if (track.instrumental) request.push("Instrumental only, no vocals.");
    if (track.bpm) request.push(track.bpm + " BPM.");
    if (track.length) request.push("Target length " + formatLengthInput(track.length) + ".");
  }
  if ("seed" in track && track.seed !== undefined) request.push("Seed " + track.seed + ".");
  request.push(track.prompt);
  if ("lyrics" in track && track.lyrics && !track.instrumental) request.push("Sing these lyrics exactly:\n" + track.lyrics);
  return request.join(" ");
}

// Keep the original local when requesting a clip. Never fall back to a full upload.
export async function withReference<T>(track: Reference, use: (file: string) => Promise<T>): Promise<T> {
  const { audio_path, clip_start_seconds: start, clip_end_seconds: end } = track;
  if (start === undefined && end === undefined) return use(audio_path);
  if (start === undefined || end === undefined || !(end > start) || end - start > 200) {
    throw new Error("Invalid reference clip bounds.");
  }
  const folder = await mkdtemp(join(tmpdir(), "flow-reference-"));
  const file = join(folder, "motif.wav");
  try {
    await promisify(execFile)("ffmpeg", [
      "-nostdin", "-v", "error", "-protocol_whitelist", "file",
      "-format_whitelist", "wav,mp3,mov,ogg,flac,aac,matroska,webm",
      "-ss", String(start), "-i", audio_path, "-t", String(end - start),
      "-map", "0:a:0", "-map_metadata", "-1", "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", file,
    ], { windowsHide: true, timeout: 60000 });
    const { size } = await stat(file);
    if (size <= 100 || size > 40_000_000 || size < (end - start - 0.05) * 192000) {
      throw new Error("The requested reference clip exceeds the audio duration or 40 MB upload limit.");
    }
    return await use(file);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export async function submitProducer(page: Page, track: TrackInput, title: string) {
  page.setDefaultTimeout(20000);
  await installNoAutoplayGuard(page);
  const chat = page.getByRole("textbox", { name: "Chat message", exact: true });
  const send = async (attachment?: Locator, rejection?: Locator) => {
    await chat.waitFor();
    if (!await page.getByRole("button", { name: "Side chat options" }).isVisible()) {
      throw new Error("Expected an isolated Producer side chat. No message sent.");
    }
    const checkUpload = async (ready: Promise<void>) => {
      if (!rejection) return ready;
      const blocked = await Promise.race([
        ready.then(() => false),
        rejection.waitFor({ timeout: 0 }).then(() => true),
      ]);
      if (blocked || await rejection.isVisible()) {
        throw new Error("Flow rejected the audio reference. Vocal uploads are unavailable in this region. Use a text prompt or an instrumental recording.");
      }
    };
    if (attachment) await checkUpload(attachment.waitFor());
    if (await page.locator('main a[href*="/song/"]').count() || await chat.inputValue()) {
      throw new Error("Producer opened an existing conversation or draft. No message sent.");
    }
    const message = producerPrompt(track, title);
    await chat.fill(message);
    const button = page.getByRole("button", { name: "Send message", exact: true });
    await checkUpload(button.click({ trial: true, timeout: 60000 }));
    if (attachment && !await attachment.isVisible()) throw new Error("Attachment lost before submission.");
    await button.click();
    await page.waitForURL(url => /^\/session\/[0-9a-f-]{36}$/i.test(url.pathname) && url.searchParams.get("side") === "1", { waitUntil: "commit", timeout: 30000 });
    await page.locator("main").getByText(message, { exact: true }).first().waitFor({ timeout: 30000 });
  };

  await newSessionFast(page);
  if ("song_id" in track) {
    // The standalone song's Remix button redirects to the shared main chat.
    // Use the UUID in the side chat library, even when titles are duplicated.
    const panel = page.locator("[data-library-panel]");
    if (!await panel.isVisible()) await page.locator("main").getByRole("button", { name: "Library", exact: true }).click();
    const row = panel.locator('[data-clip-row]').filter({ has: page.locator('a[href="/song/' + track.song_id + '"]') });
    await panel.locator("[data-clip-row]").first().waitFor({ state: "attached" });
    if (!await row.count()) {
      // Only recent items are mounted. Search by title, then verify the UUID again.
      const detail = await page.context().newPage();
      let name: string;
      try {
        await installNoAutoplayGuard(detail);
        await detail.goto(FLOW_MUSIC_ORIGIN + "/song/" + track.song_id, { waitUntil: "domcontentloaded" });
        await detail.getByRole("button", { name: "Remix", exact: true }).waitFor();
        name = (await detail.title()).replace(/ by [^\n]+$/, "");
      } finally {
        await detail.close();
      }
      const search = panel.locator('input[aria-label="Search"]');
      if (!await search.isVisible()) await panel.getByRole("button", { name: "Search", exact: true }).click();
      await search.fill(name);
    }
    await row.locator('button[aria-label^="Remix "]').press("Enter");
    return send(page.getByRole("button", { name: "Remove remix song", exact: true }));
  }
  if (!("audio_path" in track)) return send();
  await withReference(track, async file => {
    await page.getByRole("button", { name: "Add audio or image" }).click();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("menuitem", { name: /^Audio(?: Use.*)?$/i }).click(),
    ]);
    await chooser.setFiles(file);
    // Flow can briefly show an attachment before rejecting the upload. Stop at
    // the dialog even if the send button becomes enabled underneath it.
    const rejection = page.getByText(/uploading tracks with vocals is not available in your region/i).first();
    await send(page.getByRole("button", { name: "Remove " + basename(file), exact: true }), rejection);
  });
}

// Each job owns a new session. Ignore the global player, source attachments and chat links.
export async function waitForResult(page: Page, sourceId?: string): Promise<SongCard> {
  const main = page.locator("main");
  const card = main.locator('[role="button"]:is([aria-label^="Play "], [aria-label^="Open details for "])')
    .filter({ has: page.locator('button[aria-label^="More options for "]') })
    .filter({ has: page.locator('a[href*="/song/"]') });
  const result = sourceId ? card.filter({ hasNot: page.locator('a[href*="/song/' + sourceId + '"]') }) : card;
  const error = page.locator('[data-sonner-toast][data-type="error"], .toast-error')
    .or(main.getByText(/generation failed|failed to generate|couldn.t generate|not enough credits|violates our/i));
  await result.or(error).first().waitFor({ timeout: 300000 });
  if (!await result.count()) throw new Error("Flow Music error: " + await error.first().innerText());
  if (await result.count() !== 1) throw new Error("Flow returned multiple songs. Inspect the session before downloading.");
  const link = result.locator('a[href*="/song/"]').first();
  const url = new URL((await link.getAttribute("href"))!, FLOW_MUSIC_ORIGIN);
  const id = url.pathname.match(/^\/song\/([0-9a-f-]{36})$/i)?.[1];
  if (!id || id === sourceId) throw new Error("Could not identify the new song.");
  return { id, url: url.href, title: (await link.innerText()).trim(), hasMoreBtn: true };
}
