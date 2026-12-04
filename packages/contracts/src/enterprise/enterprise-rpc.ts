import { oc } from "@orpc/contract";
import * as z from "zod";
import {
  AdminCreateEmployeeInputSchema,
  AdminDeleteEmployeeInputSchema,
  AdminDeleteEmployeeOutputSchema,
  AdminDeleteSkillInputSchema,
  AdminDeleteSkillOutputSchema,
  AdminDownloadSkillOutputSchema,
  AdminEmployeeItemSchema,
  AdminListEmployeesInputSchema,
  AdminListEmployeesOutputSchema,
  AdminListSkillsOutputSchema,
  AdminProvisionHtGroupInputSchema,
  AdminProvisionHtGroupOutputSchema,
  AdminSelectAdmissionSkillInputSchema,
  AdminSelectAdmissionSkillOutputSchema,
  AdminSkillFileItemSchema,
  AdminToggleLicenseInputSchema,
  AdminToggleLicenseOutputSchema,
  AdminUpdateEmployeeInputSchema,
  AdminUpdateEmployeeOutputSchema,
  AdminUploadSkillInputSchema,
  EmployeeLicenseMeOutputSchema,
  EmployeeRedactedBotSchema,
  EnterpriseLicenseDtoSchema,
  EnterpriseLicenseHeartbeatInputSchema,
  EnterpriseLicenseHeartbeatOutputSchema,
  EnterpriseListLicensesInputSchema,
  EnterpriseSetLicenseStatusInputSchema,
  EnterpriseUpsertLicenseInputSchema,
  PresenceHeartbeatInputSchema,
  PresenceHeartbeatOutputSchema,
} from "./enterprise.js";
import {
  AdminAssignChannelEmployeesInputSchema,
  AdminAssignDepartmentBotsInputSchema,
  AdminAssignDepartmentMemberInputSchema,
  AdminCreateChannelInputSchema,
  AdminCreateDepartmentInputSchema,
  AdminDeleteChannelInputSchema,
  AdminDeleteDepartmentInputSchema,
  AdminListChannelsInputSchema,
  AdminTelemetryEmployeeDetailInputSchema,
  AdminTelemetryEmployeeDetailOutputSchema,
  AdminTelemetryOverviewOutputSchema,
  AdminUpdateChannelInputSchema,
  AdminUpdateDepartmentInputSchema,
  ContentChannelDtoSchema,
  DepartmentDtoSchema,
  EmployeeAssignedChannelSchema,
  EmployeeSyncOfflineInputSchema,
  EmployeeSyncOfflineOutputSchema,
  EmployeeVideoCompleteInputSchema,
  EmployeeVideoStartInputSchema,
  EnterpriseAssignChannelEmployeeInputSchema,
  EnterpriseAssignChannelEmployeeOutputSchema,
  EnterpriseChannelDtoSchema,
  EnterpriseCreateChannelInputSchema,
  EnterpriseCreateDepartmentInputSchema,
  EnterpriseDepartmentBotGrantDtoSchema,
  EnterpriseDepartmentDtoSchema,
  EnterpriseGrantDepartmentBotInputSchema,
  EnterpriseListChannelsInputSchema,
  EnterpriseListDepartmentsInputSchema,
  EnterpriseListErrorsInputSchema,
  EnterpriseListVideosInputSchema,
  EnterpriseRemoveDepartmentInputSchema,
  EnterpriseRemoveDepartmentMemberInputSchema,
  EnterpriseRemoveDepartmentMemberOutputSchema,
  EnterpriseRemoveDepartmentOutputSchema,
  EnterpriseReportErrorInputSchema,
  EnterpriseReportVideoInputSchema,
  EnterpriseRevokeDepartmentBotInputSchema,
  EnterpriseRevokeDepartmentBotOutputSchema,
  EnterpriseSetDepartmentMemberInputSchema,
  EnterpriseSetDepartmentMemberOutputSchema,
  EnterpriseSyncOfflineBatchInputSchema,
  EnterpriseSyncOfflineBatchOutputSchema,
  EnterpriseTelemetrySummaryInputSchema,
  EnterpriseTelemetrySummaryOutputSchema,
  EnterpriseUnassignChannelEmployeeInputSchema,
  EnterpriseUnassignChannelEmployeeOutputSchema,
  EnterpriseUpdateChannelInputSchema,
  EnterpriseUpdateDepartmentInputSchema,
  EnterpriseUpdateVideoStatusInputSchema,
  EnterpriseVideoLogDtoSchema,
  SystemErrorLogDtoSchema,
  VideoProductionLogDtoSchema,
} from "./enterprise-ops.js";

