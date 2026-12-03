import { describe, expect, it } from "vitest";
import type { TaskExperience } from "./error-taxonomy.js";
import {
  appendExperience,
  classify,
  decide,
  isNeverSkippable,
  NEVER_SKIPPABLE_CODES,
  toPromptMemory,
} from "./error-taxonomy.js";

/** Kinh nghiệm mẫu, đủ dài để cắt theo maxChars. */
function sampleExperience(): TaskExperience {
  return {
    taskId: "job-0001",
    botId: "bot-huy",
    accountScopeId: "scope-demo",
    outcome: "partial",
    errorsMet: ["retention_ratio_deviation", "timeout"],
    verifiedCauses: [
      "Bản cắt giữ 28% nguồn vì bỏ sót hai đoạn hội thoại giữa sự kiện",
      "Máy dựng lại sau khi worker khởi động lại giữa lúc render",
      "Tệp tạm bị hỏng nhưng tệp nguồn gốc vẫn đọc được và checksum khớp",
    ],
    failedApproaches: [
      "Chạy lại y nguyên timeline cũ, tỷ lệ giữ vẫn 28%",
      "Tăng tốc render để kịp giờ đăng, video bị mất tiếng ở đoạn cuối",
    ],
    successfulApproach: "Cắt lại theo đúng timeline đã duyệt rồi render lại từ đầu",
    lessons: [
      "Đo lại tỷ lệ giữ nguồn sau mỗi lần cắt thay vì tin vào kế hoạch",
      "Không dùng lại tệp tạm khi worker vừa khởi động lại",
      "Ghi số đo thật vào manifest để lần sau so sánh",
    ],
    createdAt: "2026-12-01T06:00:00.000Z",
  };
}

/** Quyết định với lịch sử rỗng. */
function decisionFor(classification: ReturnType<typeof classify>) {
  return decide(classification, { attempts: [] });
}

describe("phân loại lỗi", () => {
  it("nhóm A gồm lỗi tạm thời và tệp tạm hỏng", () => {
    for (const code of [
      "timeout",
      "network_flaky",
      "worker_restarted",
      "temp_file_corrupt",
    ] as const) {
      expect(classify({ code }).class).toBe("A_recoverable");
      expect(isNeverSkippable(code)).toBe(false);
    }
  });

  it("nhóm B gồm lệch nhỏ, cảnh báo không chặn", () => {
    for (const code of [
      "audio_volume_deviation",
      "font_size_deviation",
      "non_blocking_warning",
    ] as const) {
      const classification = classify({ code });
      expect(classification.class).toBe("B_minor");
      expect(decisionFor(classification)).toBe("skip_with_warning");
    }
  });

  it("mã lạ không bị đoán là nhẹ", () => {
    const classification = classify({ code: "not_a_real_code" as never });
    expect(classification.class).toBe("C_fatal_for_task");
    expect(decide(classification)).toBe("escalate_to_operator");
  });
});

describe("dung sai tỷ lệ giữ nguồn", () => {
  const code = "retention_ratio_deviation";
  const at = (retentionPercent: number, config = {}) =>
    classify({ code, retentionPercent }, config);

  it("đúng biên 5 điểm phần trăm: 5–40% là nhóm B", () => {
    expect(at(10).class).toBe("B_minor");
    expect(at(35).class).toBe("B_minor");
    // Đúng biên dưới và biên trên của dung sai vẫn là B, chỉ cảnh báo.
    expect(at(5).class).toBe("B_minor");
    expect(at(40).class).toBe("B_minor");
    expect(at(5).retention?.withinTolerance).toBe(true);
    expect(at(5).retention?.withinTarget).toBe(false);
    expect(at(40).retention?.withinTolerance).toBe(true);
  });

  it("vượt biên một chút là nhóm A, cần cắt lại", () => {
    expect(at(4.9).class).toBe("A_recoverable");
    expect(at(40.1).class).toBe("A_recoverable");
    expect(at(4.9).retention?.withinTolerance).toBe(false);
    expect(decisionFor(at(4.9))).toBe("retry_with_change");
  });

  it("biên đổi theo cấu hình truyền vào, không hard-code", () => {
    expect(at(8).class).toBe("B_minor");
    // Dung sai 3: biên còn 7–38, nên 6.9 là ngoài biên còn 7 đúng biên.
    expect(at(6.9, { retentionTolerancePercent: 3 }).class).toBe("A_recoverable");
    expect(at(7, { retentionTolerancePercent: 3 }).class).toBe("B_minor");
    expect(at(38, { retentionTolerancePercent: 3 }).class).toBe("B_minor");
    expect(at(38, { retentionTolerancePercent: 1 }).class).toBe("A_recoverable");
    expect(at(7, { retentionTolerancePercent: 3 }).retention?.toleratedMinPercent).toBe(7);
    expect(at(40).retention?.toleratedMaxPercent).toBe(40);
  });
});

