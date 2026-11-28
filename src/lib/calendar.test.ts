import { expect, it } from "vitest";
import { appointmentCalendar } from "./calendar";

it("exports the precise window and keeps multi-line addresses inside the location field", () => {
  const text = appointmentCalendar({
    id: "my-job", service_tier: "deep", address: "Apt 5, café; " + "家".repeat(40) + "\nSide door",
    scheduled_window: "2026-11-27T08:00:00-05:00", scheduled_end: "2026-11-27T11:00:00-05:00",
    updated_at: "2026-11-20T10:00:00Z",
  });
  expect(text).toContain("DTSTART:20261127T130000Z\r\nDTEND:20261127T160000Z");
  expect(text.replace(/\r\n /g, "")).toContain("LOCATION:Apt 5\\, café\\; " + "家".repeat(40) + "\\nSide door");
  expect(text.split("\r\n").every(line => new TextEncoder().encode(line).length <= 75)).toBe(true);
});
