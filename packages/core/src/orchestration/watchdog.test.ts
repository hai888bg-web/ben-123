import { describe, expect, it } from "vitest";
import type { Observation } from "./watchdog.js";
import {
  audit,
  isBlockedJobStatus,
  isTerminalJobStatus,
  nextCheckAt,
  shouldWakeModel,
  WATCHDOG_CHECK_INTERVAL_MS,
} from "./watchdog.js";

const NOW = Date.parse("2026-12-01T13:00:00Z");
const MINUTE = 60 * 1000;

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    bots: [],
    jobs: [],
    completedVideos: 0,
    targetVideos: 0,
    ...overrides,
  };
}

describe("audit", () => {
  it("job treo nhưng còn tiến trình thì phục hồi từ checkpoint", () => {
    const report = audit(
      observation({
        jobs: [
          {
            jobId: "job-treo",
            status: "RENDERING",
            hasLiveProcess: true,
            lastProgressAt: NOW - 15 * MINUTE,
            attempts: 1,
          },
        ],
      }),
      NOW,
    );

    expect(report.stalledJobs.map((job) => job.jobId)).toEqual(["job-treo"]);
    expect(report.stalledJobs[0]?.action).toBe("recover_from_checkpoint");
    expect(report.stalledJobs[0]?.stalledForMs).toBe(15 * MINUTE);
    expect(report.deadJobs).toEqual([]);
    expect(report.progressingJobs).toEqual([]);
    // Có việc thật nên phải đánh thức model.
    expect(shouldWakeModel(report)).toBe(true);
  });

  it("job mất tiến trình thì đưa lại vào hàng đợi", () => {
    const report = audit(
      observation({
        jobs: [
          {
            jobId: "job-chet",
            status: "ANALYZING",
            hasLiveProcess: false,
            lastProgressAt: NOW - 2 * MINUTE,
            attempts: 1,
          },
        ],
      }),
      NOW,
    );

    expect(report.deadJobs.map((job) => job.jobId)).toEqual(["job-chet"]);
    expect(report.deadJobs[0]?.action).toBe("requeue");
    expect(report.stalledJobs).toEqual([]);
    expect(report.findings.map((finding) => finding.kind)).toContain("job");
  });

  it("job BLOCKED thì chuyển người vận hành, quá 3 lần thử thì thay nhiệm vụ", () => {
    const blocked = audit(
      observation({
        jobs: [
          {
            jobId: "job-chan",
            status: "BLOCKED_ASSET",
            hasLiveProcess: false,
            lastProgressAt: NOW - 30 * MINUTE,
            attempts: 1,
          },
        ],
      }),
      NOW,
    );
    expect(blocked.blockedJobs.map((job) => job.jobId)).toEqual(["job-chan"]);
    expect(blocked.blockedJobs[0]?.action).toBe("escalate_to_operator");
    expect(blocked.deadJobs).toEqual([]);

    const exhausted = audit(
      observation({
        jobs: [
          {
            jobId: "job-chan",
            status: "BLOCKED_ASSET",
            hasLiveProcess: false,
            lastProgressAt: NOW - 30 * MINUTE,
            attempts: 4,
          },
        ],
      }),
      NOW,
    );
    expect(exhausted.blockedJobs[0]?.reason).toBe("attempts_exceeded");
    expect(exhausted.blockedJobs[0]?.action).toBe("create_replacement_task");
  });

  it("job đã kết thúc không bị coi là treo hay chết", () => {
    const report = audit(
      observation({
        jobs: [
          {
            jobId: "job-xong",
            status: "PREVIEW_READY",
            hasLiveProcess: false,
            lastProgressAt: NOW - 60 * MINUTE,
            attempts: 1,
          },
        ],
      }),
      NOW,
    );
    expect(report.stalledJobs).toEqual([]);
    expect(report.deadJobs).toEqual([]);
    expect(report.blockedJobs).toEqual([]);
    expect(shouldWakeModel(report)).toBe(false);
  });

  it("đếm đúng số video đã xong và còn thiếu chỉ tiêu", () => {
    const report = audit(observation({ completedVideos: 2, targetVideos: 5 }), NOW);
    expect(report.completedVideos).toBe(2);
    expect(report.missingVideos).toBe(3);
    // Còn thiếu mà không còn việc nào chạy: phải tạo nhiệm vụ mới.
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.kind).toBe("goal");
    expect(report.findings[0]?.action).toBe("create_replacement_task");
    expect(shouldWakeModel(report)).toBe(true);

    // Vượt chỉ tiêu thì không âm.
    const du = audit(observation({ completedVideos: 6, targetVideos: 5 }), NOW);
    expect(du.missingVideos).toBe(0);
  });

  it("còn thiếu nhưng đang có job chạy thì không tạo thêm nhiệm vụ", () => {
    const report = audit(
      observation({
        completedVideos: 1,
        targetVideos: 4,
        jobs: [
          {
            jobId: "job-dang-chay",
            status: "RENDERING",
            hasLiveProcess: true,
            lastProgressAt: NOW - MINUTE,
            attempts: 1,
          },
        ],
      }),
      NOW,
    );
    expect(report.missingVideos).toBe(3);
    expect(report.progressingJobs.map((job) => job.jobId)).toEqual(["job-dang-chay"]);
    expect(report.findings).toEqual([]);
    expect(shouldWakeModel(report)).toBe(false);
  });

  it("heartbeat chết thì khởi động lại worker, bot rảnh thì không", () => {
    const report = audit(
      observation({
        bots: [
          {
            botId: "Huy",
            taskId: "task-1",
            lastHeartbeatAt: NOW - 20 * MINUTE,
            lastProgressAt: NOW - 20 * MINUTE,
          },
          {
            botId: "Duy",
            taskId: null,
            lastHeartbeatAt: NOW - 60 * MINUTE,
            lastProgressAt: NOW - 60 * MINUTE,
          },
        ],
      }),
      NOW,
    );
    const huy = report.workingBots.find((bot) => bot.botId === "Huy");
    const duy = report.workingBots.find((bot) => bot.botId === "Duy");
    expect(huy?.action).toBe("restart_worker");
    expect(huy?.reason).toBe("heartbeat_stale");
    expect(duy?.reason).toBe("idle");
    expect(duy?.action).toBe("none");
    // Chỉ bot chết mới vào danh sách đánh thức.
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.kind).toBe("bot");
  });

  it("rảnh hoàn toàn thì không đánh thức model", () => {
    const report = audit(
      observation({
        completedVideos: 3,
        targetVideos: 3,
        bots: [
          {
            botId: "Sỹ",
            taskId: null,
            lastHeartbeatAt: NOW - 90 * MINUTE,
            lastProgressAt: NOW - 90 * MINUTE,
          },
        ],
        jobs: [
          {
            jobId: "job-da-dang",
            status: "PUBLISHED",
            hasLiveProcess: false,
            lastProgressAt: NOW - 3 * 60 * MINUTE,
            attempts: 1,
          },
        ],
      }),
      NOW,
    );
    expect(report.findings).toEqual([]);
    expect(shouldWakeModel(report)).toBe(false);
    expect(report.nextCheckAt).toBe(NOW + WATCHDOG_CHECK_INTERVAL_MS);
  });

  it("nhận mốc thời gian dạng chuỗi ISO", () => {
    const report = audit(
      observation({
        jobs: [
          {
            jobId: "job-iso",
            status: "RENDERING",
            hasLiveProcess: true,
            lastProgressAt: "2026-12-01T12:00:00Z",
            attempts: 1,
          },
        ],
      }),
      "2026-12-01T13:00:00Z",
    );
    expect(report.stalledJobs[0]?.action).toBe("recover_from_checkpoint");
    expect(report.stalledJobs[0]?.stalledForMs).toBe(60 * MINUTE);
  });
});

describe("nextCheckAt", () => {
  it("luôn là 60 giây sau now", () => {
    expect(nextCheckAt(NOW)).toBe(NOW + 60_000);
    expect(nextCheckAt(new Date(NOW))).toBe(NOW + 60_000);
    expect(WATCHDOG_CHECK_INTERVAL_MS).toBe(60_000);
  });
});

describe("nhận diện trạng thái", () => {
  it("BLOCKED theo tiền tố, kể cả chữ thường", () => {
    expect(isBlockedJobStatus("BLOCKED_TIMEOUT")).toBe(true);
    expect(isBlockedJobStatus("blocked_asset")).toBe(true);
    expect(isBlockedJobStatus("RENDERING")).toBe(false);
  });

  it("trạng thái kết thúc không phụ thuộc hoa thường", () => {
    expect(isTerminalJobStatus("published")).toBe(true);
    expect(isTerminalJobStatus("PREVIEW_READY")).toBe(true);
    expect(isTerminalJobStatus("RENDERING")).toBe(false);
  });
});
