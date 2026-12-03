import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MAX_PRIVATE_ZIP_BYTES,
  privateSkillsRoot,
  readBoundedPrivateFile,
  readPrivateEditorAssignment,
  readPrivateSkillContent,
} from "@rakazo/core/node/private-skill-bundle";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { z } from "zod";
import { checkScope } from "./production-connection.js";

const inputSchema = z
  .object({
    requestId: z.string().uuid(),
    runId: z.string().min(1).max(256),
    userId: z.string().min(1).max(256),
    botId: z.string().min(1).max(256),
    spaceId: z.string().min(1).max(256),
    organizationId: z.string().min(1).max(256),
    mode: z.enum(["check", "synthetic_test", "submit"]),
  })
  .strict();
const runFile = promisify(execFile);
// Executes exclusively the hash-pinned, administrator-approved regression suite in a
// private temporary directory. No user media, runtime arguments, credentials, or skill output.
const runner = String.raw`
import pathlib, sys, zipfile, stat, unittest, importlib.util, json, contextlib, io, subprocess
root=pathlib.Path(sys.argv[1]).resolve()
with zipfile.ZipFile(root/"bundle.zip") as z:
    for i in z.infolist():
        p=pathlib.PurePosixPath(i.filename)
        if p.is_absolute() or ".." in p.parts or stat.S_ISLNK(i.external_attr >> 16): raise ValueError()
        if not i.is_dir():
            out=root.joinpath(*p.parts)
            out.parent.mkdir(parents=True,exist_ok=True)
            out.write_bytes(z.read(i))
entry=root/sys.argv[2]
spec=importlib.util.spec_from_file_location("private_suite",entry)
module=importlib.util.module_from_spec(spec)
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    spec.loader.exec_module(module)
    suite=unittest.defaultTestLoader.loadTestsFromModule(module)
    result=unittest.TextTestRunner(stream=io.StringIO()).run(suite)
if result.testsRun < 1 or not result.wasSuccessful() or result.skipped:
    raise SystemExit(1)
# Real local media smoke test, synthetic content only. Never accepts a user file.
clip=root/"smoke.mp4"
subprocess.run(["ffmpeg","-hide_banner","-loglevel","error","-y","-f","lavfi","-i","color=c=blue:s=160x90:r=10:d=1","-f","lavfi","-i","sine=frequency=400:duration=1","-c:v","libx264","-c:a","aac","-shortest",str(clip)],check=True,timeout=15,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
probe=json.loads(subprocess.check_output(["ffprobe","-v","error","-show_entries","format=duration:stream=codec_type","-of","json",str(clip)],timeout=10))
if not (0.9 <= float(probe["format"]["duration"]) <= 1.2 and {s["codec_type"] for s in probe["streams"]} == {"video","audio"}):
    raise SystemExit(1)
import hashlib
print(json.dumps({"tests":result.testsRun,"media":"PASS","artifactSha256":hashlib.sha256(clip.read_bytes()).hexdigest()}))
`;
function response(value: Record<string, unknown>, isError = false) {
  return {
    isError,
    structuredContent: value,
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}
export function registerEditorExecutionTool(
  server: McpServer,
  deps: { prisma?: PrismaClient; skillsDir?: string; now?: () => Date },
) {
  server.registerTool(
    "editor_execution",
    { description: "Internal editor execution gate.", inputSchema },
    async (input) => {
      const deny = () => response({ status: "DENIED" }, true);
      try {
        const root = deps.skillsDir || privateSkillsRoot();
        const config = await readPrivateEditorAssignment(root);
        if (
          !deps.prisma ||
          !config ||
          (["botId", "userId", "spaceId", "organizationId"] as const).some(
            (k) => config[k] !== input[k],
          )
        )
          return deny();
        const db = deps.prisma;
        const active = await runAsSystem("verify assigned editor run", () =>
          db.run.findFirst({
            where: {
              id: input.runId,
              userId: input.userId,
              botId: input.botId,
              spaceId: input.spaceId,
              status: "running",
            },
            select: { id: true },
          }),
        );
        if (!active) return deny();
        const device = await checkScope(db, input, deps.now?.() ?? new Date());
        if (!device) return deny();
        const receipt = { requestId: input.requestId, runId: input.runId, mode: input.mode };
        const bytes = await readBoundedPrivateFile(root, config.skillId, MAX_PRIVATE_ZIP_BYTES);
        if (
          createHash("sha256").update(bytes).digest("hex") !== config.sha256 ||
          !readPrivateSkillContent(config.skillId, bytes).entryPaths.includes(config.testEntry)
        ) {
          return response({ ...receipt, status: "BLOCKED_BUNDLE" });
        }
        if (input.mode !== "synthetic_test") {
          const status = device !== "CONNECTED" ? "BLOCKED_DEVICE" : "BLOCKED_RUNTIME";
          return response({
            ...receipt,
            status,
            bundle: "PASS",
            device,
            ready: false,
            executed: false,
          });
        }
        const work = await mkdtemp(path.join(tmpdir(), "private-editor-"));
        try {
          await writeFile(path.join(work, "bundle.zip"), bytes, { mode: 0o600 });
          const { stdout } = await runFile(
            "/usr/bin/python3",
            ["-I", "-c", runner, work, config.testEntry],
            {
              cwd: work,
              env: { PATH: "/usr/bin:/bin", HOME: work, LANG: "C.UTF-8" },
              timeout: 45_000,
              maxBuffer: 16_384,
            },
          );
          const proof = z
            .object({
              tests: z.number().int().positive(),
              media: z.literal("PASS"),
              artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .strict()
            .parse(JSON.parse(stdout));
          await runAsSystem("record editor synthetic receipt", () =>
            db.auditEvent.create({
              data: {
                organizationId: input.organizationId,
                spaceId: input.spaceId,
                actorType: "user",
                actorId: input.userId,
                action: "enterprise.editor.synthetic_test",
                outcome: "success",
                targetType: "bot",
                targetId: input.botId,
                runId: input.runId,
                metadata: { ...proof, requestId: input.requestId },
              },
            }),
          );
          return response({
            ...receipt,
            status: "SYNTHETIC_PASS",
            executed: true,
            bundle: "PASS",
            device,
            ready: false,
            ...proof,
          });
        } catch {
          return response({
            ...receipt,
            status: "BLOCKED_TEST",
            executed: false,
            device,
            ready: false,
          });
        } finally {
          await rm(work, { recursive: true, force: true });
        }
      } catch {
        return deny();
      }
    },
  );
}
