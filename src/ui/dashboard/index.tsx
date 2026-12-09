/**
 * UI Kit (render: native) dashboard. v1 (T18): settings on top, then one tab per scanned space with
 * a severity filter, the problem pages (linked), a "Dismiss" per finding, and the space's scan cost.
 * Kept minimal; replace with Custom UI if the table needs more than UI Kit offers.
 */
import React, { useCallback, useEffect, useState } from "react";
import ForgeReconciler, {
  Text, Button, Heading, Stack, Inline, Label, Textfield, DynamicTable, Lozenge, Tabs, TabList, Tab, TabPanel, Link, Select, Toggle,
} from "@forge/react";
import { invoke as forgeInvoke } from "@forge/bridge";
import { findingLabel } from "../findingLabel";
import type { CostRow } from "../costReport";
import {
  SEVERITY_OPTIONS, filterBySeverity, pageUrl, parseSpacesDraft, sortFindings, spaceLabel, spacesDraft, type DashboardRow, type SeverityFilter,
} from "../dashboardRows";
import { DEFAULT_NIGHT_BUDGET, type SpaceConfig } from "../../scan/orchestrate";

/** invoke() may wrap the result in { body }; unwrap once here. */
async function invoke<T>(fn: string, payload?: Record<string, unknown>): Promise<T> {
  const r = (await forgeInvoke(fn, payload)) as T | { body: T };
  return r && typeof r === "object" && "body" in (r as object) ? (r as { body: T }).body : (r as T);
}

/** Check 5 thresholds (days); null = that type is never flagged. Mirrors `StaleThresholds` in src/checks. */
type StaleDays = Record<string, number | null>;
const STALE_TYPES: Array<[key: string, label: string]> = [
  ["runbook", "Runbooks"],
  ["how-to", "How-to guides"],
  ["onboarding", "Onboarding"],
  ["decision", "Decision records"],
  ["meeting-notes", "Meeting notes"],
];

const SEVERITY_APPEARANCE = { high: "removed", medium: "moved", low: "default" } as const;

/** One space: its findings (open, dismissed, or new since the last scan), the severity filter and its cost table. */
const SpacePanel = ({ space }: { space: SpaceConfig }) => {
  const [rows, setRows] = useState<DashboardRow[]>([]);
  const [runs, setRuns] = useState<CostRow[]>([]);
  const [severity, setSeverity] = useState<SeverityFilter>("all");
  const [showDismissed, setShowDismissed] = useState(false);
  const [onlyNew, setOnlyNew] = useState(false);
  /** Start of the last run, when "New since last scan" is on; undefined = no run yet. */
  const [since, setSince] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);

  const status = showDismissed ? "dismissed" : "open";
  const load = useCallback(async () => {
    setLoading(true);
    if (onlyNew) {
      // The digest's view (T24): open findings first seen by the newest run, nothing older.
      const r = await invoke<{ since?: string; rows: DashboardRow[] }>("newFindings", { spaceId: space.spaceId });
      setSince(r.since);
      setRows(r.rows);
    } else {
      setRows(await invoke<DashboardRow[]>("topFindings", { spaceId: space.spaceId, status }));
    }
    setLoading(false);
  }, [space.spaceId, status, onlyNew]);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    invoke<CostRow[]>("recentRuns", { spaceId: space.spaceId }).then(setRuns);
  }, [space.spaceId]);

  const setStatus = async (id: string, next: "open" | "dismissed") => {
    await invoke("setFindingStatus", { id, status: next });
    await load();
  };

  const visible = filterBySeverity(rows, severity);
  return (
    <Stack space="space.200">
      <Inline space="space.200" alignBlock="center" shouldWrap>
        <Select
          id={`severity-${space.spaceId}`}
          options={SEVERITY_OPTIONS}
          value={SEVERITY_OPTIONS.find((o) => o.value === severity)}
          onChange={(o: any) => setSeverity((o?.value as SeverityFilter) ?? "all")}
          spacing="compact"
        />
        <Toggle id={`dismissed-${space.spaceId}`} label="Show dismissed" isChecked={showDismissed} isDisabled={onlyNew} onChange={() => setShowDismissed(!showDismissed)} />
        <Toggle id={`new-${space.spaceId}`} label="New since last scan" isChecked={onlyNew} onChange={() => setOnlyNew(!onlyNew)} />
        {onlyNew && since ? <Text>Findings first seen by the run started {since.slice(0, 16).replace("T", " ")} UTC.</Text> : null}
      </Inline>
      <DynamicTable
        isLoading={loading}
        head={{ cells: [{ content: "Page" }, { content: "Issues" }, { content: "What is wrong" }] }}
        rows={visible.map((r) => ({
          key: r.page.pageId,
          cells: [
            {
              content: (
                <Link href={pageUrl(r.page.pageId)} openNewTab>
                  {r.page.title}
                </Link>
              ),
            },
            {
              content: (
                <Lozenge appearance={r.findings.some((f) => f.severity === "high") ? "removed" : "moved"}>
                  {r.findings.length} issue(s)
                </Lozenge>
              ),
            },
            {
              content: (
                <Stack space="space.100">
                  {sortFindings(r.findings).map((f) => (
                    <Inline key={f.id} space="space.100" alignBlock="center" shouldWrap>
                      <Lozenge appearance={SEVERITY_APPEARANCE[f.severity]}>{f.severity}</Lozenge>
                      <Text>
                        {findingLabel(f)}: {f.evidence}
                      </Text>
                      {f.status === "open" ? (
                        <Button appearance="subtle" spacing="compact" onClick={() => setStatus(f.id, "dismissed")}>
                          Dismiss
                        </Button>
                      ) : (
                        <Button appearance="subtle" spacing="compact" onClick={() => setStatus(f.id, "open")}>
                          Restore
                        </Button>
                      )}
                    </Inline>
                  ))}
                </Stack>
              ),
            },
          ],
        }))}
        emptyView={
          <Text>
            {onlyNew
              ? since
                ? "Nothing new since the last scan."
                : "No scan has run yet."
              : showDismissed
                ? "No dismissed findings."
                : "No open findings. Run a scan, or widen the severity filter."}
          </Text>
        }
      />
      <Heading as="h3">Scan cost</Heading>
      <Text>LLM tokens per nightly run and their estimated price at list rates. "Per 2,000 pages" projects this run's rate onto a full scan of a large space.</Text>
      <DynamicTable
        head={{
          cells: [{ content: "Run" }, { content: "Pages scanned" }, { content: "Haiku tokens" }, { content: "Sonnet tokens" }, { content: "Cost" }, { content: "Per 2,000 pages" }],
        }}
        rows={runs.map((r) => ({
          key: r.id,
          cells: [
            { content: r.date },
            { content: r.pages },
            { content: r.haiku },
            { content: r.sonnet },
            { content: r.overBudget ? <Lozenge appearance="removed">{r.cost}</Lozenge> : r.cost },
            { content: r.per2000 },
          ],
        }))}
        emptyView={<Text>No scan runs yet.</Text>}
      />
    </Stack>
  );
};

