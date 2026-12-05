/** Matches the canonical HT-Group daily production routine names across Admin and Employee spaces. */
export function isHtgDailyRoutineName(name: string): boolean {
  return (
    name === "HT-GROUP — QUY TRÌNH HẰNG NGÀY" ||
    name.startsWith("HT-GROUP — QUÉT YOUTUBE ") ||
    name.startsWith("HT-GROUP — Điều phối sản xuất hằng ngày")
  );
}
