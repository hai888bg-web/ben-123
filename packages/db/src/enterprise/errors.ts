import { ClientError } from "@rakazo/core";

export type LicenseErrorCode =
  | "LICENSE_INVALID"
  | "LICENSE_EXPIRED"
  | "LICENSE_SUSPENDED"
  | "LICENSE_REVOKED";

export class LicenseInvalidError extends ClientError {
  constructor(
    code: LicenseErrorCode = "LICENSE_INVALID",
    message = "Your employee license is not valid.",
  ) {
    super("FORBIDDEN", message, code);
    this.name = "LicenseInvalidError";
  }
}

export class LicenseNotFoundError extends ClientError {
  constructor(message = "Employee license not found.") {
    super("NOT_FOUND", message, "LICENSE_NOT_FOUND");
    this.name = "LicenseNotFoundError";
  }
}

export class DepartmentNotFoundError extends ClientError {
  constructor(message = "Department not found.") {
    super("NOT_FOUND", message, "DEPARTMENT_NOT_FOUND");
    this.name = "DepartmentNotFoundError";
  }
}

export class DepartmentBotLimitError extends ClientError {
  constructor(maxBots: number) {
    super(
      "BAD_REQUEST",
      `Department bot grant limit reached (maxBots=${maxBots}).`,
      "DEPARTMENT_BOT_LIMIT_REACHED",
    );
    this.name = "DepartmentBotLimitError";
  }
}

export class DepartmentSpaceConflictError extends ClientError {
  constructor(message = "This Space is already linked to another department.") {
    super("CONFLICT", message, "DEPARTMENT_SPACE_CONFLICT");
    this.name = "DepartmentSpaceConflictError";
  }
}

export class ChannelNotFoundError extends ClientError {
  constructor(message = "Content channel not found.") {
    super("NOT_FOUND", message, "CHANNEL_NOT_FOUND");
    this.name = "ChannelNotFoundError";
  }
}

export class ChannelExternalIdConflictError extends ClientError {
  constructor(message = "A channel with this external platform ID already exists.") {
    super("CONFLICT", message, "CHANNEL_EXTERNAL_ID_CONFLICT");
    this.name = "ChannelExternalIdConflictError";
  }
}

export class SystemErrorLogNotFoundError extends ClientError {
  constructor(message = "System error log entry not found.") {
    super("NOT_FOUND", message, "ERROR_LOG_NOT_FOUND");
    this.name = "SystemErrorLogNotFoundError";
  }
}
