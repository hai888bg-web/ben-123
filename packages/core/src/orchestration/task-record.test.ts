import { describe, expect, it } from "vitest";
import type { Evidence, TaskRecord } from "./task-record.js";
import {
  heartbeat,
  isProductionDone,
  liveness,
  markProgress,
  nextAttempt,
  pastDeadline,
  summarize,
} from "./task-record.js";

const NOW = "2026-12-01T12:00:00.000Z";
const MINUTE = 60 * 1000;

function minutesAgo(minutes: number): string {
  return new Date(Date.parse(NOW) - minutes * MINUTE).toISOString();
}

function makeRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    botId: "bot-huy",
    status: "running",
    currentStep: "render",
    checkpointId: null,
    attempts: 1,
    deadlineAt: null,
    lastHeartbeatAt: minutesAgo(1),
    errorCause: null,
    nextAction: null,
    evidence: [],
    progressMarker: null,
    lastProgressAt: minutesAgo(1),
    createdAt: minutesAgo(10),
    updatedAt: minutesAgo(1),
    ...overrides,
  };
}

function evidence(kind: Evidence["kind"]): Evidence {
  return { kind, uri: `mock/path/${kind}.txt`, createdAt: NOW };
}

describe("heartbeat", () => {
  it("trả bản ghi mới, cập nhật nhịp tim và không sửa bản ghi cũ", () => {
    const before = makeRecord({ lastHeartbeatAt: minutesAgo(3) });
    const after = heartbeat(before, NOW);

    expect(after).not.toBe(before);
    expect(after.lastHeartbeatAt).toBe(NOW);
    expect(after.updatedAt).toBe(NOW);
    expect(before.lastHeartbeatAt).toBe(minutesAgo(3));
    // Nhịp tim không phải tiến triển: mốc tiến triển giữ nguyên.
    expect(after.lastProgressAt).toBe(minutesAgo(1));
  });
});

describe("liveness", () => {
  it("phân biệt worker còn sống nhưng việc treo với việc đang tiến triển", () => {
    const staleMs = 5 * MINUTE;
    // Worker vừa đập nhịp 1 phút trước, nhưng tiến triển đã đứng 60 phút.
    const stalled = makeRecord({
      lastHeartbeatAt: minutesAgo(1),
      lastProgressAt: minutesAgo(60),
    });
    // Cùng nhịp tim tươi, tiến triển mới 1 phút trước.
    const progressing = makeRecord({
      lastHeartbeatAt: minutesAgo(1),
      lastProgressAt: minutesAgo(1),
    });

    expect(liveness(stalled, NOW, { staleMs })).toBe("alive_but_stalled");
    expect(liveness(progressing, NOW, { staleMs })).toBe("alive_and_progressing");
  });

  it("coi là chết khi mất nhịp tim quá hạn, không phụ thuộc tiến triển", () => {
    const record = makeRecord({
      lastHeartbeatAt: minutesAgo(30),
      lastProgressAt: minutesAgo(30),
    });
    expect(liveness(record, NOW, { staleMs: 5 * MINUTE })).toBe("dead");
  });

  it("trả finished và blocked theo trạng thái, không đếm là chết", () => {
    expect(liveness(makeRecord({ status: "done" }), NOW)).toBe("finished");
    expect(liveness(makeRecord({ status: "failed" }), NOW)).toBe("finished");
    expect(liveness(makeRecord({ status: "blocked" }), NOW)).toBe("blocked");
    expect(liveness(makeRecord({ status: "waiting_input" }), NOW)).toBe("blocked");
  });

  it("việc vừa tạo, chưa có mốc tiến triển, được coi là đang tiến triển", () => {
    const fresh = makeRecord({
      status: "queued",
      lastHeartbeatAt: minutesAgo(1),
      lastProgressAt: null,
      createdAt: minutesAgo(1),
    });
    expect(liveness(fresh, NOW, { staleMs: 5 * MINUTE })).toBe("alive_and_progressing");
  });
});

