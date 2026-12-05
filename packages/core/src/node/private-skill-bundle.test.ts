import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectPrivateSkillZip, readPrivateBotSkillsForRun } from "./private-skill-bundle.js";

function makeZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.content, "utf8");
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = (crc ^ 0xffffffff) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, data);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, end]);
}

let tempDir: string | null = null;
afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("private-skill-bundle", () => {
  it("includes references/*.md and examples/*.json from skill ZIPs and loads multiple bot assignments", async () => {
    const zipA = makeZip([
      { name: "bodycam-htgroup/SKILL.md", content: "# Bodycam\nMain skill" },
      { name: "bodycam-htgroup/references/handoff.md", content: "# Handoff" },
      { name: "bodycam-htgroup/examples/sample_edit_plan.json", content: '{"ok":true}' },
      { name: "bodycam-htgroup/scripts/render.py", content: "print(1)" },
    ]);
    const parsed = inspectPrivateSkillZip(zipA);
    expect(parsed.references.map((r) => r.path)).toEqual([
      "bodycam-htgroup/examples/sample_edit_plan.json",
      "bodycam-htgroup/references/handoff.md",
    ]);

    const zipB = makeZip([{ name: "voice-htg/SKILL.md", content: "# Voice" }]);
    tempDir = await mkdtemp(path.join(os.tmpdir(), "private-skill-multi-"));
    await writeFile(path.join(tempDir, "bodycam-htgroup.zip"), zipA, { mode: 0o600 });
    await writeFile(path.join(tempDir, "voice-htg.zip"), zipB, { mode: 0o600 });
    await writeFile(
      path.join(tempDir, ".direct-bot-skills.json"),
      JSON.stringify({
        version: 1,
        assignments: [
          {
            userId: "u-1",
            spaceId: "s-1",
            botId: "b-huy",
            skillId: "bodycam-htgroup.zip",
            sha256: createHash("sha256").update(zipA).digest("hex"),
          },
          {
            userId: "u-1",
            spaceId: "s-1",
            botId: "b-huy",
            skillId: "voice-htg.zip",
            sha256: createHash("sha256").update(zipB).digest("hex"),
          },
        ],
      }),
      { mode: 0o600 },
    );

    const loaded = await readPrivateBotSkillsForRun(
      { userId: "u-1", spaceId: "s-1", botId: "b-huy" },
      tempDir,
    );
    expect(loaded.map((item) => item.name)).toEqual(["bodycam-htgroup", "voice-htg"]);
    expect(loaded[0]?.references.map((r) => r.path)).toContain(
      "bodycam-htgroup/examples/sample_edit_plan.json",
    );
  });
});
