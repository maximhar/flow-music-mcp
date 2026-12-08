import { execFile } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function extensionOf(file: string): string {
  const head = Buffer.alloc(16);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 16, 0);
  } finally {
    closeSync(fd);
  }
  const ascii0_4 = head.subarray(0, 4).toString("latin1");
  const ascii4_8 = head.subarray(4, 8).toString("latin1");
  const ascii8_12 = head.subarray(8, 12).toString("latin1");

  if (ascii0_4 === "RIFF" && ascii8_12 === "WAVE") return ".wav";
  if (ascii0_4 === "fLaC") return ".flac";
  if (ascii0_4 === "OggS") return ".ogg";
  if (ascii0_4.startsWith("ID3") || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return ".mp3";
  if (ascii4_8 === "ftyp") {
    const brand = ascii8_12.toLowerCase();
    if (brand.startsWith("m4a") || brand.startsWith("mp42") || brand.startsWith("isom")) return ".m4a";
    return ".mp4";
  }
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  return ".bin";
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile() && !entry.name.startsWith(".")) out.push(full);
  }
  return out;
}

export async function extractZip(zip: string, dest: string): Promise<string[]> {
  mkdirSync(dest, { recursive: true });
  try {
    await execFileAsync("tar", ["-xf", zip, "-C", dest]);
  } catch {
    await execFileAsync("unzip", ["-oq", zip, "-d", dest]);
  }
  return listFilesRecursive(dest);
}

export async function unpackArchive(zip: string, targetStem: string): Promise<string[]> {
  const work = mkdtempSync(join(tmpdir(), "ffmm-zip-"));
  try {
    const files = (await extractZip(zip, work)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const out: string[] = [];
    for (const [i, p] of files.entries()) {
      const dest = `${targetStem}-stem-${String(i + 1).padStart(2, "0")}${extensionOf(p)}`;
      moveFile(p, dest);
      out.push(dest);
    }
    moveFile(zip, `${targetStem}.zip`);
    if (!out.length) throw new Error("Flow Music returned an empty ZIP archive.");
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function moveFile(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    rmSync(src, { force: true });
  }
}
