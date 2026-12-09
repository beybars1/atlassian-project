/**
 * Scheduled trigger (daily). Lists pages in every configured space, diffs against the last scan,
 * adds pages whose cited Jira project was renamed since their scan (T19d), shares the night's page
 * budget across the spaces (T26) and enqueues batches for the worker. Must be idempotent: Forge may
 * invoke a trigger twice.
 */
import { Queue } from "@forge/events";
import { kvs } from "@forge/kvs";
import type { Clients } from "../checks/types";
import { listPageHeads } from "../forge/confluencePages";
import { addRescans, batches, pagesToScan, parseNightBudget, planNight, type ScanBatchEvent, type SpaceConfig, type SpaceDemand } from "../scan/orchestrate";
import { renameRescanPageIds } from "../scan/renameRescan";
import type { Repo } from "../db/repo";
import { emptyUsage } from "../llm/cost";

export type { SpaceConfig } from "../scan/orchestrate";

const queue = new Queue({ key: "scan-batch" });

export interface NightlyResult {
  spaces: number;
  batches: number;
  pages: number;
  rescans: number;
  /** Pages due tonight but left for a later night by the budget (T26). */
  deferred: number;
  budget: number;
}

export async function runNightly(repo: Repo, clients: Clients): Promise<NightlyResult> {
  const spaces = ((await kvs.get("config.spaces")) as SpaceConfig[] | undefined) ?? [];
  const budget = parseNightBudget(await kvs.get("config.pageBudget"));
  const runId = new Date().toISOString().slice(0, 10); // one run per day per install → dedupes double-fires
  let totalBatches = 0;
  let totalPages = 0;
  let totalRescans = 0;
  let totalDeferred = 0;

  // Pass 1: what every space is due. The budget is shared across spaces, so all demands come first.
  const demands: Array<SpaceDemand & { space: SpaceConfig; pagesSeen: number }> = [];
  for (const s of spaces) {
    const heads = await listPageHeads(s.spaceId);
    const scanned = await repo.getScannedVersions(s.spaceId);
    const changed = pagesToScan(heads, scanned);
    // Pages nobody edited since a rename in a Jira project they cite (T19d). Never throws; empty on any Jira trouble.
    const rescanIds = await renameRescanPageIds(repo, clients, s.spaceId);
    const todo = addRescans(heads, changed, rescanIds);
    const rescans = todo.length - changed.length;
    if (rescans > 0) console.log(`space ${s.spaceId}: ${rescans} page(s) rescanned after a Jira rename`);
    totalRescans += rescans;
    demands.push({ spaceId: s.spaceId, todo, maxPagesPerNight: s.maxPagesPerNight, space: s, pagesSeen: heads.length });
  }

  // Pass 2: tonight's share per space. What is left stays in the version diff (or the rename list) for tomorrow.
  const plan = planNight(demands, budget);
  for (const d of demands) {
    const tonight = plan.get(d.spaceId) ?? [];
    const deferred = d.todo.length - tonight.length;
    if (deferred > 0) console.log(`space ${d.spaceId}: ${deferred} of ${d.todo.length} due page(s) deferred to a later night (budget ${budget})`);
    totalDeferred += deferred;
    await repo.startRun({
      id: `${runId}:${d.spaceId}`,
      spaceId: d.spaceId,
      startedAt: new Date().toISOString(),
      pagesSeen: d.pagesSeen,
      pagesScanned: 0,
      usage: emptyUsage(),
    });
    for (const b of batches(tonight)) {
      const event: ScanBatchEvent = { runId, spaceId: d.spaceId, spaceKey: d.space.spaceKey, pageIds: b.map((p) => p.id) };
      await queue.push({ body: event as unknown as Record<string, unknown> });
      totalBatches += 1;
      totalPages += b.length;
    }
  }
  return { spaces: spaces.length, batches: totalBatches, pages: totalPages, rescans: totalRescans, deferred: totalDeferred, budget };
}
