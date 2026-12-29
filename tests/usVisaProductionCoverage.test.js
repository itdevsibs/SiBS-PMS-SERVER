import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";

process.env.JWT_ADMIN_SECRET ||= "test-admin-secret";
process.env.JWT_SECRET ||= "test-employee-secret";

const [
  {
    buildProductionCoveragePayload,
    parseProductionCoverageRequest,
    PRODUCTION_COVERAGE_TYPES,
  },
  { createAuthMiddleware },
  { requireRole },
  { getUsVisaProductionCoverage },
  { default: usVisaImportsRouter },
] = await Promise.all([
  import("../src/repositories/usVisa/imports/usVisaProductionCoverageRepository.js"),
  import("../src/middleware/authMiddleware.js"),
  import("../src/middleware/roleMiddleware.js"),
  import("../src/controllers/usVisa/usVisaImportController.js"),
  import("../src/routes/usVisa/usVisaImports.js"),
]);

function createAdminToken(adminAccess) {
  return jwt.sign(
    {
      id: 1,
      username: "tester",
      role: adminAccess === 9 ? "wfm" : "agent",
      tokenType: "admin",
      adminAccess,
    },
    process.env.JWT_ADMIN_SECRET,
    { expiresIn: "5m" },
  );
}

test("parseProductionCoverageRequest validates dates, span, reportType aliases, and tool", () => {
  const parsed = parseProductionCoverageRequest({
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    reportType: "CHAT DETAILS,calls",
    tool: "HeroDash",
    account: "US VISA",
  });
  assert.equal(parsed.startDate, "2026-12-01");
  assert.equal(parsed.endDate, "2026-12-31");
  assert.deepEqual(parsed.reportTypeKeys, ["chats", "calls"]);
  assert.equal(parsed.tool, "HeroDash");

  assert.throws(
    () => parseProductionCoverageRequest({ startDate: "2026-12-31", endDate: "2026-12-01" }),
    /startDate must be on or before endDate/,
  );
  assert.throws(
    () => parseProductionCoverageRequest({ startDate: "2026-01-01", endDate: "2026-12-31" }),
    /Date range cannot exceed/,
  );
  assert.throws(
    () => parseProductionCoverageRequest({ startDate: "2026-12-01", endDate: "2026-12-05", reportType: "unknown_type" }),
    /Unknown reportType/,
  );
});

test("single-day file marks only its production date, not its upload date", () => {
  const callsOnly = PRODUCTION_COVERAGE_TYPES.filter((t) => t.key === "calls");
  const payload = buildProductionCoveragePayload({
    startDate: "2026-12-14",
    endDate: "2026-12-16",
    today: "2026-12-16",
    expectedReportTypes: callsOnly,
    coverageRows: [
      {
        reportType: "calls",
        productionDate: "2026-12-15",
        batchId: 201,
        batchCode: "USV-201",
        fileName: "Calls_20261215.xlsx",
        status: "COMPLETED",
        importedAt: "2026-12-16 09:30:00", // Uploaded on Dec 16, production data is Dec 15
        rowCount: 350,
      },
    ],
  });

  assert.equal(payload.days["2026-12-14"].status, "missing");
  assert.equal(payload.days["2026-12-15"].status, "complete");
  assert.equal(payload.days["2026-12-15"].coveredTypes[0].rowCount, 350);
  // Upload date (Dec 16) must NOT be marked covered
  assert.equal(payload.days["2026-12-16"].status, "missing");
  assert.equal(payload.days["2026-12-16"].coveredCount, 0);
});

test("multi-day workbook spanning Dec 1-5 with no rows on Dec 3 marks Dec 1, 2, 4, 5 covered and Dec 3 missing", () => {
  const callsOnly = PRODUCTION_COVERAGE_TYPES.filter((t) => t.key === "calls");
  const payload = buildProductionCoveragePayload({
    startDate: "2026-12-01",
    endDate: "2026-12-05",
    today: "2026-12-05",
    expectedReportTypes: callsOnly,
    coverageRows: [
      { reportType: "calls", productionDate: "2026-12-01", batchId: 301, fileName: "Calls_Dec1_5.xlsx", status: "COMPLETED", importedAt: "2026-12-06 08:00:00", rowCount: 120 },
      { reportType: "calls", productionDate: "2026-12-02", batchId: 301, fileName: "Calls_Dec1_5.xlsx", status: "COMPLETED", importedAt: "2026-12-06 08:00:00", rowCount: 110 },
      // Dec 3 intentionally has no rows
      { reportType: "calls", productionDate: "2026-12-04", batchId: 301, fileName: "Calls_Dec1_5.xlsx", status: "COMPLETED", importedAt: "2026-12-06 08:00:00", rowCount: 95 },
      { reportType: "calls", productionDate: "2026-12-05", batchId: 301, fileName: "Calls_Dec1_5.xlsx", status: "COMPLETED", importedAt: "2026-12-06 08:00:00", rowCount: 105 },
    ],
  });

  assert.equal(payload.days["2026-12-01"].status, "complete");
  assert.equal(payload.days["2026-12-02"].status, "complete");
  assert.equal(payload.days["2026-12-03"].status, "missing");
  assert.equal(payload.days["2026-12-04"].status, "complete");
  assert.equal(payload.days["2026-12-05"].status, "complete");
  assert.equal(payload.summary.completeDays, 4);
  assert.equal(payload.summary.missingDays, 1);
});

