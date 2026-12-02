// The job journal: one append-only JSON Lines file per job, under
// <dataRoot>/journal/<jobId>.jsonl. Each step is one appended line, so a crash
// in the middle of a write can only damage the last line, which the reader
// skips. Earlier lines are never rewritten.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { isJobId } from "./ids.js";
import { isOpen } from "./state-machine.js";

export class Journal {
  /** @param {{dataRoot: string}} opts */
  constructor({ dataRoot }) {
    if (!dataRoot) throw new Error("Journal requires an explicit dataRoot");
    this.journalDir = path.join(dataRoot, "journal");
  }

  #fileFor(jobId) {
    // Checked here too, so no caller can turn an id into a path of its choosing.
    if (!isJobId(jobId)) throw new Error("not a job id");
    return path.join(this.journalDir, `${jobId}.jsonl`);
  }

  /** Append one line. `record` carries the job's `state`; `ts` is added here. */
  checkpoint(jobId, record) {
    const file = this.#fileFor(jobId);
    mkdirSync(this.journalDir, { recursive: true });
    // After a torn last line, start a fresh one so this record stays readable.
    const torn = existsSync(file) && !readFileSync(file, "utf8").endsWith("\n");
    const entry = JSON.stringify({ ts: new Date().toISOString(), ...record });
    appendFileSync(file, `${torn ? "\n" : ""}${entry}\n`, "utf8");
  }

  /** Every complete record for a job, oldest first. Damaged lines are skipped. */
  readCheckpoints(jobId) {
    const file = this.#fileFor(jobId);
    if (!existsSync(file)) return [];
    const records = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // A half-written line left by a crash.
      }
    }
    return records;
  }

  lastCheckpoint(jobId) {
    return this.readCheckpoints(jobId).at(-1) ?? null;
  }

  /** Every job that has a journal file. */
  listJobIds() {
    if (!existsSync(this.journalDir)) return [];
    return readdirSync(this.journalDir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => name.slice(0, -".jsonl".length))
      .filter(isJobId);
  }

  /** Jobs that were never finished or cancelled. */
  findInterrupted() {
    const result = [];
    for (const jobId of this.listJobIds()) {
      const last = this.lastCheckpoint(jobId);
      if (last && isOpen(last.state)) result.push({ jobId, lastState: last.state, lastTs: last.ts });
    }
    return result;
  }
}
