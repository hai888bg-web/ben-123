import type {
  Actor,
  EmployeeSyncOfflineInput,
  EmployeeSyncOfflineOutput,
  ErrorSeverity,
  OfflineErrorLogEvent,
  OfflineVideoLogEvent,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { resolveAdminOrganizationId } from "./admin-employees.js";
import { scrubErrorContext } from "./enterprise-context.js";
import { aggregateUsageForVideoWork, toDbVideoStatus } from "./telemetry.js";

/**
 * OFFLINE TELEMETRY SYNC SERVICE (`employee.telemetry.syncOffline`).
 *
 * Bối cảnh Local-First (Server chạy trên máy cá nhân Admin):
 * - Khi Admin tắt máy, Employee Client phát hiện `GET /health` không phản hồi -> hiển thị
 *   "Server Offline / Đang bảo trì", khóa gọi AI, nhưng vẫn cho phép nhân viên hoàn tất ghi nhận
 *   video đã dựng hoặc ghi log lỗi mạng vào bộ nhớ đệm cục bộ (`LocalStorage`).
 * - Mỗi bản ghi trong `LocalStorage` được Client gắn 1 mã duy nhất `clientEventId` (UUID v4).
 * - Khi Admin bật máy lên, Client tự động gửi mảng tối đa 200 bản ghi về API `syncOffline`.
 *
 * CƠ CHẾ CHỐNG TRÙNG LẶP DỮ LIỆU (IDEMPOTENCY):
 * - Migration `20270106000000_enterprise_youtube_workspace` đã tạo khóa duy nhất:
 *   1. `UNIQUE ("userId", "clientEventId")` trên bảng `video_production_logs`
 *   2. `UNIQUE ("userId", "clientEventId")` trên bảng `system_error_logs`
 * - Backend lọc trùng trong chính mảng đầu vào (theo `clientEventId`), sau đó ghi hàng loạt bằng
 *   `prisma.*.createMany({ data, skipDuplicates: true })`.
 * - Prisma biên dịch lệnh này thành SQL PostgreSQL chuẩn: `INSERT INTO ... ON CONFLICT DO NOTHING`.
 * - Nhờ đó, dù mạng chập chờn khiến Client gửi lặp lại cùng một lô 3-5 lần, Database tuyệt đối
 *   không bao giờ sinh bản ghi trùng và cũng không ném lỗi làm hỏng cả lô đồng bộ.
 */

function toDbErrorSeverity(severity: ErrorSeverity): "WARN" | "ERROR" | "CRITICAL" {
  switch (severity) {
    case "warn":
      return "WARN";
    case "critical":
      return "CRITICAL";
    default:
      return "ERROR";
  }
}

function parseIsoOrFallback(raw: string | null | undefined, fallback: Date): Date {
  if (!raw) return fallback;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

/**
 * Đồng bộ hàng loạt log Video và log Lỗi từ LocalStorage của Employee Client lên PostgreSQL.
 *
 * Liên kết Database:
 * - Đọc `employee_licenses`, `department_members`, `departments`, `content_channels` để xác thực
 *   tham chiếu hợp lệ (tránh 1 kênh đã bị Admin xóa lúc offline làm gãy cả lô sync).
 * - Đọc `usage_records` để tự đối soát chi phí token cho các video log có `runId`.
 * - Ghi chống trùng bằng `ON CONFLICT DO NOTHING` (`skipDuplicates: true`) vào:
 *   - `video_production_logs` (gắn cờ `syncedFromOffline: true`)
 *   - `system_error_logs` (gắn cờ `syncedFromOffline: true`, `source: "employee_client"`)
 */
export async function syncOfflineTelemetry(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: EmployeeSyncOfflineInput,
  now = new Date(),
): Promise<EmployeeSyncOfflineOutput> {
  // 1. Tách riêng 2 loại sự kiện & khử trùng ngay trong cùng 1 batch theo `clientEventId`.
  const videoByEventId = new Map<string, OfflineVideoLogEvent>();
  const errorByEventId = new Map<string, OfflineErrorLogEvent>();

  for (const event of input.events) {
    if (event.kind === "video_log") {
      if (!videoByEventId.has(event.clientEventId)) {
        videoByEventId.set(event.clientEventId, event);
      }
    } else if (!errorByEventId.has(event.clientEventId)) {
      errorByEventId.set(event.clientEventId, event);
    }
  }

  const uniqueVideoEvents = [...videoByEventId.values()];
  const uniqueErrorEvents = [...errorByEventId.values()];

  const batchDuplicatesVideo =
    input.events.filter((e) => e.kind === "video_log").length - uniqueVideoEvents.length;
  const batchDuplicatesError =
    input.events.filter((e) => e.kind === "error_log").length - uniqueErrorEvents.length;

  // 2. Nạp ngữ cảnh Tổ chức, Phòng ban và Kênh hợp lệ của nhân viên (1 lượt truy vấn duy nhất).
  const context = await runAsSystem(
    "load employee context for offline telemetry sync",
    async () => {
      const license = await prisma.employeeLicense.findFirst({
        where: { userId: actor.userId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { organizationId: true },
      });
      const organizationId =
        license?.organizationId ?? (await resolveAdminOrganizationId(prisma, actor));

      const [memberships, orgDepartments, assignedChannels] = await Promise.all([
        prisma.departmentMember.findMany({
          where: { userId: actor.userId, department: { organizationId } },
          orderBy: { createdAt: "asc" },
          select: { departmentId: true },
        }),
        prisma.department.findMany({
          where: { organizationId },
          orderBy: { createdAt: "asc" },
          select: { id: true },
        }),
        prisma.channelAssignment.findMany({
          where: { userId: actor.userId, channel: { organizationId } },
          select: { channelId: true, channel: { select: { departmentId: true } } },
        }),
      ]);

      const validDepartmentIds = new Set(orgDepartments.map((d) => d.id));
      const defaultDepartmentId = memberships[0]?.departmentId ?? orgDepartments[0]?.id ?? null;
      const channelToDept = new Map(
        assignedChannels.map((entry) => [entry.channelId, entry.channel.departmentId]),
      );

      return { organizationId, validDepartmentIds, defaultDepartmentId, channelToDept };
    },
  );

  if (uniqueVideoEvents.length > 0 && !context.defaultDepartmentId) {
    throw new ClientError(
      "BAD_REQUEST",
      "Chưa có phòng ban nào trong tổ chức để lưu nhật ký video đồng bộ offline.",
    );
  }

  // 3. Chuẩn bị dữ liệu cho `video_production_logs` (tự đối soát token nếu có `runId`).
  const videoRows: Prisma.VideoProductionLogCreateManyInput[] = [];
  for (const event of uniqueVideoEvents) {
    const startedAt = parseIsoOrFallback(event.startedAt, now);
    const completedAt = event.completedAt ? parseIsoOrFallback(event.completedAt, now) : null;
    const computedWorkSeconds =
      event.workDurationSeconds ??
      (completedAt
        ? Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
        : null);

    // Nếu kênh đã bị xóa hoặc thu hồi lúc máy chủ tắt, đặt `channelId = null` nhưng vẫn giữ mã cũ trong metadata
    // để không làm lỗi Foreign Key của toàn bộ lô sync.
    const validChannelId =
      event.channelId && context.channelToDept.has(event.channelId) ? event.channelId : null;
    const resolvedDepartmentId =
      (event.departmentId && context.validDepartmentIds.has(event.departmentId)
        ? event.departmentId
        : null) ??
      (validChannelId ? context.channelToDept.get(validChannelId) : null) ??
      context.defaultDepartmentId!;

    // Nếu bản ghi offline gắn `runId` (đã chạy AI trước khi server tắt), đối soát token từ `usage_records`.
    const usage = event.runId
      ? await aggregateUsageForVideoWork(prisma, {
          userId: actor.userId,
          runId: event.runId,
          startedAt,
          completedAt: completedAt ?? now,
        })
      : { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };

    const metadata: Record<string, unknown> = {
      ...(event.metadata ?? {}),
      ...(event.channelId && !validChannelId ? { unmappedOfflineChannelId: event.channelId } : {}),
      ...(computedWorkSeconds !== null ? { workDurationSeconds: computedWorkSeconds } : {}),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(event.externalVideoUrl ? { externalVideoUrl: event.externalVideoUrl } : {}),
      syncedFromOffline: true,
    };

    videoRows.push({
      organizationId: context.organizationId,
      departmentId: resolvedDepartmentId,
      userId: actor.userId,
      channelId: validChannelId,
      botId: event.botId ?? null,
      runId: event.runId ?? null,
      clientEventId: event.clientEventId,
      title: event.title.trim(),
      genre: event.category.trim(),
      durationSeconds: event.videoDurationSeconds ?? 0,
      status: toDbVideoStatus(event.status),
      startedAt,
      completedAt: completedAt ?? now,
      tokensUsed: usage.totalTokens,
      estimatedCostUsd: usage.costUsd,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }

  // 4. Chuẩn bị dữ liệu cho `system_error_logs` (lỗi rớt mạng / server offline / client crash).
  const errorRows: Prisma.SystemErrorLogCreateManyInput[] = uniqueErrorEvents.map((event) => {
    const validDepartmentId =
      event.departmentId && context.validDepartmentIds.has(event.departmentId)
        ? event.departmentId
        : context.defaultDepartmentId;
    return {
      organizationId: context.organizationId,
      userId: actor.userId,
      clientEventId: event.clientEventId,
      source: "EMPLOYEE_CLIENT",
      severity: toDbErrorSeverity(event.severity),
      code: event.errorCode.trim(),
      message: event.message.trim(),
      occurredAt: event.occurredAt ? parseIsoOrFallback(event.occurredAt, now) : now,
      contextJson: {
        ...scrubErrorContext(event.details),
        ...(validDepartmentId ? { departmentId: validDepartmentId } : {}),
        ...(event.botId ? { botId: event.botId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        syncedFromOffline: true,
      } as Prisma.InputJsonValue,
    };
  });

  // 5. Thực thi `INSERT ... ON CONFLICT DO NOTHING` (`skipDuplicates: true`) trong 1 transaction.
  // Cặp khóa UNIQUE("userId", "clientEventId") đảm bảo mỗi sự kiện offline chỉ được ghi DUY NHẤT 1 lần.
  const { insertedVideoLogs, insertedErrorLogs } = await runAsSystem(
    "insert offline telemetry batch with ON CONFLICT DO NOTHING",
    () =>
      prisma.$transaction(async (tx) => {
        const videoResult =
          videoRows.length > 0
            ? await tx.videoProductionLog.createMany({
                data: videoRows,
                skipDuplicates: true,
              })
            : { count: 0 };

        const errorResult =
          errorRows.length > 0
            ? await tx.systemErrorLog.createMany({
                data: errorRows,
                skipDuplicates: true,
              })
            : { count: 0 };

        return {
          insertedVideoLogs: videoResult.count,
          insertedErrorLogs: errorResult.count,
        };
      }),
  );

  return {
    ok: true,
    received: input.events.length,
    insertedVideoLogs,
    skippedDuplicateVideoLogs:
      batchDuplicatesVideo + Math.max(0, videoRows.length - insertedVideoLogs),
    insertedErrorLogs,
    skippedDuplicateErrorLogs:
      batchDuplicatesError + Math.max(0, errorRows.length - insertedErrorLogs),
    serverTime: now.toISOString(),
  };
}
