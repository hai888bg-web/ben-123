import { describe, expect, it } from "vitest";
import { filterHtgJobMemory, isHtgJobHistoryText } from "./htg-job-memory.js";
describe("HTG job memory isolation", () => {
  it("strips job-specific history but retains durable user preferences", () => {
    const job = "htg-" + "a".repeat(32);
    expect(isHtgJobHistoryText("Job " + job + " failed")).toBe(true);
    expect(isHtgJobHistoryText("BLOCKED_QC")).toBe(true);
    expect(filterHtgJobMemory("Prefers reports in Vietnamese\n" + job + " BLOCKED_TIMEOUT\nUses local voice")).toBe("Prefers reports in Vietnamese\nUses local voice");
    expect(isHtgJobHistoryText("Prefers reports in Vietnamese")).toBe(false);
  });
});
