import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { optional } from "../../../computers/computer-provider-descriptor.js";

export const dockerComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: true,
    inPlaceUpdate: true,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    // API on another host must transfer workspaces through the normal portable-file contract.
    serverHomeMount: process.env.SANDBOX_DOCKER_REMOTE_HOME === "true" ? "never" : "always",
    serverOwnsStoredTeamHome: false,
    storedHomeIsBackup: true,
    offersHostComputer: true,
    homeDeletionLeavesNothing: true,
  },
  // Production without a supervisor token cannot run Docker computers; boot as none instead of exiting.
  unavailable: (source) =>
    source.NODE_ENV === "production" && !optional(source.SANDBOX_SUPERVISOR_TOKEN),
  async create(opts) {
    const { DockerSandboxProvider } = await import("./docker-sandbox.js");
    return new DockerSandboxProvider(
      opts.supervisorUrl ?? "http://127.0.0.1:7091",
      opts.supervisorToken,
    );
  },
};
