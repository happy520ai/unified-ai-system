import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API_ROOT = "https://api.github.com";
const DEFAULT_STALE_DAYS = 30;
const REQUEST_CONCURRENCY = 8;

function positiveInteger(value, fallback = DEFAULT_STALE_DAYS) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function markdownCell(value) {
  return String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)")
    .replaceAll("\n", " ");
}

function formatDate(value) {
  if (!value) return "unknown";
  return new Date(value).toISOString().slice(0, 10);
}

function sameRepository(pr, repository) {
  return pr?.head?.repo?.full_name === repository;
}

/** Pure classification so the report policy can be tested without GitHub access. */
export function classifyBranches({
  repository,
  defaultBranch,
  branches,
  openPullRequests,
  mergedPullRequests,
  now = new Date(),
  staleDays = DEFAULT_STALE_DAYS,
}) {
  const staleCutoff = now.getTime() - positiveInteger(staleDays) * 24 * 60 * 60 * 1000;
  const openRefs = new Set(
    openPullRequests
      .filter((pr) => sameRepository(pr, repository))
      .map((pr) => pr.head?.ref)
      .filter(Boolean),
  );
  const mergedByRef = new Map();
  for (const pr of mergedPullRequests) {
    if (!sameRepository(pr, repository) || !pr.merged_at || !pr.head?.ref) continue;
    if (!mergedByRef.has(pr.head.ref)) {
      mergedByRef.set(pr.head.ref, {
        number: pr.number,
        title: pr.title,
        mergedAt: pr.merged_at,
      });
    }
  }

  const all = branches
    .filter((branch) => branch.name !== defaultBranch)
    .map((branch) => {
      const lastCommitAt = branch.lastCommitAt || null;
      const mergedPr = mergedByRef.get(branch.name) || null;
      const hasOpenPullRequest = openRefs.has(branch.name);
      return {
        name: branch.name,
        protected: Boolean(branch.protected),
        lastCommitAt,
        mergedPr,
        hasOpenPullRequest,
        stale: Boolean(lastCommitAt && new Date(lastCommitAt).getTime() < staleCutoff),
      };
    });

  const mergedRemnants = all.filter((branch) => branch.mergedPr && !branch.protected && !branch.hasOpenPullRequest);
  const stale = all.filter(
    (branch) => branch.stale && !branch.protected && !branch.hasOpenPullRequest && !branch.mergedPr,
  );
  const active = all.filter((branch) => branch.hasOpenPullRequest);
  const protectedBranches = all.filter((branch) => branch.protected);
  return {
    all,
    mergedRemnants,
    stale,
    active,
    protectedBranches,
    cutoff: new Date(staleCutoff).toISOString(),
    defaultBranch,
    staleDays: positiveInteger(staleDays),
  };
}

export function renderMarkdown({ repository, generatedAt, result }) {
  const rows = [
    ["Remote branches (excluding default)", result.all.length],
    ["Branches with an open PR", result.active.length],
    ["Protected branches", result.protectedBranches.length],
    ["Merged PR branches still present", result.mergedRemnants.length],
    [`Inactive branches older than ${result.staleDays} days`, result.stale.length],
  ];
  const lines = [
    "# Branch health report",
    "",
    `Repository: \`${markdownCell(repository)}\`  `,
    `Generated: ${generatedAt}  `,
    `Default branch: \`${markdownCell(result.defaultBranch)}\`  `,
    "",
    "> Advisory only: this report never deletes branches. Review the candidates before removing them.",
    "",
    "## Summary",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    ...rows.map(([label, count]) => `| ${label} | ${count} |`),
    "",
    "## Merged PR branches still present",
    "",
  ];
  if (result.mergedRemnants.length === 0) {
    lines.push("None found.");
  } else {
    lines.push("| Branch | Last commit | Merged PR | Merged at |", "| --- | --- | ---: | --- |\n");
    for (const branch of result.mergedRemnants) {
      lines.push(
        `| \`${markdownCell(branch.name)}\` | ${formatDate(branch.lastCommitAt)} | #${branch.mergedPr.number} ${markdownCell(branch.mergedPr.title)} | ${formatDate(branch.mergedPr.mergedAt)} |`,
      );
    }
  }
  lines.push("", `## Inactive branches older than ${result.staleDays} days`, "");
  if (result.stale.length === 0) {
    lines.push("None found.");
  } else {
    lines.push("| Branch | Last commit |", "| --- | --- |\n");
    for (const branch of result.stale) {
      lines.push(`| \`${markdownCell(branch.name)}\` | ${formatDate(branch.lastCommitAt)} |`);
    }
  }
  lines.push("", "## Review order", "", "1. Close or merge abandoned PRs.", "2. Delete merged PR branches after confirming no external automation uses them.", "3. Delete inactive branches only after confirming ownership and release/worktree dependencies.", "");
  return `${lines.join("\n")}\n`;
}