describe("nextAttempt", () => {
  it("còn lượt thì retry, hết lượt thì nâng cấp hoặc thay người", () => {
    const record = makeRecord({ attempts: 2 });
    expect(nextAttempt(record, NOW, { maxAttempts: 3 })).toBe("retry");
    expect(nextAttempt(record, NOW, { maxAttempts: 2 })).toBe("escalate_or_replace");
    expect(nextAttempt(makeRecord({ attempts: 5 }), NOW, { maxAttempts: 3 })).toBe(
      "escalate_or_replace",
    );
  });

  it("việc đã xong thì không thử lại", () => {
    expect(nextAttempt(makeRecord({ status: "done" }), NOW, { maxAttempts: 3 })).toBe("finished");
  });
});

describe("pastDeadline", () => {
  it("nhận đúng việc quá hạn, chưa tới hạn và không đặt hạn", () => {
    expect(pastDeadline(makeRecord({ deadlineAt: minutesAgo(1) }), NOW)).toBe(true);
    expect(
      pastDeadline(
        makeRecord({ deadlineAt: new Date(Date.parse(NOW) + 10 * MINUTE).toISOString() }),
        NOW,
      ),
    ).toBe(false);
    expect(pastDeadline(makeRecord({ deadlineAt: null }), NOW)).toBe(false);
  });
});

describe("isProductionDone", () => {
  it("status done nhưng thiếu bằng chứng bắt buộc thì chưa phải hoàn thành sản xuất", () => {
    const done = makeRecord({
      status: "done",
      evidence: [evidence("artifact")],
    });
    expect(isProductionDone(done, ["artifact"])).toBe(true);
    expect(isProductionDone(done, ["artifact", "receipt"])).toBe(false);
    expect(isProductionDone(done, ["review"])).toBe(false);
    expect(isProductionDone(done, [])).toBe(true);
  });

  it("có đủ bằng chứng nhưng chưa done thì vẫn chưa hoàn thành sản xuất", () => {
    const running = makeRecord({
      status: "running",
      evidence: [evidence("artifact"), evidence("receipt")],
    });
    expect(isProductionDone(running, ["artifact", "receipt"])).toBe(false);
  });
});

describe("summarize", () => {
  it("đếm theo sức sống thật và tính phần thiếu so với chỉ tiêu", () => {
    const tasks: TaskRecord[] = [
      makeRecord({
        id: "a",
        lastHeartbeatAt: minutesAgo(1),
        lastProgressAt: minutesAgo(1),
      }),
      makeRecord({
        id: "b",
        lastHeartbeatAt: minutesAgo(1),
        lastProgressAt: minutesAgo(60),
      }),
      makeRecord({ id: "c", lastHeartbeatAt: minutesAgo(30) }),
      makeRecord({ id: "d", status: "blocked" }),
      makeRecord({ id: "e", status: "done", evidence: [evidence("artifact")] }),
      makeRecord({ id: "f", status: "done" }),
      makeRecord({ id: "g", status: "queued", createdAt: minutesAgo(1) }),
    ];

    const summary = summarize(tasks, { targetCount: 4, now: NOW, staleMs: 5 * MINUTE });

    expect(summary.total).toBe(7);
    expect(summary.running).toBe(2); // a, g
    expect(summary.stalled).toBe(1); // b
    expect(summary.dead).toBe(1); // c
    expect(summary.blocked).toBe(1); // d
    expect(summary.done).toBe(2); // e, f
    expect(summary.missing).toBe(2); // 4 - 2
  });

  it("không trả phần thiếu âm khi vượt chỉ tiêu", () => {
    const summary = summarize([makeRecord({ status: "done" })], {
      targetCount: 0,
      now: NOW,
    });
    expect(summary.missing).toBe(0);
  });
});

describe("markProgress", () => {
  it("cập nhật dấu hiệu và mốc tiến triển, không sửa bản ghi cũ", () => {
    const before = makeRecord({ progressMarker: "step:render:1" });
    const after = markProgress(before, "step:render:2", NOW);
    expect(after.progressMarker).toBe("step:render:2");
    expect(after.lastProgressAt).toBe(NOW);
    expect(before.progressMarker).toBe("step:render:1");
  });
});
