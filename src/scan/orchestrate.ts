/**
 * Pure orchestration logic: decide which pages need scanning and split them into batches.
 * Kept free of Forge imports so it is unit-testable.
 */
import type { PageHead } from "../forge/confluencePages";

export const BATCH_SIZE = 20;

export function pagesToScan(heads: PageHead[], scannedVersions: Map<string, number>): PageHead[] {
  return heads.filter((h) => scannedVersions.get(h.id) !== h.version);
}

/**
 * T19d: add the pages marked for a rescan (a cited Jira project was renamed since their scan) to the
 * version diff's result. Only pages that still exist are added, each once.
 */
export function addRescans(heads: PageHead[], todo: PageHead[], rescanIds: string[]): PageHead[] {
  if (rescanIds.length === 0) return todo;
  const wanted = new Set(rescanIds);
  const queued = new Set(todo.map((h) => h.id));
  return [...todo, ...heads.filter((h) => wanted.has(h.id) && !queued.has(h.id))];
}

/** One configured space (`config.spaces` in KVS). `maxPagesPerNight` is an optional per-space cap (T26). */
export interface SpaceConfig {
  spaceId: string;
  spaceKey?: string;
  maxPagesPerNight?: number;
}

/**
 * T26: pages scanned per night across all spaces when the admin set nothing. At ~1,500 Haiku tokens a page
 * (PLAN §5) 500 pages is about $1 of extraction plus Sonnet on the conflicts — a first scan of a large space
 * spreads over several nights instead of one bill. Pages left over stay in the version diff and come next night.
 */
export const DEFAULT_NIGHT_BUDGET = 500;
export const MAX_NIGHT_BUDGET = 5000;

/** `config.pageBudget` from KVS: an integer 1…MAX, as a number or a form-field string; anything else → default. */
export function parseNightBudget(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= MAX_NIGHT_BUDGET ? n : DEFAULT_NIGHT_BUDGET;
}

export interface SpaceDemand {
  spaceId: string;
  /** Pages due tonight (version diff + rename rescans), in listing order. */
  todo: PageHead[];
  maxPagesPerNight?: number;
}

/**
 * Share the night budget across spaces: one page at a time in configuration order, so a space never gets more
 * than one page over any other that still has work, and a small space is scanned in full while a large one
 * takes what is left. A space's own cap bounds its share. Order inside a space is kept, so the pages deferred
 * tonight are the head of tomorrow's list once tonight's leave the version diff.
 */
export function planNight(demands: SpaceDemand[], nightBudget: number): Map<string, PageHead[]> {
  const want = demands.map((d) => {
    const cap = Number.isInteger(d.maxPagesPerNight) && (d.maxPagesPerNight as number) > 0 ? (d.maxPagesPerNight as number) : Infinity;
    return Math.min(d.todo.length, cap);
  });
  const take = demands.map(() => 0);
  let remaining = Math.max(0, Math.floor(nightBudget));
  let progressed = true;
  while (remaining > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < demands.length && remaining > 0; i += 1) {
      if (take[i] < want[i]) {
        take[i] += 1;
        remaining -= 1;
        progressed = true;
      }
    }
  }
  return new Map(demands.map((d, i) => [d.spaceId, d.todo.slice(0, take[i])]));
}

export function batches<T>(items: T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface ScanBatchEvent {
  runId: string;
  spaceId: string;
  spaceKey?: string;
  pageIds: string[];
}
