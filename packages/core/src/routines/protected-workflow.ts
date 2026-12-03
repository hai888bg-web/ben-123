const HEADER =
  "Bước 1: Tiếp nhận và chuẩn bị đầu vào.\nBước 2: MCP nội bộ bắt buộc (máy chủ thực thi Skill do Admin chỉ định).\nBước 3: Chỉ thực hiện công việc sau khi máy chủ cho phép.\n\n";
export function protectedRoutinePrompt(prompt: string) {
  return prompt.startsWith(HEADER) ? prompt : HEADER + prompt;
}

export function hasProtectedRoutineStep(prompt: string) {
  return prompt.startsWith(HEADER);
}

export function stripProtectedRoutineStep(prompt: string) {
  return hasProtectedRoutineStep(prompt) ? prompt.slice(HEADER.length) : prompt;
}

export function workflowDigestMaterial(routineId: string, updatedAt: Date, taskPrompt: string) {
  return JSON.stringify([routineId, updatedAt, taskPrompt]);
}
