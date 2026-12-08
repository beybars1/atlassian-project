/**
 * Forge entry points. Handlers referenced from manifest.yml.
 */
import Resolver from "@forge/resolver";
import { kvs } from "@forge/kvs";
import { chat, list } from "@forge/llm";
import { forgeClients } from "./forge/clients";
import { ForgeSqlRepo, migrate } from "./db/forgeSqlRepo";
import type { FindingStatus } from "./db/repo";
import { forgeLlmClient } from "./llm/client";
import { parseStaleThresholds } from "./checks/staleByType";
import { costRows } from "./ui/costReport";
import { latestRunStart } from "./digest/digest";
import { bylinePageIdFromContext, bylineStatus, contentIdFromPayload } from "./ui/bylineSummary";
import { runNightly, type SpaceConfig } from "./triggers/nightly";
import { scanBatch as scanBatchImpl } from "./workers/scanBatch";
import { parseNightBudget, type ScanBatchEvent } from "./scan/orchestrate";

const repo = new ForgeSqlRepo();
const llm = forgeLlmClient({ chat, list, log: (line) => console.log(line) });

/** Check 5 thresholds: admin values from KVS merged over the code defaults. */
const staleThresholds = async () => parseStaleThresholds(await kvs.get("config.staleDays"));

export async function nightly() {
  await migrate();
  const result = await runNightly(repo, forgeClients());
  console.log("nightly", JSON.stringify(result));
}

// Consumer resolver: manifest `consumer.resolver.method: scan`
const consumer = new Resolver();
consumer.define("scan", async ({ payload }) => {
  await migrate();
  const scanned = await scanBatchImpl(payload as ScanBatchEvent, repo, forgeClients(), {
    llm,
    staleThresholds: await staleThresholds(),
  });
  return { scanned };
});
export const scanBatch = consumer.getDefinitions();

// UI resolver for the dashboard
const ui = new Resolver();
ui.define("getSpaces", async () => ((await kvs.get("config.spaces")) as SpaceConfig[] | undefined) ?? []);
ui.define("setSpaces", async ({ payload }) => {
  await kvs.set("config.spaces", (payload as { spaces: SpaceConfig[] }).spaces);
  return { ok: true };
});
// T26: pages scanned per night across all spaces; the resolver validates and returns what it stored.
ui.define("getPageBudget", async () => parseNightBudget(await kvs.get("config.pageBudget")));
ui.define("setPageBudget", async ({ payload }) => {
  const budget = parseNightBudget((payload as { budget: unknown }).budget);
  await kvs.set("config.pageBudget", budget);
  return budget;
});
ui.define("getStaleDays", async () => staleThresholds());
ui.define("setStaleDays", async ({ payload }) => {
  const parsed = parseStaleThresholds((payload as { staleDays: unknown }).staleDays);
  await kvs.set("config.staleDays", parsed);
  return parsed;
});
ui.define("topFindings", async ({ payload }) => {
  await migrate();
  const { spaceId, limit = 20, status = "open" } = payload as { spaceId: string; limit?: number; status?: FindingStatus };
  if (status !== "open" && status !== "dismissed") throw new Error(`unknown status: ${String(status)}`);
  return repo.findingsByStatus(spaceId, status, Math.min(limit, 100));
});
// New since the last scan (T24): the dashboard's view of the digest. `since` is the start of the
// newest run of the space; without a run there is nothing new.
ui.define("newFindings", async ({ payload }) => {
  await migrate();
  const { spaceId, limit = 20 } = payload as { spaceId: string; limit?: number };
  const since = latestRunStart(await repo.recentRuns(spaceId, 5));
  if (!since) return { since: undefined, rows: [] };
  return { since, rows: await repo.newFindings(spaceId, since, Math.min(limit, 100)) };
});
ui.define("setFindingStatus", async ({ payload }) => {
  await migrate();
  const { id, status } = payload as { id: string; status: FindingStatus };
  if (status !== "open" && status !== "dismissed") throw new Error(`unknown status: ${String(status)}`);
  return { ok: await repo.setFindingStatus(String(id), status) };
});
ui.define("recentRuns", async ({ payload }) => {
  await migrate();
  const { spaceId, limit = 10 } = payload as { spaceId: string; limit?: number };
  return costRows(await repo.recentRuns(spaceId, Math.min(limit, 50)));
});
ui.define("runNow", async () => {
  await migrate();
  return runNightly(repo, forgeClients());
});
export const resolver = ui.getDefinitions();

// Byline item (T19). Its own resolver, read-only: every page viewer reaches it, and the dashboard's
// resolver has write methods (spaces, thresholds, "Scan now") that must stay out of their reach.
const bylineUi = new Resolver();
bylineUi.define("bylineStatus", async ({ context }) => {
  // The page id comes from the trusted resolver context (the page the byline is rendered on), never
  // from the payload: a payload id would let any viewer read another page's findings (PR #9 review).
  const pageId = bylinePageIdFromContext({ context });
  if (!pageId) throw new Error("bylineStatus: no content id in the resolver context");
  await migrate();
  return bylineStatus(repo, pageId);
});
export const byline = bylineUi.getDefinitions();

/** `dynamicProperties` of the byline item: the chip's title and tooltip for the page being viewed. */
export async function bylineProperties(payload: unknown) {
  const pageId = contentIdFromPayload(payload);
  if (!pageId) {
    console.warn("bylineProperties: no content id in payload", JSON.stringify(Object.keys((payload as object) ?? {})));
    return { title: "WikiVerify", tooltip: "WikiVerify could not identify this page." };
  }
  await migrate();
  const { summary } = await bylineStatus(repo, pageId);
  return { title: summary.title, tooltip: summary.tooltip };
}
