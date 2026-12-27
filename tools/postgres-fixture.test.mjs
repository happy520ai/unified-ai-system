import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";

import {
  assertSafeOptions,
  collectIntegrationSuites,
  parseArgs,
} from "../.pm/t320-postgres-fixture.mjs";

test("F-079 discovers every PostgreSQL integration suite", () => {
  const suites = collectIntegrationSuites();
  assert.equal(suites.length, 13);
  assert.equal(new Set(suites).size, suites.length);
  assert.ok(suites.every((suite) => suite.endsWith(".postgres.integration.test.ts")));
});

test("F-079 rejects unsafe runner options", () => {
  const inheritedUrl = process.env.AI_GATEWAY_TEST_POSTGRES_URL;
  delete process.env.AI_GATEWAY_TEST_POSTGRES_URL;
  try {
    assert.throws(() => assertSafeOptions({
      repo: process.cwd(),
      port: 5432,
      dataDir: null,
      wslDistro: "",
    }), /5432/);
    assert.throws(() => assertSafeOptions({
      repo: process.cwd(),
      port: 55443,
      dataDir: join(process.cwd(), ".pm", "fixture-data"),
      wslDistro: "",
    }), /outside the repository/);
    assert.throws(() => assertSafeOptions({
      repo: process.cwd(),
      port: 55443,
      dataDir: "/etc/postgresql",
      wslDistro: "Ubuntu-Rattle",
    }), /unique.*path/);
  } finally {
    if (inheritedUrl === undefined) delete process.env.AI_GATEWAY_TEST_POSTGRES_URL;
    else process.env.AI_GATEWAY_TEST_POSTGRES_URL = inheritedUrl;
  }
});

test("F-079 bounds and validates command-line options", () => {
  assert.throws(() => parseArgs(["--runs", "11"]), /runs/);
  assert.throws(() => parseArgs(["--port", "5432x"]), /port/);
  const options = parseArgs(["--runs", "2", "--max-workers", "1"]);
  assert.equal(options.runs, 2);
  assert.equal(options.maxWorkers, "1");
});
