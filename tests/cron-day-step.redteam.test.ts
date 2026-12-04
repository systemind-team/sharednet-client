import { expect, it } from "vitest";
import { timerSchedule } from "../packages/cli/src/protocol/index.ts";

it("honors a stepped day-of-month field instead of waking every day", () => {
  const now = Date.parse("2026-10-05T12:00:00.000Z");
  // */2 in day-of-month selects 1, 3, 5, 7, ...; October 6 is not selected.
  const timer = timerSchedule("cron 0 9 */2 * *", now);
  expect(new Date(timer.first).toISOString()).toBe("2026-10-07T09:00:00.000Z");
});


it("preserves matching rules when either day field is a wildcard", () => {
  expect(new Date(timerSchedule("cron 0 9 */2 * 1", Date.parse("2026-10-05T12:00:00.000Z")).first).toISOString()).toBe(
    "2026-10-19T09:00:00.000Z",
  );
  expect(new Date(timerSchedule("cron 0 9 */1 * 1-5", Date.parse("2026-10-09T12:00:00.000Z")).first).toISOString()).toBe(
    "2026-10-12T09:00:00.000Z",
  );
  expect(new Date(timerSchedule("cron 0 9 1-31 * 1", Date.parse("2026-10-05T12:00:00.000Z")).first).toISOString()).toBe(
    "2026-10-06T09:00:00.000Z",
  );
});

it("honors a stepped day-of-week field instead of waking every day", () => {
  const now = Date.parse("2026-10-06T12:00:00.000Z");
  // */2 in day-of-week selects Sunday, Tuesday, Thursday, and Saturday.
  const timer = timerSchedule("cron 0 9 * * */2", now);
  expect(new Date(timer.first).toISOString()).toBe("2026-10-08T09:00:00.000Z");
});
