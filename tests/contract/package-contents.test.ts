import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

function npmInvocation(): { command: string; prefix: string[] } {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error("npm_execpath is required for package tests");
  return { command: process.execPath, prefix: [npmCli] };
}

describe("npm package contents", () => {
  it("ships runtime, config, docs, and skills without license enforcement modules", async () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const npm = npmInvocation();
    await execFileAsync(npm.command, [...npm.prefix, "run", "build"], {
      cwd: root,
      windowsHide: true,
    });
    const { stdout } = await execFileAsync(
      npm.command,
      [...npm.prefix, "pack", "--dry-run", "--json", "--ignore-scripts"],
      { cwd: root, windowsHide: true },
    );
    const files = (
      JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>
    )[0].files.map((entry) => entry.path);
    expect(files).toContain("dist/cli/index.js");
    expect(files).toContain("config/systems.example.yaml");
    expect(files).toContain("skills/sap-code-to-fs/SKILL.md");
    expect(
      files.filter((file) =>
        /activation|trial|machine-id|license-server/i.test(file),
      ),
    ).toEqual([]);
  }, 30_000);
});
