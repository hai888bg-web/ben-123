import { describe, expect, it } from "vitest";
import { sentRunsOf } from "./work-session.js";

describe("đọc lượt chạy từ kết quả gửi", () => {
  it("giữ mục có id và taskId đúng kiểu, kèm botId khi có", () => {
    expect(
      sentRunsOf([
        { id: "run1", taskId: "task1", botId: "bot1" },
        { id: "run2", taskId: "task2" },
      ]),
    ).toEqual([
      { id: "run1", taskId: "task1", botId: "bot1" },
      { id: "run2", taskId: "task2" },
    ]);
  });

  it("bỏ mục thiếu id hoặc taskId thay vì đoán", () => {
    expect(sentRunsOf([{ id: "run1" }, { taskId: "task1" }, { id: "", taskId: "task1" }])).toEqual(
      [],
    );
    expect(sentRunsOf([{ id: "run1", taskId: null }])).toEqual([]);
  });

  it("kết quả không phải danh sách thì không có lượt chạy nào", () => {
    expect(sentRunsOf(undefined)).toEqual([]);
    expect(sentRunsOf(null)).toEqual([]);
    expect(sentRunsOf({ id: "run1", taskId: "task1" })).toEqual([]);
    expect(sentRunsOf([null, 3, "run"])).toEqual([]);
  });
});