/**
 * Hợp đồng oRPC cho hệ thống Enterprise Multi-tenant (Giai đoạn 2 + Giai đoạn 3):
 * - `enterprise`: Nhánh hợp đồng chuẩn hóa (`departments`, `licenses`, `channels`, `telemetry`).
 * - `presence`: Heartbeat theo dõi trạng thái Online/Offline.
 * - `employee`: Bot sạch (đã cắt bỏ Prompt/Skills), kênh được giao, báo cáo Video & Sync Offline.
 * - `admin`: Quản lý nhân sự, License, Phòng ban (3-4 bots/phòng), Kênh YouTube/FB & Telemetry.
 */
const htgJobInput = z.object({ jobId: z.string().regex(/^htg-[a-f0-9]{32}$/), expectedRevision: z.number().int().positive() });
const htgJobListOutput = z.object({
  available: z.boolean(), workerOnline: z.boolean(),
  jobs: z.array(z.object({ id: z.string(), state: z.string(), slot: z.string(), job_revision: z.number(), reason: z.string().nullable().optional(), updated: z.number(), cancel_allowed: z.boolean().optional(), cancel_blocker: z.string().nullable().optional() })),
  history: z.array(z.object({ job_id: z.string(), previous_state: z.string().nullable(), state: z.string(), reason: z.string().nullable(), recorded_at: z.number(), event_seq: z.number() })),
});
const htgJobControl = {
  list: oc.output(htgJobListOutput),
  cancel: oc.input(htgJobInput).output(z.object({ status: z.string(), requestId: z.string() })),
};

