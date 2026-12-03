import { describe, expect, it } from "vitest";
import type { WorkCheckpoint, WorkSessionRow } from "./work-session-store.js";
import {
  buildCarryOver,
  checkpoint,
  closeSession,
  isOpen,
  openSession,
  recordRatio,
  WorkSessionClosedError,
} from "./work-session-store.js";

const NOW = "2026-12-01T07:00:00.000Z";
const LATER = "2026-12-01T07:30:00.000Z";

function row(overrides: Partial<WorkSessionRow> = {}): WorkSessionRow {
  return {
    id: "ws1",
    spaceId: "space1",
    botId: "bot-sy",
    threadId: "thread1",
    taskId: null,
    kind: "main",
    state: "open",
    contextRatio: 0,
    openedAt: NOW,
    closedAt: null,
    closedReason: null,
    ...overrides,
  };
}

function stored(overrides: Partial<WorkCheckpoint> = {}): WorkCheckpoint {
  return {
    sessionId: "ws1",
    summary: "Đã dựng xong khung trang báo cáo, còn phần biểu đồ.",
    steps: ["dựng khung", "nối dữ liệu"],
    evidence: ["artifact:board-17"],
    learnings: ["đọc schema trước khi viết truy vấn"],
    openTaskIds: ["task-9"],
    createdAt: NOW,
    ...overrides,
  };
}

describe("mở phiên", () => {
  it("phiên đầu tiên không có gì để đóng", () => {
    const plan = openSession(null, {
      id: "ws1",
      spaceId: "space1",
      botId: "bot-sy",
      threadId: "thread1",
      taskId: "task-1",
      kind: "main",
      now: NOW,
    });
    expect(plan.rotatedFromSessionId).toBeNull();
    expect(plan.rotatedAt).toBeNull();
    expect(plan.next.state).toBe("open");
    expect(plan.next.contextRatio).toBe(0);
    expect(plan.next.taskId).toBe("task-1");
    expect(plan.next.closedAt).toBeNull();
  });

  it("phiên trước còn mở thì phải đóng nó trước, phiên mới sạch ngữ cảnh", () => {
    const previous = row({ id: "ws-cu", contextRatio: 0.62 });
    const plan = openSession(previous, {
      id: "ws-moi",
      spaceId: "space1",
      botId: "bot-sy",
      threadId: "thread1",
      taskId: "task-2",
      kind: "main",
      now: LATER,
    });
    expect(plan.rotatedFromSessionId).toBe("ws-cu");
    expect(plan.rotatedAt).toBe(LATER);
    expect(plan.next.id).toBe("ws-moi");
    expect(plan.next.contextRatio).toBe(0);
    expect(plan.next.openedAt).toBe(LATER);
  });

  it("phiên trước đã đóng thì không đóng lại", () => {
    const previous = row({ id: "ws-cu", state: "closed", closedAt: NOW });
    const plan = openSession(previous, {
      id: "ws-moi",
      spaceId: "space1",
      botId: "bot-sy",
      threadId: "thread1",
      taskId: null,
      kind: "main",
      now: LATER,
    });
    expect(plan.rotatedFromSessionId).toBeNull();
  });

  it("phiên của bot khác bị từ chối", () => {
    const previous = row({ botId: "bot-trang" });
    expect(() =>
      openSession(previous, {
        id: "ws-moi",
        spaceId: "space1",
        botId: "bot-sy",
        threadId: "thread1",
        taskId: null,
        kind: "main",
        now: LATER,
      }),
    ).toThrow(TypeError);
  });
});

describe("đo ngữ cảnh", () => {
  it("chốt đúng biên 49,9% / 50% / 50,1%", () => {
    const before = recordRatio(row(), { usedTokens: 499, limitTokens: 1000 });
    expect(before.contextRatio).toBeCloseTo(0.499);
    expect(before.checkpointDue).toBe(false);
    expect(before.state).toBe("open");

    const at = recordRatio(row(), { usedTokens: 500, limitTokens: 1000 });
    expect(at.contextRatio).toBe(0.5);
    expect(at.checkpointDue).toBe(true);
    expect(at.state).toBe("checkpointing");

    const after = recordRatio(row(), { usedTokens: 501, limitTokens: 1000 });
    expect(after.checkpointDue).toBe(true);
  });

  it("giới hạn bằng 0 không chia cho 0 và không đòi bản lưu", () => {
    const measured = recordRatio(row(), { usedTokens: 100, limitTokens: 0 });
    expect(measured.contextRatio).toBe(0);
    expect(measured.checkpointDue).toBe(false);
  });

  it("phiên đã đóng và số âm bị từ chối", () => {
    expect(() => recordRatio(row({ state: "closed" }), { usedTokens: 1, limitTokens: 2 })).toThrow(
      WorkSessionClosedError,
    );
    expect(() => recordRatio(row(), { usedTokens: -1, limitTokens: 10 })).toThrow(TypeError);
  });
});

