/**
 * Forge SQL migrations, in order. Pure data (no `@forge/*` import) so `test/migrations.test.ts` can
 * guard the rules below; `forgeSqlRepo.ts` feeds them to `migrationRunner`.
 *
 * Rules, learned on the dev site (T06, DEVLOG 2026-12-01):
 * - A migration runs once per *name*, so a name that has ever reached an installed site is frozen:
 *   never edit its statement, never rename it (the runner would run the new statement on top of the
 *   old schema). Add a new name instead.
 * - One schema change per statement. Forge SQL (TiDB) rejects a multi-clause `ALTER TABLE` that adds
 *   a column and an index on that same column in one statement — `v003_findings_source` did exactly
 *   that and failed every nightly from 11-15 to 11-30 with `SQL_EXECUTION_ERROR`, taking every later
 *   migration down with it. Splitting costs nothing (each name is checkpointed on its own) and removes
 *   the whole class, so every `ALTER TABLE` here carries exactly one `ADD …` clause.
 */
export const MIGRATIONS: ReadonlyArray<readonly [name: string, ddl: string]> = [
  [
    "v001_pages",
    `CREATE TABLE IF NOT EXISTS pages (page_id VARCHAR(32) NOT NULL PRIMARY KEY, space_id VARCHAR(32) NOT NULL, title VARCHAR(512) NOT NULL, version INT NOT NULL, owner_id VARCHAR(128) NULL, last_modified DATETIME NOT NULL, scanned_at DATETIME NOT NULL, INDEX idx_pages_space (space_id))`,
  ],
  [
    "v001_findings",
    `CREATE TABLE IF NOT EXISTS findings (id BIGINT AUTO_INCREMENT PRIMARY KEY, page_id VARCHAR(32) NOT NULL, check_code VARCHAR(32) NOT NULL, severity VARCHAR(8) NOT NULL, evidence TEXT NOT NULL, suggestion TEXT NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'open', created_at DATETIME NOT NULL, INDEX idx_findings_page (page_id), INDEX idx_findings_status (status))`,
  ],
  [
    "v001_scan_runs",
    `CREATE TABLE IF NOT EXISTS scan_runs (id VARCHAR(64) NOT NULL PRIMARY KEY, space_id VARCHAR(32) NOT NULL, started_at DATETIME NOT NULL, finished_at DATETIME NULL, pages_seen INT NOT NULL DEFAULT 0, pages_scanned INT NOT NULL DEFAULT 0)`,
  ],
  // T15: cached page type for check 5. A migration runs once per name, so v001 stays untouched.
  ["v002_pages_page_type", `ALTER TABLE pages ADD COLUMN page_type VARCHAR(16) NULL`],
  // T16: check 6. Facts per page version; findings remember which page's scan produced them so a
  // contradiction placed on another page is refreshed when its source is rescanned.
  ["v003_pages_facts_version", `ALTER TABLE pages ADD COLUMN facts_version INT NULL`],
  ["v003_findings_source", `ALTER TABLE findings ADD COLUMN source_page_id VARCHAR(32) NULL`],
  ["v003_findings_source_index", `ALTER TABLE findings ADD INDEX idx_findings_source (source_page_id)`],
  [
    "v003_facts",
    `CREATE TABLE IF NOT EXISTS facts (id BIGINT AUTO_INCREMENT PRIMARY KEY, page_id VARCHAR(32) NOT NULL, entity VARCHAR(255) NOT NULL, attribute VARCHAR(255) NOT NULL, value TEXT NOT NULL, quote TEXT NOT NULL, extracted_at DATETIME NOT NULL, INDEX idx_facts_page (page_id), INDEX idx_facts_key (entity, attribute))`,
  ],
  // T16a: issue keys cited next to a fact (Jira evidence for adjudication) and the other page of a
  // two-page finding (dashboard label "CONTRADICTION vs <title>").
  ["v004_facts_issue_keys", `ALTER TABLE facts ADD COLUMN issue_keys VARCHAR(255) NULL`],
  ["v004_findings_related", `ALTER TABLE findings ADD COLUMN related_page_id VARCHAR(32) NULL`],
  ["v004_findings_related_title", `ALTER TABLE findings ADD COLUMN related_page_title VARCHAR(512) NULL`],
  // T17: LLM tokens per run, one pair of counters per model tier (priced at read time, see src/llm/cost.ts).
  ["v005_scan_runs_fast_in", `ALTER TABLE scan_runs ADD COLUMN fast_in BIGINT NOT NULL DEFAULT 0`],
  ["v005_scan_runs_fast_out", `ALTER TABLE scan_runs ADD COLUMN fast_out BIGINT NOT NULL DEFAULT 0`],
  ["v005_scan_runs_smart_in", `ALTER TABLE scan_runs ADD COLUMN smart_in BIGINT NOT NULL DEFAULT 0`],
  ["v005_scan_runs_smart_out", `ALTER TABLE scan_runs ADD COLUMN smart_out BIGINT NOT NULL DEFAULT 0`],
  ["v005_scan_runs_space_index", `ALTER TABLE scan_runs ADD INDEX idx_scan_runs_space (space_id, started_at)`],
  // T19a: the app's own changelog of Jira component / version names — every name ever seen per id.
  [
    "v006_jira_names",
    `CREATE TABLE IF NOT EXISTS jira_names (project_key VARCHAR(32) NOT NULL, kind VARCHAR(16) NOT NULL, jira_id VARCHAR(32) NOT NULL, name VARCHAR(255) NOT NULL, first_seen DATETIME NOT NULL, last_seen DATETIME NOT NULL, PRIMARY KEY (project_key, kind, jira_id, name))`,
  ],
  // T19d: Jira projects a page cites, so the nightly can rescan it after a rename in one of them.
  ["v007_pages_project_keys", `ALTER TABLE pages ADD COLUMN project_keys VARCHAR(255) NULL`],
];

/**
 * Migrations that have run on an installed site (the dev site, per `forge logs` on 2026-12-01). Their
 * statements are frozen — see the rules above. Extend this list only after reading it off a site.
 */
export const APPLIED_ON_A_SITE: ReadonlyArray<string> = ["v001_pages", "v001_findings", "v001_scan_runs", "v002_pages_page_type", "v003_pages_facts_version"];

/**
 * One log line for a failed `migrationRunner.run()`. `@forge/sql` nests the real reason three levels
 * down (`MigrationExecutionError.cause` → `ForgeSQLAPIError.context.debug`) and `console.error(err)`
 * prints that as `[Object]`, which is what the dev-site log showed. Pure; never throws.
 */
export function describeMigrationError(err: unknown): string {
  const e = (err ?? {}) as { message?: unknown; migrationName?: unknown; migrationsYetToRun?: unknown; cause?: unknown };
  const cause = (e.cause ?? {}) as { code?: unknown; message?: unknown; responseDetails?: unknown; context?: unknown };
  const detail = {
    migration: e.migrationName,
    yetToRun: e.migrationsYetToRun,
    code: cause.code,
    status: cause.responseDetails,
    cause: cause.message,
    context: cause.context,
  };
  let json: string;
  try {
    json = JSON.stringify(detail);
  } catch {
    json = String(cause.message ?? e.message ?? err);
  }
  return `migrate failed ${json}`;
}
