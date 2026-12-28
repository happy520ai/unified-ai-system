import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyBranches, positiveInteger, renderMarkdown } from "./branch-health-report.mjs";

const NOW = new Date("2026-12-19T00:00:00.000Z");
const oldCommit = "2026-10-01T00:00:00.000Z";
const recentCommit = "2026-12-18T00:00:00.000Z";

function branch(name, lastCommitAt, protectedBranch = false) {
  return { name, protected: protectedBranch, lastCommitAt };
}

function pull(number, head, mergedAt = null, repository = "happy520ai/unified-ai-system") {
  return {
    number,
    title: `PR ${number}`,
    head: { ref: head, repo: { full_name: repository } },
    merged_at: mergedAt,
  };
}

test("invalid stale-day input falls back to the safe default", () => {
  assert.equal(positiveInteger("0"), 30);
  assert.equal(positiveInteger("not-a-number"), 30);
  assert.equal(positiveInteger("45"), 45);
});

test("classification excludes the default branch and protects active or protected branches", () => {
  const result = classifyBranches({
    repository: "happy520ai/unified-ai-system",
    defaultBranch: "master",
    now: NOW,
    branches: [
      branch("master", oldCommit),
      branch("active", oldCommit),
      branch("protected", oldCommit, true),
      branch("recent", recentCommit),
      branch("old", oldCommit),
    ],
    openPullRequests: [pull(1, "active")],
    mergedPullRequests: [],
  });

  assert.deepEqual(result.all.map(({ name }) => name), ["active", "protected", "recent", "old"]);
  assert.deepEqual(result.active.map(({ name }) => name), ["active"]);
  assert.deepEqual(result.protectedBranches.map(({ name }) => name), ["protected"]);
  assert.deepEqual(result.stale.map(({ name }) => name), ["old"]);
});

test("merged PR remnants are reported separately and ignore foreign or unknown source repositories", () => {
  const result = classifyBranches({
    repository: "happy520ai/unified-ai-system",
    defaultBranch: "master",
    now: NOW,
    branches: [
      branch("merged", oldCommit),
      branch("merged-open", oldCommit),
      branch("foreign", oldCommit),
      branch("unknown", oldCommit),
    ],
    openPullRequests: [pull(15, "merged-open")],
    mergedPullRequests: [
      pull(12, "merged", "2026-12-10T00:00:00.000Z"),
      pull(15, "merged-open", "2026-12-10T00:00:00.000Z"),
      pull(13, "foreign", "2026-12-10T00:00:00.000Z", "someone-else/project"),
      { number: 14, title: "PR 14", merged_at: "2026-12-10T00:00:00.000Z", head: { ref: "unknown", repo: null } },
    ],
  });

  assert.deepEqual(result.mergedRemnants.map(({ name }) => name), ["merged"]);
  assert.deepEqual(result.active.map(({ name }) => name), ["merged-open"]);
  assert.deepEqual(result.stale.map(({ name }) => name), ["foreign", "unknown"]);
  assert.equal(result.mergedRemnants[0].mergedPr.number, 12);
});

test("rendered report is advisory and contains the review order", () => {
  const result = classifyBranches({
    repository: "happy520ai/unified-ai-system",
    defaultBranch: "master",
    now: NOW,
    branches: [branch("old", oldCommit)],
    openPullRequests: [],
    mergedPullRequests: [],
  });
  const report = renderMarkdown({
    repository: "happy520ai/unified-ai-system",
    generatedAt: NOW.toISOString(),
    result,
  });

  assert.match(report, /> Advisory only: this report never deletes branches\./);
  assert.match(report, /`old`/);
  assert.match(report, /Delete merged PR branches/);
});

test("markdown table cells escape link syntax in pull request titles", () => {
  const result = classifyBranches({
    repository: "happy520ai/unified-ai-system",
    defaultBranch: "master",
    now: NOW,
    branches: [branch("merged", oldCommit)],
    openPullRequests: [],
    mergedPullRequests: [
      {
        number: 42,
        title: "[click](https://example.test)",
        merged_at: "2026-12-10T00:00:00.000Z",
        head: { ref: "merged", repo: { full_name: "happy520ai/unified-ai-system" } },
      },
    ],
  });
  const report = renderMarkdown({
    repository: "happy520ai/unified-ai-system",
    generatedAt: NOW.toISOString(),
    result,
  });

  assert.ok(report.includes("\\[click\\]\\(https://example.test\\)"));
  assert.doesNotMatch(report, /\[click\]\(https:\/\/example\.test\)/);
});

test("markdown table cells cannot escape their branch field", () => {
  const result = classifyBranches({
    repository: "happy520ai/unified-ai-system",
    defaultBranch: "master",
    now: NOW,
    branches: [branch("odd|`branch`", oldCommit)],
    openPullRequests: [],
    mergedPullRequests: [],
  });
  const report = renderMarkdown({
    repository: "happy520ai/unified-ai-system",
    generatedAt: NOW.toISOString(),
    result,
  });

  assert.match(report, /odd\\\|\\`branch\\`/);
  assert.doesNotMatch(report, /\| `odd\|`branch`/);
});
