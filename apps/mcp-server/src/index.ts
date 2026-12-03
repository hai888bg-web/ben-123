import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { stopOnShutdownSignals } from "@rakazo/core/node/shutdown-signals";
import { createDb } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { createRootLogger } from "@rakazo/logging/axiom";
import { requirePrivateMcpToken, resolvePrivateMcpConfig } from "./auth.js";
import { startPrivateMcpServer } from "./server.js";

loadRootEnv();

const config = resolvePrivateMcpConfig(process.env);
const token = requirePrivateMcpToken(config.token);
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required to start @rakazo/mcp-server.");
}

const log = await createRootLogger("mcp-server");
const { prisma, pool } = createDb(databaseUrl, {
  applicationName: "rakazo-mcp-server",
});

const running = await startPrivateMcpServer({
  host: config.host,
  port: config.port,
  token,
  prisma,
});

log.info("mcp_server.started", {
  host: running.host,
  port: running.port,
  url: running.url,
});

stopOnShutdownSignals(async () => {
  await bestEffort("close private mcp server", running.close());
  await bestEffort("close private mcp database pool", pool.end());
});
