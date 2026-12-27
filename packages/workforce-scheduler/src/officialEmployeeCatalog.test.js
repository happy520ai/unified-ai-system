import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ONET_31_0_SOURCE,
  officialOnetPositionId,
  sourceBackedExpandedSeed,
} from "../../position-library/src/index.js";
import { buildEmployeeCatalog, buildOfficialEmployeeCatalog } from "./employee/employeeCatalogBuilder.js";
import { canScheduleEmployee } from "./loadPolicy.js";

test("official employees remain inactive candidates and preserve all source provenance", () => {
  const oldSeed = JSON.stringify(sourceBackedExpandedSeed);
  const defaultCatalog = buildEmployeeCatalog();
  const catalog = buildOfficialEmployeeCatalog();
  assert.equal(catalog.length, 1016);
  for (const employee of catalog) {
    assert.equal(employee.status, "occupation_candidate");
    assert.deepEqual(employee.capabilities, []);
    assert.deepEqual(employee.allowedTaskTypes, []);
    assert.equal(employee.requiresApproval, true);
    assert.equal(employee.pyramidLevel, null);
    assert.equal(employee.seniority, null);
    assert.equal(employee.brainBinding.mode, "dry_run");
    assert.equal(employee.brainBinding.maxRequestsPerTask, 0);
    assert.equal(employee.brainBinding.maxEstimatedCostUsd, 0);
    assert.equal(employee.maxConcurrency, 0);
    assert.equal(canScheduleEmployee(employee), false);
    assert.deepEqual(employee.sourceMetadata, ONET_31_0_SOURCE);
    assert.equal(employee.sourcePositionId, officialOnetPositionId(employee.sourceCode));
    assert.ok(employee.sourceDescription.length > 0);
  }
  assert.equal(sourceBackedExpandedSeed.length, 60);
  assert.equal(defaultCatalog.length, 69);
  assert.equal(JSON.stringify(sourceBackedExpandedSeed), oldSeed);
  assert.deepEqual(buildEmployeeCatalog(), defaultCatalog);
});
