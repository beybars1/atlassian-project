import { describe, expect, it } from "vitest";
import { MemoryRepo, type FindingsRow, type ScanRun } from "../src/db/repo";
import type { Finding } from "../src/checks/types";
import { emptyUsage } from "../src/llm/cost";
import { DIGEST_MAX_PAGES, buildDigest, latestRunStart, renderDigestStorage, renderDigestText } from "../src/digest/digest";

const base = { spaceId: "s", version: 1, lastModified: "2026-01-01", scannedAt: "2026-01-02" };
const f = (pageId: string, check: Finding["check"], severity: Finding["severity"], evidence: string, suggestion = "fix it"): Finding => ({
  pageId,
  check,
  severity,
  evidence,
  suggestion,
});

/** A repo whose clock the test moves: `at(iso)` makes every following write carry that time. */
function clockedRepo() {
  let now = "2026-12-01T00:00:00.000Z";
  const repo = new MemoryRepo(() => new Date(now));
  return { repo, at: (iso: string) => (now = iso) };
}

describe("created_at is first-seen (T24)", () => {
  it("a rescan that reproduces an open finding keeps its row, id and createdAt; a new finding gets tonight's", async () => {
    const { repo, at } = clockedRepo();
    await repo.upsertPage({ pageId: "1", title: "a", ...base });
    at("2026-12-01T18:15:00.000Z");
    await repo.replaceFindings("1", [f("1", "DEAD_LINK", "medium", "dead")]);
    const [{ findings: [dead] }] = await repo.openFindings("s", 10);
    expect(dead.createdAt).toBe("2026-12-01T18:15:00.000Z");

    at("2026-12-02T18:15:00.000Z");
    await repo.replaceFindings("1", [f("1", "DEAD_LINK", "medium", "dead"), f("1", "PLACEHOLDER", "low", "TODO")]);
    const [{ findings }] = await repo.openFindings("s", 10);
    const again = findings.find((x) => x.check === "DEAD_LINK")!;
    const todo = findings.find((x) => x.check === "PLACEHOLDER")!;
    expect(again.id).toBe(dead.id);
    expect(again.createdAt).toBe("2026-12-01T18:15:00.000Z");
    expect(todo.createdAt).toBe("2026-12-02T18:15:00.000Z");
    expect(findings).toHaveLength(2);
  });

  it("a changed finding is new: fresh id and createdAt, the old row is gone", async () => {
    const { repo, at } = clockedRepo();
    await repo.upsertPage({ pageId: "1", title: "a", ...base });
    at("2026-12-01T18:15:00.000Z");
    await repo.replaceFindings("1", [f("1", "DEAD_LINK", "medium", "3 dead links")]);
    const [{ findings: [old] }] = await repo.openFindings("s", 10);
    at("2026-12-02T18:15:00.000Z");
    await repo.replaceFindings("1", [f("1", "DEAD_LINK", "medium", "2 dead links")]);
    const [{ findings }] = await repo.openFindings("s", 10);
    expect(findings).toHaveLength(1);
    expect(findings[0].id).not.toBe(old.id);
    expect(findings[0].createdAt).toBe("2026-12-02T18:15:00.000Z");
  });
});