describe("quyết định khi lỗi lặp lại", () => {
  const timeout = classify({ code: "timeout" });
  const attempts = (times: number) =>
    Array.from({ length: times }, () => ({ code: "timeout" as const }));

  it("cùng một mã lặp 3 lần thì không còn retry", () => {
    expect(decide(timeout, { attempts: [] })).toBe("retry");
    expect(decide(timeout, { attempts: attempts(1) })).toBe("retry");
    // Lần thứ ba: 2 lần trước + lần này, không được trả "retry".
    const third = decide(timeout, { attempts: attempts(2) });
    expect(third).not.toBe("retry");
    expect(third).toBe("retry_with_change");
  });

  it("lặp tiếp thì chuyển người vận hành", () => {
    expect(decide(timeout, { attempts: attempts(4) })).toBe("escalate_to_operator");
    expect(decide(timeout, { attempts: attempts(9) })).toBe("escalate_to_operator");
  });

  it("mã khác không làm tăng số lần lặp", () => {
    const history = {
      attempts: [{ code: "network_flaky" as const }, { code: "worker_restarted" as const }],
    };
    expect(decide(timeout, history)).toBe("retry");
  });

  it("tệp tạm hỏng lặp 3 lần thì thay bản khác từ nguồn tốt", () => {
    const corrupt = classify({ code: "temp_file_corrupt" });
    const corruptHistory = (times: number) =>
      Array.from({ length: times }, () => ({ code: "temp_file_corrupt" as const }));
    expect(decide(corrupt, { attempts: corruptHistory(1) })).toBe("retry");
    expect(decide(corrupt, { attempts: corruptHistory(2) })).toBe("drop_source_and_replace");
  });
});

describe("nhóm C không bao giờ được bỏ qua", () => {
  const fatalCodes = [
    "source_rights_missing",
    "data_integrity_failed",
    "security_violation",
    "duplicate_publish_risk",
    "source_unrecoverable",
  ] as const;

  it("mọi mã nhóm C đều không được bỏ qua", () => {
    for (const code of fatalCodes) {
      expect(NEVER_SKIPPABLE_CODES.has(code)).toBe(true);
      expect(isNeverSkippable(code)).toBe(true);
      const classification = classify({ code });
      expect(classification.class).toBe("C_fatal_for_task");
      expect(classification.neverSkippable).toBe(true);
      // Kể cả khi lỗi đã lặp rất nhiều lần, không bao giờ skip.
      for (const times of [0, 1, 2, 3, 5, 9]) {
        const history = { attempts: Array.from({ length: times }, () => ({ code })) };
        expect(decide(classification, history)).toBe("escalate_to_operator");
        expect(decide(classification, history)).not.toBe("skip_with_warning");
      }
    }
  });

  it("mã nhóm A/B không lọt vào danh sách không được bỏ qua", () => {
    expect(isNeverSkippable("timeout")).toBe(false);
    expect(isNeverSkippable("network_flaky")).toBe(false);
    expect(isNeverSkippable("audio_volume_deviation")).toBe(false);
    expect(isNeverSkippable("non_blocking_warning")).toBe(false);
  });
});

describe("bộ nhớ kinh nghiệm", () => {
  it("cắt bớt bản cũ và giữ bản mới nhất", () => {
    const list = [1, 2, 3].map((n) => ({ ...sampleExperience(), taskId: `job-${n}` }));
    const next = appendExperience(
      list,
      { ...sampleExperience(), taskId: "job-4" },
      { maxEntries: 3 },
    );
    expect(next.map((item) => item.taskId)).toEqual(["job-2", "job-3", "job-4"]);
    // Hàm thuần: danh sách gốc không bị sửa.
    expect(list.map((item) => item.taskId)).toEqual(["job-1", "job-2", "job-3"]);
  });

  it("mặc định giữ tối đa 50 kinh nghiệm", () => {
    let list: TaskExperience[] = [];
    for (let index = 0; index < 60; index += 1) {
      list = appendExperience(list, { ...sampleExperience(), taskId: `job-${index}` });
    }
    expect(list).toHaveLength(50);
    expect(list[0]?.taskId).toBe("job-10");
    expect(list[49]?.taskId).toBe("job-59");
  });

  it("từ chối bản ghi có trường rawLog", () => {
    const withLog = { ...sampleExperience(), rawLog: "dòng log thô" } as unknown as TaskExperience;
    expect(() => appendExperience([], withLog)).toThrow(/raw log/);
    expect(() =>
      appendExperience([], {
        ...sampleExperience(),
        rawLog: undefined,
      } as unknown as TaskExperience),
    ).toThrow(/raw log/);
  });
});

describe("toPromptMemory", () => {
  it("cắt đúng maxChars", () => {
    const experience = sampleExperience();
    expect(toPromptMemory(experience, { maxChars: 120 })).toHaveLength(120);
    expect(toPromptMemory(experience, { maxChars: 1 })).toHaveLength(1);
    expect(toPromptMemory(experience, { maxChars: 0 })).toBe("");
    const full = toPromptMemory(experience, { maxChars: 100_000 });
    expect(full.length).toBeLessThan(100_000);
    expect(full.length).toBeGreaterThan(120);
    expect(toPromptMemory(experience, { maxChars: full.length })).toBe(full);
  });

  it("không bao giờ trả log thô", () => {
    const withLog = {
      ...sampleExperience(),
      rawLog: "RAW_LOG_SECRET dòng log không được lọt ra",
    } as unknown as TaskExperience;
    const memory = toPromptMemory(withLog, { maxChars: 100_000 });
    expect(memory).not.toContain("RAW_LOG_SECRET");
    expect(memory).not.toContain("rawLog");
    expect(memory).toContain("Outcome: partially completed");
  });

  it("từ chối maxChars không hợp lệ", () => {
    expect(() => toPromptMemory(sampleExperience(), { maxChars: -1 })).toThrow(RangeError);
    expect(() => toPromptMemory(sampleExperience(), { maxChars: 1.5 })).toThrow(RangeError);
  });
});
