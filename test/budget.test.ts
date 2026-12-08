import { describe, expect, it } from "vitest";
import { DEFAULT_NIGHT_BUDGET, MAX_NIGHT_BUDGET, parseNightBudget, planNight, type SpaceDemand } from "../src/scan/orchestrate";
import { parseSpacesDraft, spacesDraft } from "../src/ui/dashboardRows";

const heads = (spaceId: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${spaceId}-${i + 1}`, spaceId, title: `p${i + 1}`, version: 1 }));
const ids = (plan: Map<string, { id: string }[]>, spaceId: string) => (plan.get(spaceId) ?? []).map((h) => h.id);

describe("planNight (T26)", () => {
  it("scans everything when the demand fits the night budget", () => {
    const plan = planNight([{ spaceId: "a", todo: heads("a", 3) }, { spaceId: "b", todo: heads("b", 2) }], 10);
    expect(ids(plan, "a")).toEqual(["a-1", "a-2", "a-3"]);
    expect(ids(plan, "b")).toEqual(["b-1", "b-2"]);
  });

  it("shares the night budget fairly: a big space cannot starve a small one", () => {
    const plan = planNight([{ spaceId: "big", todo: heads("big", 1000) }, { spaceId: "small", todo: heads("small", 5) }], 100);
    expect(ids(plan, "small")).toHaveLength(5);
    expect(ids(plan, "big")).toHaveLength(95);
  });

  it("splits an uneven remainder in configuration order, one page at a time", () => {
    const plan = planNight([{ spaceId: "a", todo: heads("a", 50) }, { spaceId: "b", todo: heads("b", 50) }, { spaceId: "c", todo: heads("c", 50) }], 10);
    expect([ids(plan, "a").length, ids(plan, "b").length, ids(plan, "c").length]).toEqual([4, 3, 3]);
  });

  it("keeps the list order inside a space, so the deferred tail is reached on a later night", () => {
    const plan = planNight([{ spaceId: "a", todo: heads("a", 6) }], 4);
    expect(ids(plan, "a")).toEqual(["a-1", "a-2", "a-3", "a-4"]);
  });

  it("honours a per-space cap below the fair share and gives the rest to the others", () => {
    const demands: SpaceDemand[] = [
      { spaceId: "capped", todo: heads("capped", 100), maxPagesPerNight: 10 },
      { spaceId: "free", todo: heads("free", 100) },
    ];
    const plan = planNight(demands, 100);
    expect(ids(plan, "capped")).toHaveLength(10);
    expect(ids(plan, "free")).toHaveLength(90);
  });

  it("a per-space cap never raises a space above the night budget", () => {
    const plan = planNight([{ spaceId: "a", todo: heads("a", 100), maxPagesPerNight: 1000 }], 30);
    expect(ids(plan, "a")).toHaveLength(30);
  });

  it("returns an entry for every space, empty when nothing is due or the budget is spent", () => {
    const plan = planNight([{ spaceId: "a", todo: [] }, { spaceId: "b", todo: heads("b", 2) }], 0);
    expect(ids(plan, "a")).toEqual([]);
    expect(ids(plan, "b")).toEqual([]);
    expect([...plan.keys()]).toEqual(["a", "b"]);
  });

  it("the deferred pages of a night are exactly the ones a following night picks up", () => {
    const todo = heads("a", 7);
    const first = planNight([{ spaceId: "a", todo }], 3).get("a")!;
    const left = todo.filter((h) => !first.some((f) => f.id === h.id)); // scanned pages leave the version diff
    const second = planNight([{ spaceId: "a", todo: left }], 3).get("a")!;
    const third = planNight([{ spaceId: "a", todo: left.filter((h) => !second.some((f) => f.id === h.id)) }], 3).get("a")!;
    expect([...first, ...second, ...third].map((h) => h.id)).toEqual(todo.map((h) => h.id));
  });
});

describe("parseNightBudget", () => {
  it("defaults when nothing is stored", () => {
    expect(parseNightBudget(undefined)).toBe(DEFAULT_NIGHT_BUDGET);
    expect(parseNightBudget(null)).toBe(DEFAULT_NIGHT_BUDGET);
    expect(parseNightBudget("")).toBe(DEFAULT_NIGHT_BUDGET);
  });

  it("accepts integers and numeric strings within range", () => {
    expect(parseNightBudget(250)).toBe(250);
    expect(parseNightBudget(" 40 ")).toBe(40);
    expect(parseNightBudget(1)).toBe(1);
    expect(parseNightBudget(MAX_NIGHT_BUDGET)).toBe(MAX_NIGHT_BUDGET);
  });

  it("falls back to the default on zero, negatives, fractions, oversize or garbage", () => {
    for (const bad of [0, -5, 2.5, MAX_NIGHT_BUDGET + 1, "lots", "1e3", {}, [], true, NaN]) {
      expect(parseNightBudget(bad)).toBe(DEFAULT_NIGHT_BUDGET);
    }
  });
});

describe("spaces draft (dashboard field)", () => {
  it("parses ids, trims, drops blanks and duplicates", () => {
    expect(parseSpacesDraft(" 123, 456,,123 ", [])).toEqual([{ spaceId: "123" }, { spaceId: "456" }]);
  });

  it("reads a per-space cap as id:N and ignores a cap that is not a positive integer", () => {
    expect(parseSpacesDraft("123:200, 456:0, 789:x, 42:2.5", [])).toEqual([
      { spaceId: "123", maxPagesPerNight: 200 },
      { spaceId: "456" },
      { spaceId: "789" },
      { spaceId: "42" },
    ]);
  });

  it("keeps the space key an admin saved before; the cap follows the draft", () => {
    const previous = [{ spaceId: "123", spaceKey: "DOCS", maxPagesPerNight: 50 }];
    expect(parseSpacesDraft("123, 9", previous)).toEqual([{ spaceId: "123", spaceKey: "DOCS" }, { spaceId: "9" }]);
    expect(parseSpacesDraft("123:70", previous)).toEqual([{ spaceId: "123", spaceKey: "DOCS", maxPagesPerNight: 70 }]);
  });

  it("round-trips through the draft text", () => {
    const spaces = [{ spaceId: "123", spaceKey: "DOCS", maxPagesPerNight: 50 }, { spaceId: "456" }];
    expect(spacesDraft(spaces)).toBe("123:50,456");
    expect(parseSpacesDraft(spacesDraft(spaces), spaces)).toEqual(spaces);
  });
});
