/**
 * Digest of new findings (T24). Pure: builds "what the last scan found that was not there before"
 * from `Repo.newFindings` rows and renders it as plain text (a Jira issue description, an email
 * body) and as Confluence storage format (a page or comment). The delivery channel is not decided
 * here — every Forge-native channel needs a write scope the owner has to grant (T24a); until then
 * the dashboard shows the same digest as "New since last scan". No @forge imports.
 *
 * Conservative by construction: the digest only ever contains findings that are open now and
 * were first seen at or after `since`; when there are none, `buildDigest` returns undefined and
 * nothing is sent — an empty "all clear" is noise, not news.
 */
import type { Severity } from "../checks/types";
import { severityScore, storedDateMs, type FindingsRow, type ScanRun, type StoredFinding } from "../db/repo";
import { pageUrl, sortFindings, spaceLabel } from "../ui/dashboardRows";
import { findingLabel } from "../ui/findingLabel";

/** Pages listed in one digest; the totals still count every page. Same cap as the dashboard's top list. */
export const DIGEST_MAX_PAGES = 20;

/** Site-relative route of the dashboard (`confluence:globalPage` route `wikiverify`); the app never knows the hostname. */
export const DASHBOARD_URL = "/wiki/wikiverify";

export interface DigestWindow {
  spaceId: string;
  spaceKey?: string;
  /** Findings first seen at or after this instant are new (normally the start of the last run). */
  since: string;
  /** When the digest was built. */
  until: string;
  maxPages?: number;
}

export interface Digest {
  spaceId: string;
  spaceLabel: string;
  since: string;
  until: string;
  /** Pages with at least one new finding, in total. */
  pages: number;
  /** New findings, in total. */
  findings: number;
  counts: Record<Severity, number>;
  /** Worst pages first, findings high → low, at most `maxPages`. */
  rows: FindingsRow[];
  /** Pages with new findings that did not fit in `rows`. */
  morePages: number;
}

/** Start of the newest run, compared as instants (Forge SQL hands back bare datetimes); undefined without runs. */
export function latestRunStart(runs: ScanRun[]): string | undefined {
  let best: ScanRun | undefined;
  for (const r of runs) {
    if (!best || storedDateMs(r.startedAt) > storedDateMs(best.startedAt)) best = r;
  }
  return best?.startedAt;
}

export function buildDigest(rows: FindingsRow[], window: DigestWindow): Digest | undefined {
  const withNews = rows.filter((r) => r.findings.length > 0);
  if (withNews.length === 0) return undefined;
  const counts: Record<Severity, number> = { high: 0, medium: 0, low: 0 };
  let findings = 0;
  for (const r of withNews) {
    for (const f of r.findings) {
      counts[f.severity] += 1;
      findings += 1;
    }
  }
  const sorted = [...withNews]
    .sort((a, b) => severityScore(b.findings) - severityScore(a.findings))
    .map((r) => ({ page: r.page, findings: sortFindings(r.findings) }));
  const maxPages = window.maxPages ?? DIGEST_MAX_PAGES;
  return {
    spaceId: window.spaceId,
    spaceLabel: spaceLabel(window),
    since: window.since,
    until: window.until,
    pages: withNews.length,
    findings,
    counts,
    rows: sorted.slice(0, maxPages),
    morePages: Math.max(0, sorted.length - maxPages),
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const day = (s: string) => {
  const ms = storedDateMs(s);
  return Number.isNaN(ms) ? s : new Date(ms).toISOString().slice(0, 10);
};

/** "WikiVerify — OPS: 3 new findings on 2 pages (1 high, 1 medium, 1 low), 2026-12-01 → 2026-12-02" */
export function digestHeadline(d: Digest): string {
  const parts = (["high", "medium", "low"] as const).filter((s) => d.counts[s] > 0).map((s) => `${d.counts[s]} ${s}`);
  return `WikiVerify — ${d.spaceLabel}: ${plural(d.findings, "new finding")} on ${plural(d.pages, "page")} (${parts.join(", ")}), ${day(d.since)} → ${day(d.until)}`;
}

const line = (f: StoredFinding) => `${findingLabel(f)}: ${f.evidence} → ${f.suggestion}`;

/** Plain text, one block per page; relative links only (the app never stores the site URL). */
export function renderDigestText(d: Digest): string {
  const out: string[] = [digestHeadline(d), ""];
  for (const r of d.rows) {
    out.push(`${r.page.title} — ${pageUrl(r.page.pageId)}`);
    for (const f of r.findings) out.push(`  [${f.severity}] ${line(f)}`);
    out.push("");
  }
  if (d.morePages > 0) out.push(`… and ${plural(d.morePages, "more page")} on the WikiVerify dashboard (${DASHBOARD_URL}).`);
  return out.join("\n").trimEnd() + "\n";
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Confluence storage format (XHTML): a heading, then per page a linked title and a list of its findings. */
export function renderDigestStorage(d: Digest): string {
  const out: string[] = [`<h2>${esc(digestHeadline(d))}</h2>`];
  for (const r of d.rows) {
    out.push(`<p><a href="${esc(pageUrl(r.page.pageId))}">${esc(r.page.title)}</a></p>`);
    out.push("<ul>");
    for (const f of r.findings) out.push(`<li><strong>${esc(f.severity)}</strong> ${esc(line(f))}</li>`);
    out.push("</ul>");
  }
  if (d.morePages > 0) out.push(`<p>… and ${plural(d.morePages, "more page")} on the <a href="${DASHBOARD_URL}">WikiVerify dashboard</a>.</p>`);
  return out.join("\n") + "\n";
}
