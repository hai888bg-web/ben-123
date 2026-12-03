import { describe, expect, it } from "vitest";
import type { ActiveWork, CarryOver, WorkSession } from "./work-session.js";
import {
  CONTEXT_ERROR_REPEAT_LIMIT,
  carryOver,
  contextRatio,
  isSafeToRotate,
  planRotation,
  RawMessagesInCarryOverError,
  repeatContextError,
  shouldCheckpoint,
} from "./work-session.js";

function session(overrides: Partial<WorkSession> = {}): WorkSession {
  return {
    sessionId: "s1",
    botId: "bot1",
    taskId: null,
    kind: "chat",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    state: "active",
    contextUsedTokens: 0,
    contextLimitTokens: 1000,
    checkpointId: null,
    ...overrides,
  };
}

function work(overrides: Partial<ActiveWork> = {}): ActiveWork {
  return { ffmpegRunning: false, downloadRunning: false, uploadRunning: false, ...overrides };
}

describe("ngưỡng ngữ cảnh", () => {
  it("đo tỉ lệ ngữ cảnh và chốt đúng biên 49,9% / 50% / 50,1%", () => {
    expect(contextRatio(session({ contextUsedTokens: 499 }))).toBeCloseTo(0.499);
    expect(contextRatio(session({ contextUsedTokens: 500 }))).toBe(0.5);
    expect(contextRatio(session({ contextUsedTokens: 501 }))).toBeCloseTo(0.501);

    expect(shouldCheckpoint(session({ contextUsedTokens: 499 }))).toBe(false);
    expect(shouldCheckpoint(session({ contextUsedTokens: 500 }))).toBe(true);
    expect(shouldCheckpoint(session({ contextUsedTokens: 501 }))).toBe(true);
  });

  it("cho cấu hình lại ngưỡng và chịu được giới hạn bằng 0", () => {
    const used = session({ contextUsedTokens: 300 });
    expect(shouldCheckpoint(used, { threshold: 0.3 })).toBe(true);
    expect(shouldCheckpoint(session({ contextUsedTokens: 499 }), { threshold: 0.6 })).toBe(false);
    const noLimit = session({ contextUsedTokens: 100, contextLimitTokens: 0 });
    expect(contextRatio(noLimit)).toBe(0);
    expect(shouldCheckpoint(noLimit)).toBe(false);
    const over = session({ contextUsedTokens: 1200 });
    expect(contextRatio(over)).toBe(1.2);
    expect(shouldCheckpoint(over)).toBe(true);
  });
});

describe("quyết định chuyển phiên", () => {
  it("chạm ngưỡng thì lưu rồi chuyển, không lưu lại khi đã có bản lưu", () => {
    const plan = planRotation(session({ contextUsedTokens: 500 }), "context_threshold");
    expect(plan).toMatchObject({
      action: "checkpoint_then_rotate",
      reason: "context_threshold",
      nextKind: "chat",
      checkpointRequired: true,
      carryOverRequired: true,
    });
    expect(
      planRotation(session({ checkpointId: "c1" }), "context_threshold").checkpointRequired,
    ).toBe(false);
    expect(
      planRotation(session({ state: "checkpointing" }), "context_threshold").checkpointRequired,
    ).toBe(false);
  });

  it("lỗi ngữ cảnh lặp lại thì tạo phiên phục hồi sạch, không mang tóm tắt", () => {
    const plan = planRotation(session({ contextUsedTokens: 900 }), "context_error_repeat");
    expect(plan).toMatchObject({
      action: "fresh_recovery",
      nextKind: "recovery",
      checkpointRequired: false,
      carryOverRequired: false,
    });
  });

  it("việc đã xong, phiên đã đóng hoặc đã chuyển thì giữ nguyên", () => {
    expect(planRotation(session({ contextUsedTokens: 900 }), "task_completed").action).toBe("keep");
    expect(planRotation(session({ state: "closed" }), "context_threshold").action).toBe("keep");
    expect(planRotation(session({ state: "rotated" }), "context_threshold").action).toBe("keep");
  });

  it("sang ngày mới hoặc worker khởi động lại thì chỉ lưu khi còn việc dở", () => {
    expect(planRotation(session({}), "daily_rollover").action).toBe("fresh_recovery");
    expect(planRotation(session({ kind: "task", taskId: "t1" }), "daily_rollover").action).toBe(
      "checkpoint_then_rotate",
    );
    expect(planRotation(session({}), "worker_restart").action).toBe("fresh_recovery");
    expect(planRotation(session({ contextUsedTokens: 10 }), "worker_restart").action).toBe(
      "checkpoint_then_rotate",
    );
    expect(planRotation(session({ kind: "task", taskId: "t1" }), "worker_restart").action).toBe(
      "checkpoint_then_rotate",
    );
  });
});