describe("Repo.newFindings (T24)", () => {
  it("returns only open findings first seen at or after `since`, per space, worst pages first, and never a page left empty", async () => {
    const { repo, at } = clockedRepo();
    await repo.upsertPage({ pageId: "1", title: "a", ...base });
    await repo.upsertPage({ pageId: "2", title: "b", ...base });
    await repo.upsertPage({ pageId: "3", title: "c", ...base });
    await repo.upsertPage({ pageId: "9", title: "other space", ...base, spaceId: "t" });
    at("2026-12-01T18:15:00.000Z");
    await repo.replaceFindings("1", [f("1", "DEAD_LINK", "medium", "old dead")]);
    await repo.replaceFindings("3", [f("3", "OWNER_GONE", "high", "old gone")]);

    at("2026-12-02T18:15:00.000Z"); // tonight's run starts
    await repo.replaceFindings("1", [f("1", "DEAD_LINK", "medium", "old dead"), f("1", "PLACEHOLDER", "low", "TODO")]);
    await repo.replaceFindings("2", [f("2", "OWNER_GONE", "high", "gone"), f("2", "DEAD_LINK", "medium", "dead")]);
    await repo.replaceFindings("9", [f("9", "OWNER_GONE", "high", "gone elsewhere")]);
    // Page 3 unchanged tonight (not rescanned): its finding is older than `since`.

    const rows = await repo.newFindings("s", "2026-12-02T18:15:00.000Z", 10);
    expect(rows.map((r) => r.page.pageId)).toEqual(["2", "1"]);
    expect(rows[0].findings.map((x) => x.check)).toEqual(["OWNER_GONE", "DEAD_LINK"]);
    // Page 1: only the new finding, not the one reproduced from yesterday.
    expect(rows[1].findings.map((x) => x.check)).toEqual(["PLACEHOLDER"]);
    expect(rows[1].findings[0].status).toBe("open");
  });

  it("dismissed findings are not news; the limit caps pages", async () => {
    const { repo, at } = clockedRepo();
    await repo.upsertPage({ pageId: "1", title: "a", ...base });
    await repo.upsertPage({ pageId: "2", title: "b", ...base });
    at("2026-12-02T18:15:00.000Z");
    await repo.replaceFindings("1", [f("1", "DEAD_LINK", "medium", "dead")]);
    await repo.replaceFindings("2", [f("2", "OWNER_GONE", "high", "gone")]);
    const [{ findings: [gone] }] = await repo.newFindings("s", "2026-12-02T18:15:00.000Z", 10);
    await repo.setFindingStatus(gone.id, "dismissed");
    expect((await repo.newFindings("s", "2026-12-02T18:15:00.000Z", 10)).map((r) => r.page.pageId)).toEqual(["1"]);
    await repo.setFindingStatus(gone.id, "open");
    expect((await repo.newFindings("s", "2026-12-02T18:15:00.000Z", 1)).map((r) => r.page.pageId)).toEqual(["2"]);
    // Bare Forge SQL datetimes (no zone) compare as UTC.
    expect((await repo.newFindings("s", "2026-12-02 18:15:00", 10)).map((r) => r.page.pageId)).toEqual(["2", "1"]);
    expect(await repo.newFindings("s", "2026-12-02T18:15:01.000Z", 10)).toEqual([]);
  });
});

const run = (id: string, startedAt: string): ScanRun => ({ id, spaceId: "s", startedAt, pagesSeen: 1, pagesScanned: 1, usage: emptyUsage() });

describe("latestRunStart", () => {
  it("is the start of the newest run, undefined without runs", () => {
    expect(latestRunStart([])).toBeUndefined();
    expect(latestRunStart([run("2026-12-01:s", "2026-12-01T18:15:00.000Z"), run("2026-12-02:s", "2026-12-02T18:15:00.000Z")])).toBe("2026-12-02T18:15:00.000Z");
    // Forge SQL's bare datetime vs ISO — compared as instants, not strings.
    expect(latestRunStart([run("a", "2026-12-03 00:15:00"), run("b", "2026-12-02T18:15:00.000Z")])).toBe("2026-12-03 00:15:00");
  });
});

const sf = (pageId: string, check: Finding["check"], severity: Finding["severity"], evidence: string, suggestion = "fix it", id = `${pageId}-${check}`) => ({
  ...f(pageId, check, severity, evidence, suggestion),
  id,
  status: "open" as const,
  createdAt: "2026-12-02T18:20:00.000Z",
});
const page = (pageId: string, title: string) => ({ pageId, title, ...base });

describe("buildDigest (T24)", () => {
  const window = { spaceId: "s", spaceKey: "OPS", since: "2026-12-01T18:15:00.000Z", until: "2026-12-02T18:15:00.000Z" };

  it("is undefined when there is nothing new — nothing gets sent", () => {
    expect(buildDigest([], window)).toBeUndefined();
    expect(buildDigest([{ page: page("1", "a"), findings: [] }], window)).toBeUndefined();
  });

  it("counts findings per severity, orders worst pages first and findings high → low, caps the page list", () => {
    const rows: FindingsRow[] = [
      { page: page("1", "Low page"), findings: [sf("1", "PLACEHOLDER", "low", "TODO")] },
      { page: page("2", "Runbook"), findings: [sf("2", "DEAD_LINK", "medium", "dead"), sf("2", "OWNER_GONE", "high", "gone")] },
      { page: page("3", "Mid page"), findings: [sf("3", "DEAD_LINK", "medium", "dead")] },
    ];
    const d = buildDigest(rows, { ...window, maxPages: 2 })!;
    expect(d.spaceLabel).toBe("OPS");
    expect(d.findings).toBe(4);
    expect(d.pages).toBe(3);
    expect(d.counts).toEqual({ high: 1, medium: 2, low: 1 });
    expect(d.rows.map((r) => r.page.pageId)).toEqual(["2", "3"]);
    expect(d.rows[0].findings.map((x) => x.check)).toEqual(["OWNER_GONE", "DEAD_LINK"]);
    expect(d.morePages).toBe(1);
    expect(DIGEST_MAX_PAGES).toBe(20);
    // Totals count every page, the list is what is shown.
    const all = buildDigest(rows, window)!;
    expect(all.rows).toHaveLength(3);
    expect(all.morePages).toBe(0);
  });

  it("falls back to the space id as the label", () => {
    const d = buildDigest([{ page: page("1", "a"), findings: [sf("1", "DEAD_LINK", "low", "x")] }], { ...window, spaceKey: undefined })!;
    expect(d.spaceLabel).toBe("Space s");
  });
});

