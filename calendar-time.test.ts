import assert from "node:assert/strict";
import test from "node:test";
import {
  businessDatesForLocalDay,
  dateInTimezone,
  generateSlotsForDate,
  localDayRange,
} from "./netlify/functions/calendar-time.ts";

const businessHours = {
  start: 9,
  end: 21,
  sunday: { start: 14, end: 18 },
};

test("generates business slots using the correct weekday and seasonal Central offset", () => {
  const summer = generateSlotsForDate("2026-06-15", "America/Chicago", 60, businessHours);
  const winter = generateSlotsForDate("2026-12-28", "America/Chicago", 60, businessHours);
  const sunday = generateSlotsForDate("2026-12-27", "America/Chicago", 60, businessHours);

  assert.equal(summer[0].start.toISOString(), "2026-06-15T14:00:00.000Z");
  assert.equal(winter[0].start.toISOString(), "2026-12-28T15:00:00.000Z");
  assert.equal(sunday.length, 4);
  assert.equal(sunday[0].label, "2:00 PM");
});

test("builds a requested user's local-day window across daylight-saving changes", () => {
  const springForward = localDayRange("2026-03-08", "America/Chicago");
  const fallBack = localDayRange("2026-11-01", "America/Chicago");

  assert.equal(springForward.end.getTime() - springForward.start.getTime(), 23 * 60 * 60 * 1000);
  assert.equal(fallBack.end.getTime() - fallBack.start.getTime(), 25 * 60 * 60 * 1000);
});

test("maps a user's selected local date to the business-calendar dates it overlaps", () => {
  assert.deepEqual(
    businessDatesForLocalDay("2026-12-28", "Pacific/Kiritimati", "America/Chicago"),
    ["2026-12-27", "2026-12-28"]
  );
  assert.equal(
    dateInTimezone(new Date("2026-12-28T14:00:00.000Z"), "America/Chicago"),
    "2026-12-28"
  );
});