test("failed, deleted, or 0-valid-row batches do NOT mark a date as covered", () => {
  const chatsOnly = PRODUCTION_COVERAGE_TYPES.filter((t) => t.key === "chats");
  const payload = buildProductionCoveragePayload({
    startDate: "2026-12-10",
    endDate: "2026-12-12",
    today: "2026-12-12",
    expectedReportTypes: chatsOnly,
    coverageRows: [
      // 0-row batch entry must be ignored
      { reportType: "chats", productionDate: "2026-12-10", batchId: 401, fileName: "Chats_Zero.xlsx", status: "COMPLETED", rowCount: 0 },
      // Deleted batches have no surviving rows in canonical tables (omitted from coverageRows)
    ],
    failedBatches: [
      {
        reportType: "chats",
        batchId: 402,
        batchCode: "USV-402",
        fileName: "Chats_Failed_Dec11.xlsx",
        status: "FAILED",
        reportDateFrom: "2026-12-11",
        reportDateTo: "2026-12-11",
      },
    ],
  });

  assert.equal(payload.days["2026-12-10"].status, "missing");
  assert.equal(payload.days["2026-12-11"].status, "missing");
  assert.equal(payload.days["2026-12-11"].failedAttempts.length, 1);
  assert.equal(payload.days["2026-12-12"].status, "missing");
  assert.equal(payload.summary.completeDays, 0);
  assert.equal(payload.summary.missingDays, 3);
});

test("filtering by a single reportType (chats) accurately computes binary coverage and summary counts", () => {
  const parsed = parseProductionCoverageRequest({
    startDate: "2026-12-01",
    endDate: "2026-12-04",
    reportType: "chats",
  });
  assert.deepEqual(parsed.reportTypeKeys, ["chats"]);

  const payload = buildProductionCoveragePayload({
    startDate: parsed.startDate,
    endDate: parsed.endDate,
    today: "2026-12-04",
    expectedReportTypes: parsed.reportTypes,
    coverageRows: [
      { reportType: "chats", productionDate: "2026-12-01", batchId: 501, fileName: "Chats_1.xlsx", status: "COMPLETED", rowCount: 88 },
      { reportType: "chats", productionDate: "2026-12-03", batchId: 502, fileName: "Chats_3.xlsx", status: "COMPLETED", rowCount: 74 },
    ],
  });

  assert.equal(payload.summary.elapsedDays, 4);
  assert.equal(payload.summary.completeDays, 2);
  assert.equal(payload.summary.partialDays, 0);
  assert.equal(payload.summary.missingDays, 2);
  assert.deepEqual(payload.summary.missingCountByType, { chats: 2 });
  assert.equal(payload.days["2026-12-01"].status, "complete");
  assert.equal(payload.days["2026-12-02"].status, "missing");
  assert.equal(payload.days["2026-12-03"].status, "complete");
  assert.equal(payload.days["2026-12-04"].status, "missing");
});

test("future dates beyond today (Manila date) return future rather than missing", () => {
  const expected = PRODUCTION_COVERAGE_TYPES.filter((t) => ["calls", "chats"].includes(t.key));
  const payload = buildProductionCoveragePayload({
    startDate: "2026-12-27",
    endDate: "2026-12-31",
    today: "2026-12-28",
    expectedReportTypes: expected,
    coverageRows: [
      { reportType: "calls", productionDate: "2026-12-27", batchId: 601, fileName: "Calls_27.xlsx", status: "COMPLETED", rowCount: 50 },
    ],
  });

  assert.equal(payload.summary.elapsedDays, 2);
  assert.equal(payload.summary.partialDays, 1);
  assert.equal(payload.summary.missingDays, 1);
  assert.deepEqual(payload.summary.missingCountByType, { calls: 1, chats: 2 });
  assert.equal(payload.days["2026-12-27"].status, "partial");
  assert.equal(payload.days["2026-12-28"].status, "missing");
  assert.equal(payload.days["2026-12-29"].status, "future");
  assert.equal(payload.days["2026-12-30"].status, "future");
  assert.equal(payload.days["2026-12-31"].status, "future");
});

test("unauthorized roles/scopes cannot query GET /imports/production-coverage", async () => {
  // 1. Live router rejects unauthenticated requests with 401
  const liveApp = express();
  liveApp.use("/api/us-visa", usVisaImportsRouter);
  await request(liveApp)
    .get("/api/us-visa/imports/production-coverage?startDate=2026-12-01&endDate=2026-12-31")
    .expect(401);

  // 2. RBAC middleware (requireRole([9])) blocks non-WFM roles with 403 and allows WFM (9)
  const testAuth = createAuthMiddleware({
    revalidate: async (user) => ({ ...user, adminAccess: user.adminAccess, active: true }),
  });
  const rbacApp = express();
  rbacApp.get(
    "/api/us-visa/imports/production-coverage",
    testAuth,
    requireRole([9]),
    getUsVisaProductionCoverage,
  );

  for (const role of [1, 5, 8]) {
    await request(rbacApp)
      .get("/api/us-visa/imports/production-coverage?startDate=2026-12-01&endDate=2026-12-31")
      .set("Authorization", `Bearer ${createAdminToken(role)}`)
      .expect(403);
  }

  // Authorized WFM role (9) passes auth/RBAC and hits request validation (400 for missing endDate)
  const wfmRes = await request(rbacApp)
    .get("/api/us-visa/imports/production-coverage?startDate=2026-12-01")
    .set("Authorization", `Bearer ${createAdminToken(9)}`)
    .expect(400);
  assert.equal(wfmRes.body.success, false);
});
