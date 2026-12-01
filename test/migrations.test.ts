import { describe, expect, it } from "vitest";
import { APPLIED_ON_A_SITE, MIGRATIONS, describeMigrationError } from "../src/db/migrations";

describe("Forge SQL migrations (T06: rules learned on the dev site)", () => {
  it("names are unique and non-empty", () => {
    const names = MIGRATIONS.map(([name]) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^v\d{3}_[a-z0-9_]+$/);
  });

  it("every ALTER TABLE makes exactly one schema change", () => {
    // TiDB rejects `ADD COLUMN c …, ADD INDEX i (c)` in one statement (what broke v003_findings_source);
    // one clause per migration keeps every statement inside what the dev site accepted.
    for (const [name, ddl] of MIGRATIONS) {
      if (!/^ALTER TABLE/i.test(ddl)) continue;
      const clauses = ddl.match(/\bADD (COLUMN|INDEX|UNIQUE|PRIMARY KEY)\b/gi) ?? [];
      expect(clauses, name).toHaveLength(1);
      expect(ddl, name).not.toMatch(/,\s*(ADD|DROP|MODIFY|CHANGE)\b/i);
    }
  });

  it("every statement is a single CREATE TABLE IF NOT EXISTS or ALTER TABLE", () => {
    for (const [name, ddl] of MIGRATIONS) {
      expect(ddl, name).toMatch(/^(CREATE TABLE IF NOT EXISTS|ALTER TABLE) \w+ /);
      expect(ddl, name).not.toContain(";");
    }
  });

  it("migrations already applied on a site keep their names and statements", () => {
    // A renamed or edited migration would run again on top of the existing schema. These five are
    // what `forge logs` showed as applied on the dev site (everything up to the broken v003 one).
    const names = MIGRATIONS.map(([name]) => name);
    expect(names.slice(0, APPLIED_ON_A_SITE.length)).toEqual([...APPLIED_ON_A_SITE]);
    const byName = new Map(MIGRATIONS.map(([name, ddl]) => [name, ddl]));
    expect(byName.get("v002_pages_page_type")).toBe("ALTER TABLE pages ADD COLUMN page_type VARCHAR(16) NULL");
    expect(byName.get("v003_pages_facts_version")).toBe("ALTER TABLE pages ADD COLUMN facts_version INT NULL");
  });

  it("the split v003 / v004 / v005 migrations add every column and index the repo reads", () => {
    const all = MIGRATIONS.map(([, ddl]) => ddl).join("\n");
    for (const col of ["source_page_id", "related_page_id", "related_page_title", "issue_keys", "fast_in", "fast_out", "smart_in", "smart_out", "project_keys"]) {
      expect(all).toContain(`ADD COLUMN ${col} `);
    }
    expect(all).toContain("ADD INDEX idx_findings_source (source_page_id)");
    expect(all).toContain("ADD INDEX idx_scan_runs_space (space_id, started_at)");
    // The index on a new column comes after the column.
    const names = MIGRATIONS.map(([name]) => name);
    expect(names.indexOf("v003_findings_source")).toBeLessThan(names.indexOf("v003_findings_source_index"));
  });
});

describe("describeMigrationError", () => {
  it("flattens the @forge/sql error chain into one line with the debug context", () => {
    const err = Object.assign(new Error("Failed to execute migration with name v003_findings_source"), {
      migrationName: "v003_findings_source",
      migrationsYetToRun: ["v003_findings_source", "v003_facts"],
      cause: Object.assign(new Error("Unknown SQL execution error"), {
        code: "SQL_EXECUTION_ERROR",
        responseDetails: { status: 400, statusText: "Bad Request", traceId: null },
        context: { debug: { message: "Unsupported operate same column/index" }, queryType: "other" },
      }),
    });
    const line = describeMigrationError(err);
    expect(line.startsWith("migrate failed {")).toBe(true);
    const parsed = JSON.parse(line.slice("migrate failed ".length));
    expect(parsed).toEqual({
      migration: "v003_findings_source",
      yetToRun: ["v003_findings_source", "v003_facts"],
      code: "SQL_EXECUTION_ERROR",
      status: { status: 400, statusText: "Bad Request", traceId: null },
      cause: "Unknown SQL execution error",
      context: { debug: { message: "Unsupported operate same column/index" }, queryType: "other" },
    });
  });

  it("never throws on odd input", () => {
    expect(describeMigrationError(undefined)).toBe("migrate failed {}");
    expect(describeMigrationError("boom")).toBe("migrate failed {}");
    const circular: Record<string, unknown> = { message: "x" };
    circular.self = circular;
    expect(describeMigrationError({ message: "plain", cause: { message: "deep", context: circular } })).toBe("migrate failed deep");
  });
});
