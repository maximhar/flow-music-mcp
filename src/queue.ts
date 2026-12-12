import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "playwright-core";
import { OUTPUT_ROOT, getMusicPage } from "./chrome.js";
import {
  downloadSongFast,
  ensureSessionComposeFast,
  fillComposeAndSubmitFast,
  getMusicState,
  isPolicyError,
  listSongsFast,
  newSessionFast,
  silencePlayerFast,
  snapshotSessionSongs,
  type AudioFormat,
  type SessionSnapshot,
  type SongCard,
} from "./driver.js";

import { parseTrack, type TrackInput } from "./inputs.js";
import { submitAdvanced, waitForResult, type AdvancedTrack } from "./advanced.js";
export type { TrackInput } from "./inputs.js";

export type JobStatus = "queued" | "submitting" | "rendering" | "downloading" | "done" | "failed" | "cancelled";

export interface JobTimings {
  uiWaitMs?: number;
  submitMs?: number;
  renderMs?: number;
  downloadMs?: number;
  totalMs?: number;
}

export interface Job {
  id: string;
  status: JobStatus;
  project: string;
  outputDir: string;
  fileStem: string;
  songTitle: string;
  songId?: string;
  songUrl?: string;
  sessionUrl?: string;
  params: TrackInput;
  files: string[];
  progress?: string;
  note?: string;
  error?: string;
  attempts: number;
  timings: JobTimings;
  createdAt: string;
  finishedAt?: string;
}

interface ActiveRender {
  job: Job;
  retriesLeft: number;
  deadline: number;
  renderStartedAt: number;
}

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async acquire(): Promise<() => void> {
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    await prev;
    let done = false;
    return () => {
      if (!done) {
        done = true;
        release();
      }
    };
  }
}

export const projectDir = (project: string) => resolve(OUTPUT_ROOT, project.replace(/[^\w.-]+/g, "_"));

const RENDER_TIMEOUT_MS = 5 * 60_000;
const MONITOR_INTERVAL_MS = 900;

export class FlowMusicManager {
  readonly concurrency: number;
  readonly pauseMs: number;
  private jobs = new Map<string, Job>();
  private active = new Map<string, ActiveRender>();
  private claimedSongIds = new Set<string>();
  private baselineSongIds = new Set<string>();
  private uiLock = new AsyncMutex();
  private pumping = false;
  private monitorTimer: NodeJS.Timeout | null = null;
  private lastSubmitAt = 0;

  constructor(opts?: { concurrency?: number; pauseMs?: number }) {
    this.concurrency = Math.max(1, Math.min(6, opts?.concurrency ?? Number(process.env.FLOW_MUSIC_CONCURRENCY ?? 3)));
    this.pauseMs = Math.max(0, opts?.pauseMs ?? Number(process.env.FLOW_MUSIC_PAUSE_MS ?? 0));
  }

  get activeCount(): number {
    return this.list().filter((j) => j.status === "submitting" || j.status === "rendering" || j.status === "downloading").length;
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  view(j: Job) {
    return {
      id: j.id,
      status: j.status,
      project: j.outputDir,
      track: j.fileStem,
      title: j.songTitle,
      song_id: j.songId,
      song_url: j.songUrl,
      session_url: j.sessionUrl,
      mode: "audio_path" in j.params ? "reference" : "mode" in j.params ? j.params.mode : undefined,
      format: j.params.format ?? "wav",
      progress: j.progress,
      files: j.files,
      note: j.note,
      error: j.error,
      timings: j.timings,
    };
  }

  async status(detailed = false) {
    const busy = this.activeCount > 0;
    const flow_music = await this.uiLock.run(() => getMusicState(detailed && !busy));
    return {
      flow_music,
      concurrency: this.concurrency,
      pause_ms: this.pauseMs,
      output_root: OUTPUT_ROOT,
      active_count: this.activeCount,
      jobs: this.list().map((j) => this.view(j)),
    };
  }

  enqueue(project: string, tracks: TrackInput[]): { output_dir: string; jobs: ReturnType<FlowMusicManager["view"]>[] } {
    if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 50) throw new Error("Expected 1–50 tracks.");
    tracks = tracks.map(parseTrack);
    const outDir = projectDir(project);
    const onDisk = existsSync(outDir) ? readdirSync(outDir).map((f) => Number(f.match(/^track-(\d+)/)?.[1] ?? 0)) : [];
    const inQueue = this.list()
      .filter((j) => j.outputDir === outDir)
      .map((j) => Number(j.fileStem.match(/^track-(\d+)/)?.[1] ?? 0));
    const offset = Math.max(0, ...onDisk, ...inQueue);

    const usedStems = new Set(this.list().filter(j => j.outputDir === outDir).map(j => j.fileStem.toLowerCase()));
    const usedTitles = new Set(this.list().map((j) => j.songTitle.toLowerCase()));
    const safeProject = project.replace(/[^\w.-]+/g, "-");
    const created: Job[] = [];

    for (const [i, raw] of tracks.entries()) {
      const id = randomUUID().slice(0, 8);
      let fileStem = raw.title
        ? raw.title.trim().replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || `track-${String(offset + i + 1).padStart(2, "0")}`
        : `track-${String(offset + i + 1).padStart(2, "0")}`;

      if (usedStems.has(fileStem.toLowerCase())) fileStem += "-" + id;
      usedStems.add(fileStem.toLowerCase());
      let songTitle = raw.title?.trim() || `${safeProject}-${fileStem}`;
      if (usedTitles.has(songTitle.toLowerCase())) {
        songTitle = `${songTitle}-${id.slice(0, 4)}`;
      }
      usedTitles.add(songTitle.toLowerCase());

      const job: Job = {
        id,
        status: "queued",
        project,
        outputDir: outDir,
        fileStem,
        songTitle,
        params: raw,
        files: [],
        attempts: 0,
        timings: {},
        createdAt: new Date().toISOString(),
      };
      this.jobs.set(job.id, job);
      created.push(job);
    }

    void this.pump();
    return { output_dir: outDir, jobs: created.map((j) => this.view(j)) };
  }