const App = () => {
  const [spaces, setSpaces] = useState<SpaceConfig[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [staleDraft, setStaleDraft] = useState<Record<string, string>>({});
  const [budgetDraft, setBudgetDraft] = useState("");

  useEffect(() => {
    invoke<SpaceConfig[]>("getSpaces").then((s: SpaceConfig[]) => {
      setSpaces(s);
      setDraft(spacesDraft(s));
    });
    invoke<number>("getPageBudget").then((b: number) => setBudgetDraft(String(b)));
    invoke<StaleDays>("getStaleDays").then((d: StaleDays) =>
      setStaleDraft(Object.fromEntries(STALE_TYPES.map(([k]) => [k, d[k] == null ? "" : String(d[k])]))),
    );
  }, []);

  const saveStale = async () => {
    // Empty field = off; the resolver validates and returns what it stored.
    const staleDays = Object.fromEntries(STALE_TYPES.map(([k]) => [k, staleDraft[k]?.trim() === "" ? null : staleDraft[k]]));
    const stored = await invoke<StaleDays>("setStaleDays", { staleDays });
    setStaleDraft(Object.fromEntries(STALE_TYPES.map(([k]) => [k, stored[k] == null ? "" : String(stored[k])])));
  };

  const save = async () => {
    const next = parseSpacesDraft(draft, spaces);
    await invoke("setSpaces", { spaces: next });
    setSpaces(next);
    setDraft(spacesDraft(next));
  };

  const saveBudget = async () => {
    // The resolver validates (1…MAX, else the default) and returns what it stored.
    const stored = await invoke<number>("setPageBudget", { budget: budgetDraft });
    setBudgetDraft(String(stored));
  };

  const run = async () => {
    setBusy(true);
    await invoke("runNow");
    setBusy(false);
  };

  return (
    <Stack space="space.200">
      <Heading as="h2">WikiVerify</Heading>
      <Text>Space IDs to scan nightly (comma-separated; `id:N` caps that space at N pages a night):</Text>
      <Textfield value={draft} onChange={(e: any) => setDraft(e.target.value)} />
      <Inline space="space.100">
        <Button onClick={save}>Save spaces</Button>
        <Button onClick={run} isDisabled={busy || spaces.length === 0}>
          {busy ? "Queued…" : "Scan now"}
        </Button>
      </Inline>
      <Label labelFor="page-budget">Pages per night, all spaces together (default {DEFAULT_NIGHT_BUDGET})</Label>
      <Text>Pages due beyond the budget are scanned on later nights; a large first scan spreads over several nights.</Text>
      <Inline space="space.100" alignBlock="end">
        <Textfield id="page-budget" width="small" value={budgetDraft} onChange={(e: any) => setBudgetDraft(e.target.value)} />
        <Button onClick={saveBudget}>Save budget</Button>
      </Inline>
      <Heading as="h3">Stale-page thresholds</Heading>
      <Text>Days since the last edit after which a page of each type is reported. Leave empty to never report that type.</Text>
      <Inline space="space.200" shouldWrap>
        {STALE_TYPES.map(([key, label]) => (
          <Stack key={key} space="space.050">
            <Label labelFor={`stale-${key}`}>{label}</Label>
            <Textfield
              id={`stale-${key}`}
              width="small"
              value={staleDraft[key] ?? ""}
              onChange={(e: any) => setStaleDraft({ ...staleDraft, [key]: e.target.value })}
            />
          </Stack>
        ))}
      </Inline>
      <Button onClick={saveStale}>Save thresholds</Button>
      <Heading as="h3">Findings</Heading>
      {spaces.length === 0 ? (
        <Text>No spaces configured. Save a space and run a scan.</Text>
      ) : (
        <Tabs id="spaces">
          <TabList>
            {spaces.map((s) => (
              <Tab key={s.spaceId}>{spaceLabel(s)}</Tab>
            ))}
          </TabList>
          {spaces.map((s) => (
            <TabPanel key={s.spaceId}>
              <SpacePanel space={s} />
            </TabPanel>
          ))}
        </Tabs>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
