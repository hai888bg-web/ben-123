import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { hasValidPrivateMcpBearerToken, requirePrivateMcpToken } from "./auth.js";
import { registerEditorExecutionTool } from "./editor-execution.js";
import { registerProductionConnectionTool } from "./production-connection.js";
import type { PrivateWorkflowAiRunner } from "./tools.js";
import { registerPrivateMcpTools } from "./tools.js";
import { registerWorkflowAdmissionTool } from "./workflow-admission.js";

export interface PrivateMcpAppOptions {
  token: string;
  prisma?: PrismaClient;
  skillsDir?: string;
  admissionSkillId?: string;
  /** Only used by legacy prototype regression tests. Never enabled by the production entrypoint. */
  registerLegacyVideoTool?: boolean;
  aiRunner?: PrivateWorkflowAiRunner;
  now?: () => Date;
}

export interface StartPrivateMcpServerOptions extends PrivateMcpAppOptions {
  host?: string;
  port?: number;
}

export interface RunningPrivateMcpServer {
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export function createPrivateMcpApp(options: PrivateMcpAppOptions): Hono {
  const app = new Hono();
  const expectedToken = options.token.trim();

  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "mcp-server",
      authConfigured: expectedToken.length > 0,
    }),
  );

  app.all("/mcp", async (c) => {
    if (!hasValidPrivateMcpBearerToken(c.req.header("authorization"), expectedToken)) {
      return c.json({ error: "Unauthorized" }, 401, {
        "www-authenticate": 'Bearer error="invalid_token"',
      });
    }
    if (c.req.method !== "POST") {
      return c.json({ error: "Method not allowed" }, 405, { allow: "POST" });
    }

    const server = new McpServer(
      { name: "rakazo-private-mcp", version: "0.2.0" },
      { capabilities: { tools: {} } },
    );
    if (options.registerLegacyVideoTool) {
      registerPrivateMcpTools(server, {
        prisma: options.prisma,
        skillsDir: options.skillsDir,
        aiRunner: options.aiRunner,
        now: options.now,
      });
    } else {
      registerWorkflowAdmissionTool(server, {
        prisma: options.prisma,
        skillsDir: options.skillsDir,
        admissionSkillId: options.admissionSkillId,
        now: options.now,
      });
      registerEditorExecutionTool(server, {
        prisma: options.prisma,
        skillsDir: options.skillsDir,
        now: options.now,
      });
      registerProductionConnectionTool(server, {
        prisma: options.prisma,
        skillsDir: options.skillsDir,
        now: options.now,
      });
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } catch (error) {
      getLogger().error("mcp_server.request_failed", { error });
      return c.json({ error: "Internal server error" }, 500);
    } finally {
      await bestEffort("close private mcp transport", transport.close());
      await bestEffort("close private mcp server", server.close());
    }
  });

  return app;
}

export async function startPrivateMcpServer(
  options: StartPrivateMcpServerOptions,
): Promise<RunningPrivateMcpServer> {
  const token = requirePrivateMcpToken(options.token);
  const host = options.host?.trim() || "127.0.0.1";
  const port = options.port ?? 3200;
  const app = createPrivateMcpApp({
    token,
    prisma: options.prisma,
    skillsDir: options.skillsDir,
    admissionSkillId: options.admissionSkillId,
    registerLegacyVideoTool: options.registerLegacyVideoTool,
    aiRunner: options.aiRunner,
    now: options.now,
  });

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const httpServer = serve(
      {
        fetch: app.fetch,
        hostname: host,
        port,
      },
      () => resolve(httpServer),
    );
    httpServer.once("error", reject);
  });

  const address = server.address() as AddressInfo | null;
  const boundPort = address?.port ?? port;
  const urlHost = host === "0.0.0.0" ? "127.0.0.1" : host;

  return {
    host,
    port: boundPort,
    url: `http://${urlHost}:${boundPort}/mcp`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}