  cancel(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`No job with id "${id}".`);
    if (job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
    }
    return job;
  }

  retry(ids?: string[]): Job[] {
    const targets = ids ?? this.list().filter((j) => j.status === "failed" || j.status === "cancelled").map((j) => j.id);
    const requeued: Job[] = [];
    for (const id of targets) {
      const job = this.jobs.get(id);
      if (job && (job.status === "failed" || job.status === "cancelled")) {
        job.status = "queued";
        job.error = undefined;
        job.finishedAt = undefined;
        job.progress = undefined;
        job.sessionUrl = job.songId = job.songUrl = undefined;
        requeued.push(job);
      }
    }
    if (!requeued.length) throw new Error("No failed or cancelled jobs to retry.");
    void this.pump();
    return requeued;
  }

  async wait(jobIds?: string[], timeoutSeconds = 40) {
    const pick = () => (jobIds?.length ? jobIds.map((id) => this.jobs.get(id)).filter((j): j is Job => Boolean(j)) : this.list());
    const deadline = Date.now() + Math.min(timeoutSeconds, 40) * 1000;
    const isOpen = (j: Job) => j.status === "queued" || j.status === "submitting" || j.status === "rendering" || j.status === "downloading";

    while (Date.now() < deadline && pick().some(isOpen)) {
      await new Promise((r) => setTimeout(r, 500));
    }
    const jobs = pick();
    return {
      finished: jobs.every((j) => !isOpen(j)),
      active_count: this.activeCount,
      jobs: jobs.map((j) => this.view(j)),
    };
  }

  async listSongs(scope: "library" | "session" = "library"): Promise<SongCard[]> {
    if (this.activeCount > 0 && scope === "library") {
      throw new Error("Generations are active; wait for them to finish before navigating to the library.");
    }
    return this.uiLock.run(async () => {
      const page = await getMusicPage();
      return listSongsFast(page, scope);
    });
  }

  async downloadExisting(
    project: string,
    songs: string[],
    format: AudioFormat = "wav",
  ): Promise<{ dir: string; files: string[] }> {
    if (this.activeCount > 0) {
      throw new Error("Generations are active; wait for them to finish before downloading existing songs.");
    }
    const dir = projectDir(project);
    mkdirSync(dir, { recursive: true });
    let next = Math.max(0, ...readdirSync(dir).map((f) => Number(f.match(/^song-(\d+)/)?.[1] ?? 0))) + 1;
    const files: string[] = [];

    for (const needle of songs) {
      const saved = await this.uiLock.run(async () => {
        const page = await getMusicPage();
        // Check current page first; if not found, check library
        let list = await snapshotSessionSongs(page);
        const matchSong = (s: SongCard) =>
          s.id.toLowerCase() === needle.toLowerCase() || s.title.toLowerCase().startsWith(needle.toLowerCase());
        let found = list.songs.find(matchSong);
        if (!found) {
          const lib = await listSongsFast(page, "library");
          found = lib.find(matchSong);
        }
        if (!found) throw new Error(`No song matching "${needle}" found in session or library.`);
        const safeName = found.title.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || `song-${String(next++).padStart(2, "0")}`;
        const stem = join(dir, safeName);
        return downloadSongFast(page, found.id, stem, format);
      });
      files.push(...saved);
    }
    return { dir, files };
  }

  async newSession() {
    if (this.activeCount > 0) {
      throw new Error("Generations are active; wait for them to finish before starting a new session.");
    }
    return this.uiLock.run(async () => {
      const page = await getMusicPage();
      this.baselineSongIds.clear();
      this.claimedSongIds.clear();
      return newSessionFast(page);
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const inFlight = this.activeCount;
        if (inFlight >= this.concurrency) break;

        const next = this.list().find((j) => j.status === "queued");
        if (!next) break;

        if (this.pauseMs > 0 && this.lastSubmitAt > 0) {
          const wait = this.lastSubmitAt + this.pauseMs - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        }

        if (next.status !== "queued") continue;
        next.status = "submitting";
        this.lastSubmitAt = Date.now();
        next.attempts++;
        void this.submitOne(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runAdvanced(job: Job, track: AdvancedTrack, t0: number) {
    // Producer can rename songs and includes the reference in its conversation.
    // Use a dedicated page per job, never the shared Compose monitor's FIFO.
    const page = await this.uiLock.run(async () => {
      job.timings.uiWaitMs = Date.now() - t0;
      const host = await getMusicPage();
      return host.context().newPage();
    });
    try {
      job.progress = "submitting";
      await submitAdvanced(page, track, job.songTitle);
      job.timings.submitMs = Date.now() - t0;
      const renderStart = Date.now();
      job.status = "rendering";
      job.progress = "generating";
      job.sessionUrl = page.url();
      let song: SongCard;
      try {
        song = await waitForResult(page, "song_id" in track ? track.song_id : undefined);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason.startsWith("Flow Music error:") && !isPolicyError(reason) && (track.retries ?? 0) > 0) {
          track.retries = (track.retries ?? 0) - 1;
          job.note = "Retrying after " + reason;
          job.status = "queued";
          return;
        }
        throw error;
      }
      job.timings.renderMs = Date.now() - renderStart;
      job.songId = song.id;
      job.songUrl = song.url;
      job.songTitle = song.title || job.songTitle;
      job.status = "downloading";
      job.progress = "downloading";
      await this.finalizeDownload(job, song, page);
    } finally {
      if (/\/session\/[0-9a-f-]{36}/i.test(page.url())) job.sessionUrl = page.url();
      await page.close().catch(() => {});
      void this.pump();
    }
  }

  private async submitOne(job: Job): Promise<void> {
    const t0 = Date.now();
    try {
      const params = job.params;
      if ("audio_path" in params || "song_id" in params) {
        await this.runAdvanced(job, params, t0);
        return;
      }
      await this.uiLock.run(async () => {
        const uiStart = Date.now();
        job.timings.uiWaitMs = uiStart - t0;

        const state = await getMusicState(false);
        if (!state.signedIn) throw new Error(state.hint || "Flow Music is not signed in.");

        const page = await getMusicPage();
        await ensureSessionComposeFast(page);

        const before = await snapshotSessionSongs(page);
        if (this.active.size === 0) {
          this.baselineSongIds.clear();
          this.claimedSongIds.clear();
        }
        for (const s of before.songs) {
          this.baselineSongIds.add(s.id);
        }

        // Ensure unique title against already-visible songs in this session
        const existingTitles = new Set(before.songs.map((s) => s.title.toLowerCase()));
        if (existingTitles.has(job.songTitle.toLowerCase())) {
          job.songTitle = `${job.songTitle}-${job.id.slice(0, 4)}`;
        }

        job.progress = "submitting";
        await fillComposeAndSubmitFast(page, {
          ...params,
          title: job.songTitle,
        });

        this.lastSubmitAt = Date.now();
        // If starting from a fresh /session, wait briefly for Flow Music to assign /session/<uuid>
        // before a concurrent job submits into the same session.
        if (!/\/session\/[0-9a-f-]{36}/i.test(page.url())) {
          await page.waitForURL(/\/session\/[0-9a-f-]{36}/i, { timeout: 6000 }).catch(() => {});
        }
        await page.waitForTimeout(500);
        job.timings.submitMs = Date.now() - uiStart;
      });

      job.status = "rendering";
      job.progress = "0%";

      this.active.set(job.id, {
        job,
        retriesLeft: job.params.retries ?? 1,
        deadline: Date.now() + RENDER_TIMEOUT_MS,
        renderStartedAt: Date.now(),
      });

      this.ensureMonitor();
      void this.pump();
    } catch (err) {
      job.status = "failed";
      job.progress = undefined;
      job.error = err instanceof Error ? err.message : String(err);
      job.finishedAt = new Date().toISOString();
      job.timings.totalMs = Date.now() - t0;
      void this.pump();
    }
  }

  private ensureMonitor(): void {
    if (this.monitorTimer || this.active.size === 0) return;
    this.monitorTimer = setTimeout(() => {
      this.monitorTimer = null;
      void this.monitorTick();
    }, MONITOR_INTERVAL_MS);
  }

  private async monitorTick(): Promise<void> {
    if (this.active.size === 0) return;
    try {
      const page = await getMusicPage();
      const snap = await snapshotSessionSongs(page);
      this.reconcile(snap);
    } catch {
      // Transient CDP glitch; next tick retries
    } finally {
      if (this.active.size > 0) this.ensureMonitor();
    }
  }

  private reconcile(snap: SessionSnapshot): void {
    const now = Date.now();
    const activeList = [...this.active.values()];

    // 1. Update progress indicators
    for (const [idx, ar] of activeList.entries()) {
      if (snap.progresses[idx]) {
        ar.job.progress = snap.progresses[idx];
      } else if (snap.progresses[0]) {
        ar.job.progress = snap.progresses[0];
      } else if (snap.busy) {
        ar.job.progress = "generating";
      }
    }

    // 2. Match newly finished songs (not baseline, not already claimed, More options ready)
    const fresh = snap.songs.filter(
      (s) => s.hasMoreBtn && !this.baselineSongIds.has(s.id) && !this.claimedSongIds.has(s.id),
    );

    for (const song of fresh) {
      const owner = this.findOwnerForSong(song, [...this.active.values()]);
      if (!owner) continue;

      this.claimedSongIds.add(song.id);
      this.active.delete(owner.job.id);
      owner.job.songId = song.id;
      owner.job.songUrl = song.url;
      owner.job.timings.renderMs = now - owner.renderStartedAt;
      owner.job.status = "downloading";
      owner.job.progress = "downloading";
      void this.finalizeDownload(owner.job, song);
    }

    // 3. Handle explicit error alerts when page stops being busy
    if (snap.errors.length && !snap.busy && activeList.length === 1) {
      const ar = activeList[0];
      const reason = snap.errors[0];
      this.active.delete(ar.job.id);
      if (!isPolicyError(reason) && ar.retriesLeft > 0) {
        ar.job.status = "queued";
        ar.job.params.retries = ar.retriesLeft - 1;
        ar.job.note = `Retrying after Flow Music error: ${reason}`;
      } else {
        ar.job.status = "failed";
        ar.job.error = reason;
        ar.job.finishedAt = new Date().toISOString();
      }
      void this.pump();
      return;
    }

    // 4. Timeouts
    for (const ar of [...this.active.values()]) {
      if (now > ar.deadline) {
        this.active.delete(ar.job.id);
        ar.job.status = "failed";
        ar.job.error = "Timed out waiting for Flow Music to finish generating.";
        ar.job.finishedAt = new Date().toISOString();
        void this.pump();
      }
    }
  }

  private findOwnerForSong(song: SongCard, activeList: ActiveRender[]): ActiveRender | undefined {
    if (!activeList.length) return undefined;
    const lowerTitle = song.title.toLowerCase();
    // 1. Exact title match (every job assigns a unique title in Details)
    const exact = activeList.find((a) => a.job.songTitle.toLowerCase() === lowerTitle);
    if (exact) return exact;
    // 2. Prefix match
    const prefix = activeList.find(
      (a) => lowerTitle.startsWith(a.job.songTitle.toLowerCase()) || a.job.songTitle.toLowerCase().startsWith(lowerTitle),
    );
    if (prefix) return prefix;
    // 3. Single active job
    if (activeList.length === 1) return activeList[0];
    // 4. Oldest active job (FIFO)
    return activeList.sort((a, b) => a.renderStartedAt - b.renderStartedAt)[0];
  }

  private async finalizeDownload(job: Job, song: SongCard, sourcePage?: Page): Promise<void> {
    const dlStart = Date.now();
    try {
      mkdirSync(job.outputDir, { recursive: true });
      const stem = join(job.outputDir, job.fileStem);
      const format = job.params.format ?? "wav";

      const release = await this.uiLock.acquire();
      try {
        const page = sourcePage ?? await getMusicPage();
        await silencePlayerFast(page);
        const saved = await downloadSongFast(page, song.id, stem, format, release);
        job.files = saved;
      } finally {
        release();
      }

      job.status = "done";
      job.progress = undefined;
      job.finishedAt = new Date().toISOString();
      job.timings.downloadMs = Date.now() - dlStart;
      job.timings.totalMs = Date.now() - new Date(job.createdAt).getTime();
    } catch (err) {
      job.status = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      job.progress = undefined;
      job.finishedAt = new Date().toISOString();
    } finally {
      void this.pump();
    }
  }
}
