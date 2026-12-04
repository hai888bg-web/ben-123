import { listHtgJobs, cancelHtgJob } from "@rakazo/adapters";
import {
  assignChannelEmployees,
  createChannel,
  deleteChannel,
  listAssignedChannelsForEmployee,
  listChannels,
  updateChannel,
} from "../enterprise/admin-channels.js";
import {
  assignDepartmentBots,
  assignDepartmentMember,
  createDepartment,
  deleteDepartment,
  listDepartments,
  updateDepartment,
} from "../enterprise/admin-departments.js";
import {
  createEnterpriseEmployee,
  deleteEnterpriseEmployee,
  listEnterpriseEmployees,
  listRedactedBotsForEmployee,
  readMyEmployeeLicense,
  resolveAdminOrganizationId,
  toggleEmployeeLicense,
  updateEnterpriseEmployee,
} from "../enterprise/admin-employees.js";
import {
  deleteAdminSkill,
  downloadAdminSkill,
  listAdminSkills,
  selectAdminAdmissionSkill,
  uploadAdminSkill,
} from "../enterprise/admin-skills.js";
import {
  assignEnterpriseChannelEmployee,
  createEnterpriseChannel,
  listEnterpriseChannels,
  unassignEnterpriseChannelEmployee,
  updateEnterpriseChannel,
} from "../enterprise/enterprise-channels.js";
import { resolveEnterpriseActorScope } from "../enterprise/enterprise-context.js";
import {
  createEnterpriseDepartment,
  grantEnterpriseDepartmentBot,
  listEnterpriseDepartments,
  removeEnterpriseDepartment,
  removeEnterpriseDepartmentMember,
  revokeEnterpriseDepartmentBot,
  setEnterpriseDepartmentMember,
  updateEnterpriseDepartment,
} from "../enterprise/enterprise-departments.js";
import {
  listEnterpriseLicenses,
  recordEnterpriseHeartbeat,
  setEnterpriseLicenseStatus,
  upsertEnterpriseLicense,
} from "../enterprise/enterprise-licenses.js";
import {
  getEnterpriseTelemetrySummary,
  listEnterpriseErrors,
  listEnterpriseVideos,
  reportEnterpriseError,
  reportEnterpriseVideo,
  syncEnterpriseOfflineBatch,
  updateEnterpriseVideoStatus,
} from "../enterprise/enterprise-telemetry.js";
import { requireEnterpriseAdmin } from "../enterprise/license-gate.js";
import { syncOfflineTelemetry } from "../enterprise/offline-sync.js";
import { recordEmployeeHeartbeat } from "../enterprise/presence.js";
import { provisionHtGroup, validateHtGroupCatalog } from "../enterprise/provision-htgroup.js";
import {
  completeEmployeeVideo,
  getAdminEmployeeTelemetryDetail,
  getAdminTelemetryOverview,
  startEmployeeVideo,
} from "../enterprise/telemetry.js";
import type { RouterContext } from "./context.js";

/**
 * Tuyến API Enterprise Multi-tenant (oRPC):
 * - `enterprise`: Nhánh hợp đồng chuẩn hóa (`departments`, `licenses`, `channels`, `telemetry`).
 * - `presence`: Heartbeat theo dõi trạng thái Online/Offline.
 * - `employee`: Bot sạch (đã cắt bỏ Prompt/Skills), kênh được giao, báo cáo Video & Sync Offline.
 * - `admin`: Quản lý nhân sự, License, Phòng ban, Kênh YouTube/FB & Telemetry.
 */
