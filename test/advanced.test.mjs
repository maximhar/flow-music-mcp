import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { producerPrompt, withReference } from "../dist/advanced.js";
import { FlowMusicManager } from "../dist/queue.js";

test("reference brief includes musical constraints without disclosing local paths", () => {
  const request = producerPrompt({
    audio_path: "/private/demo.wav", prompt: "Keep the first four bars.", instrumental: true,
    bpm: 63, length: 150,
  }, "Orbit");
  for (const fragment of ["Orbit", "Instrumental", "63 BPM", "2:30", "Keep the first four bars."]) {
    assert.ok(request.includes(fragment));
  }
  assert.doesNotMatch(request, /private|demo.wav/);
});

test("reject a malformed batch before queuing any paid jobs", () => {
  const manager = new FlowMusicManager();
  assert.throws(() => manager.enqueue("demo", [{ prompt: "First" }, { prompt: "Second", audio_path: "relative.mp3" }]));
  assert.equal(manager.list().length, 0);
});

test("clip selection yields only the requested audio and cleans up even on failure", async t => {
  if (spawnSync("ffmpeg", ["-version"]).error) return t.skip("FFmpeg unavailable");
  const dir = mkdtempSync(join(tmpdir(), "flow-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const audio_path = join(dir, "source with spaces.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-af", "adelay=1000", audio_path]);
  const track = { audio_path, clip_start_seconds: 1.1, clip_end_seconds: 1.6, prompt: "Test" };
  let path;
  await assert.rejects(withReference(track, async file => {
    path = file;
    const bytes = readFileSync(file);
    assert.ok(bytes.length > 96000 && bytes.length < 96200);
    assert.ok(bytes.subarray(200).some(x => x !== 0), "the first second was silence");
    throw new Error("upload cancelled");
  }), /upload cancelled/);
  assert.ok(path && !existsSync(path));
  await assert.rejects(withReference({ ...track, clip_end_seconds: 4 }, async () => assert.fail()), /exceeds/);
  assert.ok(existsSync(audio_path));
});

test("stdio advertises reference and remix inputs, rejects malformed calls without Chrome", async t => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.match(JSON.stringify(tools.find(t => t.name === "music_generate").inputSchema), /Lyria 4/);
  for (const [name, field] of [["music_generate", "clip_start_seconds"], ["music_remix", "strength"]]) {
    const tool = tools.find(t => t.name === name);
    assert.ok(JSON.stringify(tool.inputSchema).includes(field));
    const result = await client.callTool({ name, arguments: {
      project: "test", tracks: [{ prompt: "sample", [field]: 2 }],
    } });
    assert.equal(result.isError, true);
  }
  const result = await client.callTool({ name: "music_generate", arguments: {
    project: "test", tracks: [{ prompt: "sample", audio_path: join(tmpdir(), "missing-file-786302.wav") }],
  } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /ENOENT/);
});
