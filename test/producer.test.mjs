import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";
import { findChromeExecutable } from "../dist/chrome.js";
import { producerPrompt, submitProducer, waitForResult } from "../dist/advanced.js";

test("Producer carries composition and edit requests into chat", () => {
  const song_id = "63afe335-b453-45f1-b231-c8f5deacff25";
  const request = producerPrompt({ prompt: "Waltz", seed: 0, lyrics: "Verse\nChorus", length: 95 }, "Snow");
  for (const text of ["Lyria 4", "Snow", "Waltz", "Seed 0", "Verse\nChorus", "1:35"]) assert.ok(request.includes(text));
  assert.match(producerPrompt({ prompt: "Brass", song_id, mode: "cover", strength: 0 }, "A"), /strength 0 /);
  for (const mode of ["replace", "extend"]) {
    const brief = producerPrompt({ prompt: "Brass", song_id, mode, start_seconds: 0, end_seconds: 8.5 }, "A");
    assert.match(brief, /0s to 8.5s/);
    assert.ok(brief.toLowerCase().includes(mode));
  }
});

test("Flow redirects to old songs, then opens a clean side chat and returns the renamed result", { timeout: 15000 }, async t => {
  const executablePath = findChromeExecutable();
  if (!executablePath) return t.skip("Chrome unavailable");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const old = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const fresh = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  const card = (id, name) => `<div role="button" aria-label="Play ${name}"><a href="/song/${id}">${name}</a><button aria-label="More options for ${name}"></button></div>`;
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `
    <button aria-label="Settings menu">Member</button>
    <button aria-label="New side chat" id="start"></button>
    <main>${card(old, "Old")}</main>
    <aside>${card(old, "Old")}</aside>
    <script>
      history.replaceState(null, "", "/session/${old}");
      const main = document.querySelector("main");
      document.querySelector("#start").onclick = () => {
        history.pushState(null, "", "/session?side=1");
        main.innerHTML = '<button aria-label="Side chat options"></button><textarea aria-label="Chat message"></textarea><button aria-label="Send message" id="send"></button>';
        document.querySelector("#send").onclick = () => {
          history.pushState(null, "", "/session/${fresh}?side=1");
          const text = document.createElement("div");
          text.textContent = document.querySelector("textarea").value;
          main.replaceChildren(text);
          main.insertAdjacentHTML("beforeend", '${card(fresh, "Renamed")}');
        };
      };
    </script>` }));
  await submitProducer(page, { prompt: "Flute", model: "Lyria 4" }, "Original");
  const result = await waitForResult(page);
  assert.equal(result.id, fresh);
  assert.equal(result.title, "Renamed");
});

test("regional vocal rejection stops before submission and reports the reason", { timeout: 10000 }, async t => {
  const executablePath = findChromeExecutable();
  if (!executablePath) return t.skip("Chrome unavailable");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `
    <button aria-label="Settings menu">Member</button>
    <button aria-label="New side chat" onclick="history.pushState(null,'','/session?side=1')"></button>
    <main>
      <button aria-label="Side chat options"></button>
      <textarea aria-label="Chat message"></textarea>
      <button aria-label="Add audio or image"></button>
      <button role="menuitem" onclick="document.querySelector('input').click()">Audio</button>
      <input type="file" onchange="document.querySelector('dialog').showModal()">
      <button aria-label="Remove producer.test.mjs"></button>
      <button aria-label="Send message" onclick="document.title='sent'"></button>
      <dialog>Uploading tracks with vocals is not available in your region.</dialog>
    </main>
    <script>history.replaceState(null, "", "/session/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa");</script>` }));
  await assert.rejects(submitProducer(page, { prompt: "Flute", audio_path: fileURLToPath(import.meta.url) }, "Test"),
    /Vocal uploads are unavailable in this region/);
  assert.notEqual(await page.title(), "sent");
});