export const enterpriseRpc = {
  enterprise: {
    departments: {
      list: oc
        .input(EnterpriseListDepartmentsInputSchema)
        .output(z.array(EnterpriseDepartmentDtoSchema)),
      create: oc.input(EnterpriseCreateDepartmentInputSchema).output(EnterpriseDepartmentDtoSchema),
      update: oc.input(EnterpriseUpdateDepartmentInputSchema).output(EnterpriseDepartmentDtoSchema),
      remove: oc
        .input(EnterpriseRemoveDepartmentInputSchema)
        .output(EnterpriseRemoveDepartmentOutputSchema),
      setMember: oc
        .input(EnterpriseSetDepartmentMemberInputSchema)
        .output(EnterpriseSetDepartmentMemberOutputSchema),
      removeMember: oc
        .input(EnterpriseRemoveDepartmentMemberInputSchema)
        .output(EnterpriseRemoveDepartmentMemberOutputSchema),
      grantBot: oc
        .input(EnterpriseGrantDepartmentBotInputSchema)
        .output(EnterpriseDepartmentBotGrantDtoSchema),
      revokeBot: oc
        .input(EnterpriseRevokeDepartmentBotInputSchema)
        .output(EnterpriseRevokeDepartmentBotOutputSchema),
    },
    licenses: {
      list: oc.input(EnterpriseListLicensesInputSchema).output(z.array(EnterpriseLicenseDtoSchema)),
      upsert: oc.input(EnterpriseUpsertLicenseInputSchema).output(EnterpriseLicenseDtoSchema),
      setStatus: oc.input(EnterpriseSetLicenseStatusInputSchema).output(EnterpriseLicenseDtoSchema),
      heartbeat: oc
        .input(EnterpriseLicenseHeartbeatInputSchema)
        .output(EnterpriseLicenseHeartbeatOutputSchema),
    },
    channels: {
      list: oc.input(EnterpriseListChannelsInputSchema).output(z.array(EnterpriseChannelDtoSchema)),
      create: oc.input(EnterpriseCreateChannelInputSchema).output(EnterpriseChannelDtoSchema),
      update: oc.input(EnterpriseUpdateChannelInputSchema).output(EnterpriseChannelDtoSchema),
      assignEmployee: oc
        .input(EnterpriseAssignChannelEmployeeInputSchema)
        .output(EnterpriseAssignChannelEmployeeOutputSchema),
      unassignEmployee: oc
        .input(EnterpriseUnassignChannelEmployeeInputSchema)
        .output(EnterpriseUnassignChannelEmployeeOutputSchema),
    },
    telemetry: {
      reportVideo: oc.input(EnterpriseReportVideoInputSchema).output(EnterpriseVideoLogDtoSchema),
      updateVideoStatus: oc
        .input(EnterpriseUpdateVideoStatusInputSchema)
        .output(EnterpriseVideoLogDtoSchema),
      syncOfflineBatch: oc
        .input(EnterpriseSyncOfflineBatchInputSchema)
        .output(EnterpriseSyncOfflineBatchOutputSchema),
      summary: oc
        .input(EnterpriseTelemetrySummaryInputSchema)
        .output(EnterpriseTelemetrySummaryOutputSchema),
      listVideos: oc
        .input(EnterpriseListVideosInputSchema)
        .output(z.array(EnterpriseVideoLogDtoSchema)),
      listErrors: oc
        .input(EnterpriseListErrorsInputSchema)
        .output(z.array(SystemErrorLogDtoSchema)),
      reportError: oc.input(EnterpriseReportErrorInputSchema).output(SystemErrorLogDtoSchema),
    },
  },
  presence: {
    heartbeat: oc.input(PresenceHeartbeatInputSchema).output(PresenceHeartbeatOutputSchema),
  },
  employee: {
    htgJobs: htgJobControl,
    license: {
      me: oc.output(EmployeeLicenseMeOutputSchema),
    },
    bots: {
      list: oc.output(z.array(EmployeeRedactedBotSchema)),
    },
    channels: {
      list: oc.output(z.array(EmployeeAssignedChannelSchema)),
    },
    videos: {
      start: oc.input(EmployeeVideoStartInputSchema).output(VideoProductionLogDtoSchema),
      complete: oc.input(EmployeeVideoCompleteInputSchema).output(VideoProductionLogDtoSchema),
    },
    telemetry: {
      syncOffline: oc.input(EmployeeSyncOfflineInputSchema).output(EmployeeSyncOfflineOutputSchema),
    },
  },
  admin: {
    htgJobs: htgJobControl,
    employees: {
      create: oc.input(AdminCreateEmployeeInputSchema).output(AdminEmployeeItemSchema),
      update: oc.input(AdminUpdateEmployeeInputSchema).output(AdminUpdateEmployeeOutputSchema),
      delete: oc.input(AdminDeleteEmployeeInputSchema).output(AdminDeleteEmployeeOutputSchema),
      list: oc.input(AdminListEmployeesInputSchema).output(AdminListEmployeesOutputSchema),
    },
    licenses: {
      toggle: oc.input(AdminToggleLicenseInputSchema).output(AdminToggleLicenseOutputSchema),
    },
    workflows: {
      provisionHtGroup: oc
        .input(AdminProvisionHtGroupInputSchema)
        .output(AdminProvisionHtGroupOutputSchema),
    },
    departments: {
      list: oc.output(z.array(DepartmentDtoSchema)),
      create: oc.input(AdminCreateDepartmentInputSchema).output(DepartmentDtoSchema),
      update: oc.input(AdminUpdateDepartmentInputSchema).output(DepartmentDtoSchema),
      delete: oc
        .input(AdminDeleteDepartmentInputSchema)
        .output(z.object({ ok: z.literal(true), departmentId: z.string() })),
      assignBots: oc.input(AdminAssignDepartmentBotsInputSchema).output(DepartmentDtoSchema),
      assignMember: oc
        .input(AdminAssignDepartmentMemberInputSchema)
        .output(z.object({ ok: z.literal(true), departmentId: z.string(), userId: z.string() })),
    },
    channels: {
      list: oc.input(AdminListChannelsInputSchema).output(z.array(ContentChannelDtoSchema)),
      create: oc.input(AdminCreateChannelInputSchema).output(ContentChannelDtoSchema),
      update: oc.input(AdminUpdateChannelInputSchema).output(ContentChannelDtoSchema),
      delete: oc
        .input(AdminDeleteChannelInputSchema)
        .output(z.object({ ok: z.literal(true), channelId: z.string() })),
      assignEmployees: oc
        .input(AdminAssignChannelEmployeesInputSchema)
        .output(ContentChannelDtoSchema),
    },
    telemetry: {
      overview: oc.output(AdminTelemetryOverviewOutputSchema),
      employeeDetail: oc
        .input(AdminTelemetryEmployeeDetailInputSchema)
        .output(AdminTelemetryEmployeeDetailOutputSchema),
    },
    skills: {
      list: oc.output(AdminListSkillsOutputSchema),
      upload: oc.input(AdminUploadSkillInputSchema).output(AdminSkillFileItemSchema),
      delete: oc.input(AdminDeleteSkillInputSchema).output(AdminDeleteSkillOutputSchema),
      download: oc.input(AdminDeleteSkillInputSchema).output(AdminDownloadSkillOutputSchema),
      selectAdmission: oc
        .input(AdminSelectAdmissionSkillInputSchema)
        .output(AdminSelectAdmissionSkillOutputSchema),
    },
  },
};
