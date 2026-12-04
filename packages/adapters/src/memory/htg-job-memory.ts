import { getHtgNativeScope, htgScopeKey } from "../routines/htg-native-scope.js";

export async function isHtgWorkflowBot(run: { userId: string; spaceId: string; botId: string }) {
  try {
    const scope = await getHtgNativeScope(htgScopeKey(run.userId, run.spaceId));
    return scope.userId === run.userId && scope.spaceId === run.spaceId && Boolean(scope.bots[run.botId]);
  } catch {
    return false;
  }
}

/** Job-specific records belong in job_history, not the durable preference store. */
export function isHtgJobHistoryText(text: string): boolean {
  return /\bhtg-[a-f0-9]{6,32}\b|\b(?:BLOCKED_[A-Z_]+|CANCELLED|ARCHIVED|MISSED|FAILED|JOB_REJECTED|STALE_JOB_REVISION)\b|\b(?:job|nhiệm vụ|công việc)\b.{0,90}(?:lỗi|treo|hủy|huỷ|thất bại|hết hạn|timeout|mismatch|revision)/iu.test(text);
}
export function filterHtgJobMemory(text: string): string {
  return text.split("\n").filter(line => !isHtgJobHistoryText(line)).join("\n");
}