describe("bản lưu", () => {
  it("giữ đúng các khoá cho phép và cắt khoảng trắng, bỏ trùng", () => {
    const saved = checkpoint(row(), {
      summary: "  dựng xong khung  ",
      steps: [" bước 1 ", "bước 1", "bước 2"],
      now: NOW,
    });
    expect(saved.summary).toBe("dựng xong khung");
    expect(saved.steps).toEqual(["bước 1", "bước 2"]);
    expect(saved.sessionId).toBe("ws1");
    expect(saved.createdAt).toBe(NOW);
    expect(Object.keys(saved).sort()).toEqual(
      ["createdAt", "evidence", "learnings", "openTaskIds", "sessionId", "steps", "summary"].sort(),
    );
  });

  it("từ chối tin nhắn thô, log, khoá lạ và tóm tắt rỗng", () => {
    const base = { summary: "ok", now: NOW };
    expect(() => checkpoint(row(), { ...base, messages: [] } as never)).toThrow(/messages/);
    expect(() => checkpoint(row(), { ...base, history: [] } as never)).toThrow(/history/);
    expect(() => checkpoint(row(), { ...base, logs: [] } as never)).toThrow(/logs/);
    expect(() => checkpoint(row(), { ...base, stack: "..." } as never)).toThrow(/stack/);
    expect(() => checkpoint(row(), { ...base, transcript: [] } as never)).toThrow(/transcript/);
    expect(() => checkpoint(row(), { ...base, turns: [] } as never)).toThrow(/turns/);
    expect(() => checkpoint(row(), { ...base, extra: 1 } as never)).toThrow(/khoá lạ/);
    expect(() => checkpoint(row(), { summary: "   ", now: NOW })).toThrow(TypeError);
    expect(() => checkpoint(row(), { summary: "x".repeat(601), now: NOW })).toThrow(TypeError);
    expect(() => checkpoint(row({ state: "closed" }), { summary: "ok", now: NOW })).toThrow(
      WorkSessionClosedError,
    );
  });

  it("giới hạn số mục để bản lưu là bộ nhớ cô đặc", () => {
    const many = Array.from({ length: 21 }, (_, index) => `mục ${index}`);
    expect(() => checkpoint(row(), { summary: "ok", steps: many, now: NOW })).toThrow(/quá 20 mục/);
    const long = "x".repeat(301);
    expect(() => checkpoint(row(), { summary: "ok", steps: [long], now: NOW })).toThrow(/300/);
  });
});

describe("bản ghi chuyển phiên", () => {
  it("chỉ mang tóm tắt, tham chiếu bộ nhớ và id việc còn mở", () => {
    const moved = buildCarryOver(row({ taskId: "task-9" }), stored());
    expect(moved.fromSessionId).toBe("ws1");
    expect(moved.summary).toBe(stored().summary);
    expect(moved.memoryRefs).toEqual(["artifact:board-17"]);
    expect(moved.openTaskIds).toEqual(["task-9"]);
    const json = JSON.stringify(moved);
    for (const key of ["messages", "history", "transcript", "turns", "logs"]) {
      expect(json).not.toContain(key);
    }
  });

  it("việc đã xong thì không mang sang phiên mới", () => {
    const done = buildCarryOver(row({ taskId: "task-9" }), stored({ openTaskIds: [] }), {
      reason: "task_completed",
    });
    expect(done.openTaskIds).toEqual([]);
    const kept = buildCarryOver(row({ taskId: "task-9" }), stored({ openTaskIds: [] }), {
      reason: "context_threshold",
    });
    expect(kept.openTaskIds).toEqual(["task-9"]);
  });

  it("bản lưu của phiên khác bị từ chối", () => {
    expect(() => buildCarryOver(row({ id: "ws-khac" }), stored())).toThrow(TypeError);
  });
});

describe("đóng phiên", () => {
  it("đóng phiên kèm bản lưu thật và bản ghi chuyển phiên", () => {
    const closed = closeSession(row({ taskId: "task-9" }), {
      reason: "context_threshold",
      checkpoint: stored(),
      now: LATER,
    });
    expect(closed.session.state).toBe("closed");
    expect(closed.session.closedAt).toBe(LATER);
    expect(closed.session.closedReason).toBe("context_threshold");
    expect(closed.checkpoint.summary).toBe(stored().summary);
    expect(closed.carryOver.fromSessionId).toBe("ws1");
    expect(closed.carryOver.openTaskIds).toContain("task-9");
    expect(isOpen(closed.session)).toBe(false);
  });

  it("đóng lần hai hoặc đóng bằng bản lưu phiên khác đều bị từ chối", () => {
    const closed = closeSession(row(), {
      reason: "task_completed",
      checkpoint: stored(),
      now: LATER,
    });
    expect(() =>
      closeSession(closed.session, { reason: "rotated", checkpoint: stored(), now: LATER }),
    ).toThrow(WorkSessionClosedError);
    expect(() =>
      closeSession(row(), {
        reason: "rotated",
        checkpoint: stored({ sessionId: "ws-khac" }),
        now: LATER,
      }),
    ).toThrow(TypeError);
  });
});