export function enterpriseRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;

  /** Guard nghiêm ngặt: chỉ cho phép SUPER_ADMIN của chính Organization đang mở (hoặc deployment admin đã xác thực) gọi `admin.*`. */
  const assertSuperAdmin = async (context: {
    actor: { userId: string; spaceId: string; email?: string | null };
    enterprise: { organizationId: string | null };
  }) => {
    const organizationId =
      context.enterprise.organizationId ??
      (await resolveAdminOrganizationId(deps.prisma, context.actor));
    return requireEnterpriseAdmin(deps.prisma, {
      userId: context.actor.userId,
      email: context.actor.email,
      adminEmails: deps.env.adminEmails,
      organizationId,
    });
  };

  return {
    enterprise: {
      departments: {
        list: authed.enterprise.departments.list.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return listEnterpriseDepartments(deps.prisma, scope, input);
        }),
        create: authed.enterprise.departments.create.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return createEnterpriseDepartment(deps, scope, input);
        }),
        update: authed.enterprise.departments.update.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return updateEnterpriseDepartment(deps, scope, input);
        }),
        remove: authed.enterprise.departments.remove.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return removeEnterpriseDepartment(deps, scope, input);
        }),
        setMember: authed.enterprise.departments.setMember.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return setEnterpriseDepartmentMember(deps, scope, input);
        }),
        removeMember: authed.enterprise.departments.removeMember.handler(
          async ({ context, input }) => {
            const scope = await resolveEnterpriseActorScope(
              deps.prisma,
              context.actor,
              context.enterprise,
            );
            return removeEnterpriseDepartmentMember(deps, scope, input);
          },
        ),
        grantBot: authed.enterprise.departments.grantBot.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return grantEnterpriseDepartmentBot(deps, scope, input);
        }),
        revokeBot: authed.enterprise.departments.revokeBot.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return revokeEnterpriseDepartmentBot(deps, scope, input);
        }),
      },
      licenses: {
        list: authed.enterprise.licenses.list.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return listEnterpriseLicenses(deps, scope, input);
        }),
        upsert: authed.enterprise.licenses.upsert.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return upsertEnterpriseLicense(deps, scope, input);
        }),
        setStatus: authed.enterprise.licenses.setStatus.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return setEnterpriseLicenseStatus(deps, scope, input);
        }),
        heartbeat: authed.enterprise.licenses.heartbeat.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return recordEnterpriseHeartbeat(deps, scope, input, context.clientIp);
        }),
      },
      channels: {
        list: authed.enterprise.channels.list.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return listEnterpriseChannels(deps, scope, input);
        }),
        create: authed.enterprise.channels.create.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return createEnterpriseChannel(deps, scope, input);
        }),
        update: authed.enterprise.channels.update.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return updateEnterpriseChannel(deps, scope, input);
        }),
        assignEmployee: authed.enterprise.channels.assignEmployee.handler(
          async ({ context, input }) => {
            const scope = await resolveEnterpriseActorScope(
              deps.prisma,
              context.actor,
              context.enterprise,
            );
            return assignEnterpriseChannelEmployee(deps, scope, input);
          },
        ),
        unassignEmployee: authed.enterprise.channels.unassignEmployee.handler(
          async ({ context, input }) => {
            const scope = await resolveEnterpriseActorScope(
              deps.prisma,
              context.actor,
              context.enterprise,
            );
            return unassignEnterpriseChannelEmployee(deps, scope, input);
          },
        ),
      },
      telemetry: {
        reportVideo: authed.enterprise.telemetry.reportVideo.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return reportEnterpriseVideo(deps, scope, input);
        }),
        updateVideoStatus: authed.enterprise.telemetry.updateVideoStatus.handler(
          async ({ context, input }) => {
            const scope = await resolveEnterpriseActorScope(
              deps.prisma,
              context.actor,
              context.enterprise,
            );
            return updateEnterpriseVideoStatus(deps, scope, input);
          },
        ),
        syncOfflineBatch: authed.enterprise.telemetry.syncOfflineBatch.handler(
          async ({ context, input }) => {
            const scope = await resolveEnterpriseActorScope(
              deps.prisma,
              context.actor,
              context.enterprise,
            );
            return syncEnterpriseOfflineBatch(deps, scope, input);
          },
        ),
        summary: authed.enterprise.telemetry.summary.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return getEnterpriseTelemetrySummary(deps, scope, input);
        }),
        listVideos: authed.enterprise.telemetry.listVideos.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return listEnterpriseVideos(deps, scope, input);
        }),
        listErrors: authed.enterprise.telemetry.listErrors.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return listEnterpriseErrors(deps, scope, input);
        }),
        reportError: authed.enterprise.telemetry.reportError.handler(async ({ context, input }) => {
          const scope = await resolveEnterpriseActorScope(
            deps.prisma,
            context.actor,
            context.enterprise,
          );
          return reportEnterpriseError(deps, scope, input);
        }),
      },
    },
    presence: {
      /** Cập nhật `employee_licenses.lastHeartbeatAt` & trả trạng thái Online + hạn mức Token ngày. */
      heartbeat: authed.presence.heartbeat.handler(async ({ context, input }) => {
        const result = await recordEmployeeHeartbeat(deps.prisma, {
          userId: context.actor.userId,
          organizationId: context.enterprise.organizationId ?? undefined,
          deviceId: input.deviceId,
          appVersion: input.appVersion,
          ipAddress: context.clientIp,
        });
        if (context.enterprise.organizationId) {
          void deps.events?.publishOrganizationChange?.(context.enterprise.organizationId);
        }
        return result;
      }),
    },
    employee: {
      htgJobs: {
        list: authed.employee.htgJobs.list.handler(({ context }) => listHtgJobs(context.actor)),
        cancel: authed.employee.htgJobs.cancel.handler(({ context, input }) => cancelHtgJob(context.actor, input)),
      },
      license: {
        /** Trả thông tin giấy phép sử dụng và hạn mức Token còn lại của nhân viên hiện tại. */
        me: authed.employee.license.me.handler(({ context }) =>
          readMyEmployeeLicense(
            deps.prisma,
            context.actor.userId,
            undefined,
            context.enterprise.organizationId ?? undefined,
          ),
        ),
      },
      bots: {
        /** Trả danh sách Bot đã lọc sạch tuyệt đối (chỉ id, name, avatar, topicLabel, description). */
        list: authed.employee.bots.list.handler(({ context }) =>
          listRedactedBotsForEmployee(deps.prisma, context.actor.userId),
        ),
      },
      channels: {
        /** Trả danh sách kênh YouTube/Facebook đã được phân công cho nhân viên (không lộ credentials). */
        list: authed.employee.channels.list.handler(({ context }) =>
          listAssignedChannelsForEmployee(deps.prisma, context.actor.userId),
        ),
      },
      videos: {
        /** Ghi nhận nhân viên bắt đầu làm 1 video mới vào bảng `video_production_logs`. */
        start: authed.employee.videos.start.handler(({ context, input }) =>
          startEmployeeVideo(deps.prisma, context.actor, input),
        ),
        /** Hoàn thành video: tự tính thời gian làm việc & cộng dồn chi phí Token từ `usage_records`. */
        complete: authed.employee.videos.complete.handler(({ context, input }) =>
          completeEmployeeVideo(deps.prisma, context.actor, input),
        ),
      },
      telemetry: {
        /** Đồng bộ mảng log lưu tạm trong LocalStorage khi máy chủ Local bật lại (chống trùng bằng `clientEventId`). */
        syncOffline: authed.employee.telemetry.syncOffline.handler(({ context, input }) =>
          syncOfflineTelemetry(deps.prisma, context.actor, input),
        ),
      },
    },
    admin: {
      htgJobs: {
        list: authed.admin.htgJobs.list.handler(async ({ context }) => { await assertSuperAdmin(context); return listHtgJobs(context.actor); }),
        cancel: authed.admin.htgJobs.cancel.handler(async ({ context, input }) => { await assertSuperAdmin(context); return cancelHtgJob(context.actor, input); }),
      },
      employees: {
        /** Tạo tài khoản nhân viên mới + gán phòng ban + tạo EmployeeLicense (+N ngày hết hạn). */
        create: authed.admin.employees.create.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          if (input.role === "super_admin")
            return createEnterpriseEmployee(deps, context.actor, input);
          await validateHtGroupCatalog();
          return createEnterpriseEmployee(
            deps,
            context.actor,
            input,
            new Date(),
            async (target) => {
              await provisionHtGroup(deps, context.actor, target);
            },
          );
        }),
        /** Sửa thông tin nhân viên (tên, hạn mức, thời hạn) và gia hạn License không cần tạo lại. */
        update: authed.admin.employees.update.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return updateEnterpriseEmployee(deps, context.actor, input);
        }),
        delete: authed.admin.employees.delete.handler(async ({ context, input }) => {
          const organizationId = await resolveAdminOrganizationId(deps.prisma, context.actor);
          await requireEnterpriseAdmin(deps.prisma, {
            userId: context.actor.userId,
            email: context.actor.email,
            adminEmails: deps.env.adminEmails,
            organizationId,
          });
          return deleteEnterpriseEmployee(deps, context.actor, organizationId, input);
        }),
        /** Lấy danh sách nhân viên kèm trạng thái Online/Offline (<60s), token ngày & số video hôm nay. */
        list: authed.admin.employees.list.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return listEnterpriseEmployees(deps.prisma, context.actor, input);
        }),
      },
      licenses: {
        /** Bật/Tắt License nhân viên; tự động xóa sạch Session hiện tại khi chuyển sang `suspended`/`revoked`. */
        toggle: authed.admin.licenses.toggle.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return toggleEmployeeLicense(deps, context.actor, input);
        }),
      },
      workflows: {
        /** Cấp đủ quy trình HT-GROUP (4 bot, 20 skill, 2 routine, bộ nhớ, scope) cho một nhân viên. */
        provisionHtGroup: authed.admin.workflows.provisionHtGroup.handler(
          async ({ context, input }) => {
            await assertSuperAdmin(context);
            return provisionHtGroup(deps, context.actor, input);
          },
        ),
      },
      departments: {
        /** Danh sách phòng ban kèm số nhân sự, số kênh và các bot đã cấp phát. */
        list: authed.admin.departments.list.handler(async ({ context }) => {
          await assertSuperAdmin(context);
          return listDepartments(deps.prisma, context.actor);
        }),
        /** Tạo phòng ban mới kèm 1 Space cách ly RLS (mặc định tối đa 4 bots). */
        create: authed.admin.departments.create.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return createDepartment(deps.prisma, context.actor, input);
        }),
        /** Cập nhật thông tin phòng ban (tên, loại nền tảng, maxBots, ngân sách tháng, trạng thái). */
        update: authed.admin.departments.update.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return updateDepartment(deps.prisma, context.actor, input);
        }),
        /** Xóa phòng ban (chặn nếu đã có lịch sử video để bảo vệ dữ liệu Telemetry). */
        delete: authed.admin.departments.delete.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return deleteDepartment(deps.prisma, context.actor, input.departmentId);
        }),
        /** Cấp phát 3-4 bots chuyên đề vào phòng ban (`department_bot_grants`). */
        assignBots: authed.admin.departments.assignBots.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return assignDepartmentBots(deps.prisma, context.actor, input);
        }),
        /** Gán nhân viên vào phòng ban (đồng bộ `department_members` + `space_members`). */
        assignMember: authed.admin.departments.assignMember.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return assignDepartmentMember(deps.prisma, context.actor, input);
        }),
      },
      channels: {
        /** Danh sách kênh YouTube/Facebook kèm danh sách nhân viên phụ trách. */
        list: authed.admin.channels.list.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return listChannels(deps.prisma, context.actor, input);
        }),
        /** Thêm kênh YouTube/Facebook mới vào phòng ban (`content_channels`). */
        create: authed.admin.channels.create.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return createChannel(deps.prisma, context.actor, input);
        }),
        /** Cập nhật thông tin kênh hoặc trạng thái hoạt động. */
        update: authed.admin.channels.update.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return updateChannel(deps.prisma, context.actor, input);
        }),
        /** Xóa kênh (giữ nguyên lịch sử `video_production_logs` đã thống kê). */
        delete: authed.admin.channels.delete.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return deleteChannel(deps.prisma, context.actor, input.channelId);
        }),
        /** Phân công danh sách nhân viên phụ trách kênh (`channel_assignments`). */
        assignEmployees: authed.admin.channels.assignEmployees.handler(
          async ({ context, input }) => {
            await assertSuperAdmin(context);
            return assignChannelEmployees(deps.prisma, context.actor, input);
          },
        ),
      },
      telemetry: {
        /** Tổng quan hôm nay: tổng video, số nhân viên online/offline, tổng chi phí AI & lỗi chưa xử lý. */
        overview: authed.admin.telemetry.overview.handler(async ({ context }) => {
          await assertSuperAdmin(context);
          return getAdminTelemetryOverview(deps.prisma, context.actor);
        }),
        /** Chi tiết hiệu suất của 1 nhân viên: video hôm nay, phân bổ thể loại/kênh, token & chi phí USD. */
        employeeDetail: authed.admin.telemetry.employeeDetail.handler(
          async ({ context, input }) => {
            await assertSuperAdmin(context);
            return getAdminEmployeeTelemetryDetail(deps.prisma, context.actor, input);
          },
        ),
      },
      skills: {
        list: authed.admin.skills.list.handler(async ({ context }) => {
          await assertSuperAdmin(context);
          return listAdminSkills();
        }),
        upload: authed.admin.skills.upload.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return uploadAdminSkill(input);
        }),
        download: authed.admin.skills.download.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return downloadAdminSkill(input.name);
        }),
        selectAdmission: authed.admin.skills.selectAdmission.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return selectAdminAdmissionSkill(input.name);
        }),
        delete: authed.admin.skills.delete.handler(async ({ context, input }) => {
          await assertSuperAdmin(context);
          return deleteAdminSkill(input.name);
        }),
      },
    },
  };
}