function nextPage(linkHeader) {
  const match = String(linkHeader || "").match(/<([^>]+)>;\s*rel="next"/);
  return match?.[1] || null;
}

async function requestJson(url, token, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "unified-ai-system-branch-health",
    },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = typeof body?.message === "string" ? `: ${body.message}` : "";
    throw new Error(`GitHub API ${response.status} for ${url}${detail}`);
  }
  return { body, next: nextPage(response.headers.get("link")) };
}

async function requestAll(path, token, fetchImpl) {
  const values = [];
  let url = `${API_ROOT}${path}`;
  while (url) {
    const page = await requestJson(url, token, fetchImpl);
    if (!Array.isArray(page.body)) throw new Error(`Expected an array from ${url}`);
    values.push(...page.body);
    url = page.next;
  }
  return values;
}

async function mapWithConcurrency(values, worker, concurrency = REQUEST_CONCURRENCY) {
  const result = new Array(values.length);
  let cursor = 0;
  async function consume() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= values.length) return;
      result[index] = await worker(values[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, consume));
  return result;
}

async function collectReport({ repository, token, staleDays, fetchImpl = globalThis.fetch }) {
  const [branches, openPullRequests, closedPullRequests] = await Promise.all([
    requestAll(`/repos/${repository}/branches?per_page=100`, token, fetchImpl),
    requestAll(`/repos/${repository}/pulls?state=open&per_page=100`, token, fetchImpl),
    requestAll(`/repos/${repository}/pulls?state=closed&per_page=100`, token, fetchImpl),
  ]);
  const branchesWithDates = await mapWithConcurrency(branches, async (branch) => {
    const commit = await requestJson(
      `${API_ROOT}/repos/${repository}/commits/${encodeURIComponent(branch.commit.sha)}`,
      token,
      fetchImpl,
    );
    return {
      ...branch,
      lastCommitAt: commit.body?.commit?.committer?.date || commit.body?.commit?.author?.date || null,
    };
  });
  return classifyBranches({
    repository,
    defaultBranch: branches.find((branch) => branch.name === process.env.DEFAULT_BRANCH)?.name || process.env.DEFAULT_BRANCH || "master",
    branches: branchesWithDates,
    openPullRequests,
    mergedPullRequests: closedPullRequests,
    staleDays,
  });
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repository || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  const staleDays = positiveInteger(process.env.BRANCH_HEALTH_STALE_DAYS);
  const result = await collectReport({ repository, token, staleDays });
  const generatedAt = new Date().toISOString();
  const markdown = renderMarkdown({ repository, generatedAt, result });
  const outputDirectory = resolve(process.env.BRANCH_HEALTH_OUTPUT_DIR || ".tmp");
  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(resolve(outputDirectory, "branch-health.md"), markdown);
  writeFileSync(resolve(outputDirectory, "branch-health.json"), `${JSON.stringify({ repository, generatedAt, ...result }, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  process.stdout.write(markdown);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`branch-health-report: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}

export { positiveInteger };
