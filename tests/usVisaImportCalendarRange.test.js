import assert from "node:assert/strict";
import test, { after } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";

process.env.JWT_ADMIN_SECRET ||= "test-admin-secret";
process.env.JWT_SECRET ||= "test-employee-secret";

const [
  {
    calendarWhere,
    getCalendarDay,
    getCalendarRange,
    parseCalendarRangeRequest,
    parseCalendarRequest,
  },
  { mapBatchRow },
  { createAuthMiddleware },
  { requireRole },
  { getUsVisaImportCalendarDay, getUsVisaImportCalendarRange },
  { pmsDb, kronosDb, hrisDb },
] = await Promise.all([
  import("../src/repositories/usVisa/imports/usVisaImportCalendarRepository.js"),
  import("../src/repositories/usVisa/imports/usVisaImportBatchRepository.js"),
  import("../src/middleware/authMiddleware.js"),
  import("../src/middleware/roleMiddleware.js"),
  import("../src/controllers/usVisa/usVisaImportController.js"),
  import("../src/config/db.js"),
]);

after(async () => {
  await Promise.allSettled([pmsDb.end(), kronosDb.end(), hrisDb.end()]);
});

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

test("parseCalendarRangeRequest validates cross-month ranges and enforces max 31-day span", () => {
  const crossMonth = parseCalendarRangeRequest({
    startDate: "2026-11-29",
    endDate: "2026-12-05",
    level: "ALL",
  });
  assert.equal(crossMonth.startDate, "2026-11-29");
  assert.equal(crossMonth.endDate, "2026-12-05");

  assert.throws(
    () => parseCalendarRangeRequest({ startDate: "2026-12-10", endDate: "2026-12-05" }),
    /startDate must be on or before endDate/,
  );
  assert.throws(
    () => parseCalendarRangeRequest({ startDate: "2026-11-01", endDate: "2026-12-15" }),
    /Date range cannot exceed 31 days/,
  );
});

test("calendarWhere strictly filters by b.created_at (never report_date/updated_at) and builds sargable hour bounds", () => {
  const rangeFilters = parseCalendarRangeRequest({
    startDate: "2026-11-29",
    endDate: "2026-12-05",
  });
  const rangeClause = calendarWhere(rangeFilters, { range: true });
  assert.match(rangeClause.sql, /b\.created_at >= \? AND b\.created_at < DATE_ADD\(\?, INTERVAL 1 DAY\)/);
  assert.doesNotMatch(rangeClause.sql, /report_date|updated_at|completed_at/);
  assert.deepEqual(rangeClause.params.slice(0, 2), ["2026-11-29", "2026-12-05"]);

  const hourFilters = parseCalendarRequest(
    { month: "2026-12", date: "2026-12-22", hour: "15" },
    { requireDay: true },
  );
  assert.equal(hourFilters.hour, 15);
  const hourClause = calendarWhere(hourFilters, { daily: true });
  assert.match(
    hourClause.sql,
    /b\.created_at >= DATE_ADD\(\?, INTERVAL \? HOUR\) AND b\.created_at < DATE_ADD\(\?, INTERVAL \? HOUR\)/,
  );
  assert.deepEqual(hourClause.params.slice(0, 4), ["2026-12-22", 15, "2026-12-22", 16]);
});

test("parseCalendarRequest rejects out-of-range or non-integer hour values", () => {
  for (const invalid of ["-1", "24", "99", "abc", "3.5"]) {
    assert.throws(
      () => parseCalendarRequest({ month: "2026-12", date: "2026-12-22", hour: invalid }, { requireDay: true }),
      /hour must be an integer between 0 and 23/,
    );
  }
  const midnight = parseCalendarRequest({ month: "2026-12", date: "2026-12-22", hour: "0" }, { requireDay: true });
  assert.equal(midnight.hour, 0);
  const noHour = parseCalendarRequest({ month: "2026-12", date: "2026-12-22" }, { requireDay: true });
  assert.equal(noHour.hour, null);
});

