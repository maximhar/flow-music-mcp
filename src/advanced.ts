import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "playwright-core";
import { FLOW_MUSIC_ORIGIN, FLOW_MUSIC_URL, installNoAutoplayGuard } from "./chrome.js";
import { formatLengthInput, type SongCard } from "./driver.js";
import type { TrackInput } from "./inputs.js";

type Reference = Extract<TrackInput, { audio_path: string }>;
type Remix = Extract<TrackInput, { song_id: string }>;
export type AdvancedTrack = Reference | Remix;

export function referencePrompt(track: Reference, title: string): string {
  return [
    "Generate one finished song now using the attached audio as a musical reference.",
    "Use Lyria 3.5. Title: " + title + ".",
    track.instrumental ? "Instrumental only, no vocals." : "",
    track.bpm ? track.bpm + " BPM." : "",
    track.length ? "Target length " + formatLengthInput(track.length) + "." : "",
    track.prompt,
  ].filter(Boolean).join(" ");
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

async function submitReference(page: Page, track: Reference, title: string) {
  await page.goto(FLOW_MUSIC_URL, { waitUntil: "domcontentloaded" });
  await withReference(track, async file => {
    await page.getByRole("button", { name: "Add audio or image" }).click();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("menuitem", { name: /^Audio Use/ }).click(),
    ]);
    await chooser.setFiles(file);
    const attached = page.getByRole("button", { name: "Remove " + basename(file), exact: true });
    await attached.waitFor();
    await page.getByRole("textbox", { name: "Chat message" }).fill(referencePrompt(track, title));
    const send = page.getByRole("button", { name: "Send message" });
    await send.click({ trial: true, timeout: 60000 });
    if (!await attached.isVisible()) throw new Error("Audio attachment was lost before submission.");
    await send.click();
    await page.waitForURL(/\/session\/[0-9a-f-]{36}/i, { waitUntil: "commit", timeout: 30000 });
  });
}

function stamp(seconds: number) {
  const tenths = Math.round(seconds * 10);
  return Math.floor(tenths / 600) + ":" + ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
}

async function selectRange(page: Page, start: number, end: number) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const fields = dialog.getByRole("textbox");
  const [m, s] = (await fields.first().inputValue()).split(":").map(Number);
  // Move the far boundary first if the new interval is to the right of the default.
  for (const i of (end > m * 60 + s + 1 ? [1, 0] : [0, 1])) {
    const field = fields.nth(i);
    await field.fill(stamp(i === 0 ? start : end));
    await field.press("Enter");
    await field.blur();
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  // Flow rounds dialog values to whole seconds and may clamp an invalid selection.
  // Read back the tenths on the timeline before allowing a paid submission.
  for (const value of [start, end]) {
    const label = page.getByText(stamp(value), { exact: true }).first();
    await label.waitFor({ state: "attached", timeout: 3000 }).catch(() => {
      throw new Error("Flow did not confirm the requested timeline selection at " + stamp(value));
    });
  }
}

async function expand(page: Page, name: string) {
  const toggle = page.getByRole("button", { name: "Expand " + name + " section", exact: true });
  if (await toggle.isVisible()) await toggle.click();
}

export async function prepareRemix(page: Page, track: Remix, title: string) {
  await page.goto(FLOW_MUSIC_ORIGIN + "/song/" + track.song_id, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Remix", exact: true }).click();
  const name = track.mode[0].toUpperCase() + track.mode.slice(1);
  await page.getByRole("menuitem", { name, exact: true }).click();
  const instruction = page.getByRole("textbox", { name: "Instruction", exact: true });
  await instruction.waitFor();
  await page.getByRole("combobox").filter({ hasText: new RegExp("^" + name + "$", "i") }).waitFor({ timeout: 5000 });
  if (track.mode === "cover") {
    const slider = page.getByRole("slider").first();
    const strength = track.strength ?? 0.5;
    const steps = Math.round((strength - Number(await slider.getAttribute("aria-valuenow"))) * 100);
    for (let i = 0; i < Math.abs(steps); i++) await slider.press(steps > 0 ? "ArrowRight" : "ArrowLeft");
    if (await slider.getAttribute("aria-valuenow") !== String(strength)) throw new Error("Cover strength was not applied.");
  } else {
    await selectRange(page, track.start_seconds!, track.end_seconds!);
  }
  await instruction.fill(track.prompt);
  if (track.seed !== undefined) {
    await expand(page, "Advanced");
    const seed = page.getByRole("textbox", { name: "Auto", exact: true });
    await seed.fill(String(track.seed));
    await seed.blur();
    if (await seed.inputValue() !== String(track.seed)) throw new Error("Flow did not accept the requested seed.");
  }
  await expand(page, "Details");
  const titleField = page.getByRole("textbox", { name: "", exact: true });
  await titleField.fill(title);
  await titleField.blur();
  if (await titleField.inputValue() !== title || await instruction.inputValue() !== track.prompt) {
    throw new Error("Flow changed the remix title or instruction before submission.");
  }
}

export async function submitAdvanced(page: Page, track: AdvancedTrack, title: string) {
  page.setDefaultTimeout(20000);
  await installNoAutoplayGuard(page);
  if ("audio_path" in track) return submitReference(page, track, title);
  await prepareRemix(page, track, title);
  await page.getByRole("button", { name: "Generate", exact: true }).click();
}

// Each job owns a new session. Ignore the global player, source attachments and chat links.
export async function waitForResult(page: Page, sourceId?: string): Promise<SongCard> {
  const main = page.locator("main");
  const card = main.locator('[role="button"][aria-label^="Open details for "]')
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
