import { describe, expect, it } from "vitest";
import type { VideoCandidate } from "./production-quota.js";
import {
  counts,
  DEFAULT_PUBLISH_POLICY,
  evaluate,
  isQuotaMet,
  nextAction,
  replacementNeeds,
} from "./production-quota.js";

const rules = {
  target: 3,
  requiredQcChecks: ["visual", "audio", "rights"],
  minBytes: 1_000_000,
};

/** Video mẫu đạt mọi điều kiện; từng test chỉ đổi đúng trường cần kiểm. */
function video(overrides: Partial<VideoCandidate> = {}): VideoCandidate {
  return {
    id: "v1",
    hasRealMp4: true,
    mp4Bytes: 5_000_000,
    codec: "h264",
    durationSec: 300,
    qcPassed: true,
    qcChecks: { visual: true, audio: true, rights: true },
    contentHash: "hash-1",
    sourceRightsCleared: true,
    publishedId: null,
    ...overrides,
  };
}

describe("đếm chỉ tiêu sản xuất", () => {
  it("tính đúng 3 video đạt và không còn thiếu", () => {
    const evaluation = evaluate(
      [
        video({ id: "v1", contentHash: "hash-1" }),
        video({ id: "v2", contentHash: "hash-2" }),
        video({ id: "v3", contentHash: "hash-3" }),
      ],
      rules,
    );

    expect(evaluation.qualifiedCount).toBe(3);
    expect(evaluation.rejectedCount).toBe(0);
    expect(evaluation.missingCount).toBe(0);
    expect(evaluation.qualifiedIds).toEqual(["v1", "v2", "v3"]);
    expect(isQuotaMet(evaluation)).toBe(true);
  });

  it("không tính video thiếu MP4 thật", () => {
    const noMp4 = video({ id: "v1", hasRealMp4: false });
    const brokenCodec = video({ id: "v2", codec: "unknown" });
    const noBytes = video({ id: "v3", mp4Bytes: 0 });

    expect(counts(noMp4, rules)).toBe(false);
    expect(counts(brokenCodec, rules)).toBe(false);
    expect(counts(noBytes, rules)).toBe(false);

    const evaluation = evaluate([noMp4, brokenCodec, noBytes], rules);
    expect(evaluation.qualifiedCount).toBe(0);
    expect(evaluation.missingCount).toBe(3);
    expect(evaluation.rejections.map((item) => item.reasons)).toEqual([
      ["no_mp4"],
      ["no_mp4"],
      ["no_mp4"],
    ]);
  });

  it("không tính video trùng contentHash với video đã đếm", () => {
    const evaluation = evaluate(
      [
        video({ id: "v1", contentHash: "same-hash" }),
        video({ id: "v2", contentHash: "same-hash" }),
      ],
      { ...rules, target: 2 },
    );

    expect(evaluation.qualifiedIds).toEqual(["v1"]);
    expect(evaluation.rejections).toEqual([{ id: "v2", reasons: ["duplicate_content"] }]);
    expect(evaluation.missingCount).toBe(1);
  });

  it("không đếm lại hash đã có trong countedContentHashes", () => {
    const seen = new Set(["hash-1"]);
    const candidate = video();

    expect(counts(candidate, { ...rules, countedContentHashes: seen })).toBe(false);
    expect(
      evaluate([candidate], { ...rules, target: 1, countedContentHashes: seen }).rejections,
    ).toEqual([{ id: "v1", reasons: ["duplicate_content"] }]);
  });

  it("không tính video thiếu một mục QC bắt buộc dù qcPassed là true", () => {
    const candidate = video({
      qcPassed: true,
      qcChecks: { visual: true, audio: true, rights: false },
    });

    expect(counts(candidate, rules)).toBe(false);
    expect(evaluate([candidate], rules).rejections).toEqual([{ id: "v1", reasons: ["qc_failed"] }]);
  });

  it("không tính video thiếu quyền nguồn hoặc file quá nhỏ", () => {
    const noRights = video({ id: "v1", sourceRightsCleared: false });
    const tooSmall = video({ id: "v2", mp4Bytes: 1000 });

    expect(evaluate([noRights, tooSmall], rules).rejections).toEqual([
      { id: "v1", reasons: ["rights_missing"] },
      { id: "v2", reasons: ["too_small"] },
    ]);
  });

  it("sinh đúng số nhiệm vụ thay thế cho video bị loại", () => {
    // 1 video đạt, 2 video bị loại, mục tiêu 3: thiếu 2 nên cần 2 nhiệm vụ.
    const evaluation = evaluate(
      [
        video({ id: "v1", contentHash: "hash-1" }),
        video({ id: "v2", contentHash: "hash-2", qcPassed: false }),
        video({ id: "v3", contentHash: "hash-3", sourceRightsCleared: false }),
      ],
      rules,
    );

    expect(evaluation.qualifiedCount).toBe(1);
    expect(evaluation.missingCount).toBe(2);
    expect(replacementNeeds(evaluation)).toBe(2);
    expect(isQuotaMet(evaluation)).toBe(false);
  });

  it("không tính video kiểm thử hay video đã công khai theo chính sách mặc định", () => {
    const testVideo = video({ id: "v1", contentHash: "hash-1", testOnly: true });
    const published = video({
      id: "v2",
      contentHash: "hash-2",
      publishedId: "yt-abc",
    });

    const evaluation = evaluate([testVideo, published], rules);
    expect(evaluation.qualifiedCount).toBe(0);
    expect(evaluation.rejections.map((item) => item.reasons)).toEqual([
      ["test_video"],
      ["already_published"],
    ]);
    expect(DEFAULT_PUBLISH_POLICY).toEqual({
      autoPublish: false,
      visibility: "private",
      countPublished: false,
      countTestVideos: false,
    });
    expect(evaluation.publishPolicy.autoPublish).toBe(false);
    expect(evaluation.publishPolicy.visibility).toBe("private");
  });

  it("hạ mức công khai khi chính sách mâu thuẫn", () => {
    const evaluation = evaluate([video()], {
      ...rules,
      publishPolicy: {
        autoPublish: false,
        visibility: "public",
        countPublished: false,
        countTestVideos: false,
      },
    });

    expect(evaluation.publishPolicy.visibility).toBe("private");
  });
});

describe("bước kế tiếp", () => {
  const missing = evaluate([video()], rules); // 1/3, thiếu 2 video

  it("tiếp tục khi còn lượt thử", () => {
    expect(
      nextAction(missing, {
        maxAttemptsPerSlot: 3,
        attemptsBySlot: { slot1: 1, slot2: 2 },
      }),
    ).toBe("continue");
  });

  it("chuyển người vận hành khi một khe đã hết lượt", () => {
    expect(
      nextAction(missing, {
        maxAttemptsPerSlot: 3,
        attemptsBySlot: { slot1: 1, slot2: 3 },
      }),
    ).toBe("escalate_to_operator");
  });

  it("dừng khi chỉ tiêu đã đạt", () => {
    const met = evaluate(
      [
        video({ id: "v1", contentHash: "hash-1" }),
        video({ id: "v2", contentHash: "hash-2" }),
        video({ id: "v3", contentHash: "hash-3" }),
      ],
      rules,
    );

    expect(nextAction(met, { maxAttemptsPerSlot: 3, attemptsBySlot: { slot1: 3 } })).toBe("done");
  });
});