describe("bản ghi chuyển phiên", () => {
  it("chỉ gồm tóm tắt, tham chiếu bộ nhớ và id nhiệm vụ đang mở", () => {
    const record = carryOver(session({ sessionId: "s9" }), {
      summary: "  Đã tải xong 3 tệp.  ",
      memoryRefs: ["memory:bot1:style"],
      openTaskIds: ["t1", "t2"],
    });
    expect(record).toEqual({
      fromSessionId: "s9",
      summary: "Đã tải xong 3 tệp.",
      memoryRefs: ["memory:bot1:style"],
      openTaskIds: ["t1", "t2"],
    });
    expect(Object.keys(record).sort()).toEqual([
      "fromSessionId",
      "memoryRefs",
      "openTaskIds",
      "summary",
    ]);
  });

  it("không giữ tham chiếu tới mảng của nơi gọi và bỏ id trùng", () => {
    const refs = ["m1"];
    const ids = ["t1", "t1"];
    const record = carryOver(session(), { summary: "x", memoryRefs: refs, openTaskIds: ids });
    refs.push("m2");
    ids.push("t2");
    expect(record.memoryRefs).toEqual(["m1"]);
    expect(record.openTaskIds).toEqual(["t1"]);
  });

  it("từ chối đầu vào cố mang mảng tin nhắn thô", () => {
    const raw = (extra: Record<string, unknown>) =>
      ({ summary: "x", memoryRefs: [], openTaskIds: [], ...extra }) as unknown as CarryOver;
    expect(() =>
      carryOver(session(), raw({ messages: [{ role: "user", content: "hi" }] })),
    ).toThrow(RawMessagesInCarryOverError);
    expect(() => carryOver(session(), raw({ history: [] }))).toThrow(RawMessagesInCarryOverError);
    try {
      carryOver(session(), raw({ messages: [] }));
      expect.unreachable("phải từ chối");
    } catch (error) {
      expect(error).toBeInstanceOf(RawMessagesInCarryOverError);
      expect((error as RawMessagesInCarryOverError).code).toBe("raw_messages_not_allowed");
      expect((error as Error).message).toContain("messages");
    }
    expect(() => carryOver(session(), { summary: "   ", memoryRefs: [], openTaskIds: [] })).toThrow(
      TypeError,
    );
    expect(() =>
      carryOver(session(), {
        summary: "x",
        memoryRefs: [1 as unknown as string],
        openTaskIds: [],
      }),
    ).toThrow(TypeError);
  });
});

describe("hoãn chuyển phiên khi còn tiến trình", () => {
  it("chỉ an toàn khi không có tiến trình nào đang chạy", () => {
    expect(isSafeToRotate(work())).toBe(true);
    expect(isSafeToRotate(work({ ffmpegRunning: true }))).toBe(false);
    expect(isSafeToRotate(work({ downloadRunning: true }))).toBe(false);
    expect(isSafeToRotate(work({ uploadRunning: true }))).toBe(false);
  });
});

describe("lỗi ngữ cảnh lặp lại", () => {
  it("buộc phiên phục hồi sạch từ lần thứ 3, không phải lần thứ 2", () => {
    expect(CONTEXT_ERROR_REPEAT_LIMIT).toBe(3);
    expect(repeatContextError(0)).toBe(false);
    expect(repeatContextError(1)).toBe(false);
    expect(repeatContextError(2)).toBe(false);
    expect(repeatContextError(3)).toBe(true);
    expect(repeatContextError(4)).toBe(true);
    expect(repeatContextError(Number.NaN)).toBe(false);
  });
});