test("mapBatchRow produces identical ISO UTC createdAt regardless of Node process TZ", () => {
  const row = {
    id: 999,
    batch_code: "USV-IMP-20261222-TEST",
    created_at: "2026-12-22 00:30:00",
    status: "COMPLETED",
  };
  const mapped = mapBatchRow(row);
  // 2026-12-22 00:30:00 +08:00 === 2026-12-21T16:30:00.000Z
  assert.equal(mapped.createdAt, "2026-12-21T16:30:00.000Z");
});

test("getCalendarRange returns all statuses (including FAILED) and reconciles totalsByDate on live DB", async () => {
  // Live DB has FAILED + COMPLETED_WITH_ERRORS batches on 2026-11-27 and 6 batches on 2026-12-22
  const rangeFilters = parseCalendarRangeRequest({
    startDate: "2026-11-27",
    endDate: "2026-12-22",
  });
  const result = await getCalendarRange(rangeFilters);
  assert.equal(typeof result.truncated, "boolean");
  assert.ok(Array.isArray(result.batches));

  // Verify totalsByDate matches returned rows when not truncated
  if (!result.truncated) {
    const sumTotals = Object.values(result.totalsByDate).reduce((acc, n) => acc + n, 0);
    assert.equal(sumTotals, result.batches.length);
  }

  // Verify FAILED status is included in range results (not filtered out like Month COMPLETED-only counts)
  const hasFailed = result.batches.some((b) => b.status === "FAILED");
  assert.equal(hasFailed, true);

  // Verify server-side hour filter on getCalendarDay runs before pagination
  const dec22Batches = result.batches.filter(
    (b) => String(b.created_at || "").slice(0, 10) === "2026-12-22",
  );
  if (dec22Batches.length > 0) {
    const sampleHour = Number(String(dec22Batches[0].created_at).slice(11, 13));
    const expectedInHour = dec22Batches.filter(
      (b) => Number(String(b.created_at).slice(11, 13)) === sampleHour,
    ).length;
    const dayHourRes = await getCalendarDay(
      parseCalendarRequest(
        { month: "2026-12", date: "2026-12-22", hour: String(sampleHour), limit: "1", page: "1" },
        { requireDay: true },
      ),
    );
    assert.equal(dayHourRes.total, expectedInHour);
    assert.equal(dayHourRes.batches.length, Math.min(1, expectedInHour));
  }
});

test("HTTP RBAC and validation for /calendar/range and /calendar/day?hour=", async () => {
  const testAuth = createAuthMiddleware({
    revalidate: async (user) => ({ ...user, adminAccess: user.adminAccess, active: true }),
  });
  const app = express();
  app.get("/api/us-visa/imports/calendar/range", testAuth, requireRole([9]), getUsVisaImportCalendarRange);
  app.get("/api/us-visa/imports/calendar/day", testAuth, requireRole([9]), getUsVisaImportCalendarDay);

  await request(app)
    .get("/api/us-visa/imports/calendar/range?startDate=2026-12-22&endDate=2026-12-22")
    .expect(401);

  await request(app)
    .get("/api/us-visa/imports/calendar/range?startDate=2026-12-22&endDate=2026-12-22")
    .set("Authorization", `Bearer ${createAdminToken(8)}`)
    .expect(403);

  await request(app)
    .get("/api/us-visa/imports/calendar/day?month=2026-12&date=2026-12-22&hour=25")
    .set("Authorization", `Bearer ${createAdminToken(9)}`)
    .expect(400);

  const okRes = await request(app)
    .get("/api/us-visa/imports/calendar/range?startDate=2026-12-22&endDate=2026-12-22")
    .set("Authorization", `Bearer ${createAdminToken(9)}`)
    .expect(200);
  assert.equal(okRes.body.success, true);
  assert.equal(okRes.body.startDate, "2026-12-22");
  assert.equal(okRes.body.endDate, "2026-12-22");
  assert.ok(Array.isArray(okRes.body.data));
});
