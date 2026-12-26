import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { APPROVED_PATCH_RUNNER_REPO_ROOT, runApprovedPatch } from "./approvedPatchRunner.js";

const repoRoot = APPROVED_PATCH_RUNNER_REPO_ROOT;

function repoRelative(path) {
  return relative(repoRoot, path).replaceAll("\\", "/");
}

describe("approved patch runner physical path boundary", () => {
  it("rejects an approved path backed by a symlink or junction outside the repository", async () => {
    const insideRoot = mkdtempSync(join(repoRoot, ".tmp-approved-patch-security-"));
    const outsideRoot = mkdtempSync(join(tmpdir(), "approved-patch-outside-"));
    const outsideTarget = join(outsideRoot, "outside.txt");
    const linkedDirectory = join(insideRoot, "linked");
    writeFileSync(outsideTarget, "outside-original", "utf8");

    try {
      symlinkSync(outsideRoot, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
      const patchPath = repoRelative(join(linkedDirectory, "outside.txt"));
      expect(readFileSync(join(linkedDirectory, "outside.txt"), "utf8")).toBe("outside-original");
      const result = await runApprovedPatch({
        mode: "manual",
        dryRun: false,
        approvalRecord: { status: "approved", scope: "patch" },
        allowedFiles: [patchPath],
        patchOperations: [{ path: patchPath, nextContent: "must-not-escape" }],
      });

      expect(result.applied).toBe(false);
      expect(result.blockedFiles).toHaveLength(1);
      expect(result.blockedFiles[0]).toMatchObject({ path: patchPath });
      expect(["path-outside-repo", "symlink-or-junction-path"]).toContain(result.blockedFiles[0].reason);
      expect(readFileSync(outsideTarget, "utf8")).toBe("outside-original");
    } finally {
      rmSync(insideRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });
});