describe("digest rendering (T24)", () => {
  const digest = buildDigest(
    [
      {
        page: page("2", "Payments <runbook> & co"),
        findings: [
          sf("2", "OWNER_GONE", "high", "Owner account 557 is deactivated.", "Assign a new owner."),
          { ...sf("2", "CONTRADICTION", "medium", "Port 8080 vs 9090.", 'Replace "8080" with "9090".'), related: { pageId: "5", pageTitle: "Deploy guide" } },
        ],
      },
      { page: page("1", "Checklist"), findings: [sf("1", "PLACEHOLDER", "low", '"TBD" at "Last reviewed TBD."', "Fill it in.")] },
    ],
    { spaceId: "s", spaceKey: "OPS", since: "2026-12-01T18:15:00.000Z", until: "2026-12-02T18:15:00.000Z", maxPages: 1 },
  )!;

  it("plain text: headline, one block per page with a relative link, label / evidence / suggestion per finding, a line for the pages cut", () => {
    const text = renderDigestText(digest);
    expect(text.split("\n")[0]).toBe("WikiVerify — OPS: 3 new findings on 2 pages (1 high, 1 medium, 1 low), 2026-12-01 → 2026-12-02");
    expect(text).toContain("Payments <runbook> & co — /wiki/pages/viewpage.action?pageId=2");
    expect(text).toContain("  [high] OWNER_GONE: Owner account 557 is deactivated. → Assign a new owner.");
    expect(text).toContain('  [medium] CONTRADICTION vs “Deploy guide”: Port 8080 vs 9090. → Replace "8080" with "9090".');
    expect(text).toContain("… and 1 more page on the WikiVerify dashboard (/wiki/wikiverify).");
    // Nothing from the cut page, no site hostname anywhere.
    expect(text).not.toContain("Checklist");
    expect(text).not.toMatch(/https?:\/\//);
  });

  it("storage format: escaped text, relative links, a list per page", () => {
    const xml = renderDigestStorage(digest);
    expect(xml).toContain("<h2>WikiVerify — OPS: 3 new findings on 2 pages (1 high, 1 medium, 1 low), 2026-12-01 → 2026-12-02</h2>");
    expect(xml).toContain('<a href="/wiki/pages/viewpage.action?pageId=2">Payments &lt;runbook&gt; &amp; co</a>');
    expect(xml).toContain("<li><strong>high</strong> OWNER_GONE: Owner account 557 is deactivated. → Assign a new owner.</li>");
    expect(xml).toContain("<strong>medium</strong> CONTRADICTION vs “Deploy guide”: Port 8080 vs 9090. → Replace &quot;8080&quot; with &quot;9090&quot;.</li>");
    expect(xml).toContain('<p>… and 1 more page on the <a href="/wiki/wikiverify">WikiVerify dashboard</a>.</p>');
    expect(xml).not.toContain("<runbook>");
    expect(xml).not.toMatch(/https?:\/\//);
  });

  it("singular wording and no 'more' line when everything fits", () => {
    const one = buildDigest([{ page: page("1", "a"), findings: [sf("1", "DEAD_LINK", "medium", "dead", "Remove the link.")] }], {
      spaceId: "s",
      since: "2026-12-01T18:15:00.000Z",
      until: "2026-12-02T18:15:00.000Z",
    })!;
    const text = renderDigestText(one);
    expect(text.split("\n")[0]).toBe("WikiVerify — Space s: 1 new finding on 1 page (1 medium), 2026-12-01 → 2026-12-02");
    expect(text).not.toContain("more page");
    expect(renderDigestStorage(one)).not.toContain("more page");
  });
});
