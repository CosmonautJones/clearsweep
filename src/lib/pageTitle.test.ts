import { describe, expect, it } from "vitest";
import { HOME_TITLE, pageTitle } from "./pageTitle";

describe("pageTitle", () => {
  it("names each area's pages", () => {
    expect(pageTitle("/")).toBe(HOME_TITLE);
    expect(pageTitle("/owner")).toBe("Overview · ScrubSite");
    expect(pageTitle("/owner/pricing")).toBe("Pricing · ScrubSite");
    expect(pageTitle("/crew")).toBe("Radar · ScrubSite");
    expect(pageTitle("/crew/jobs/abc")).toBe("Job · ScrubSite");
    expect(pageTitle("/crew/jobs")).toBe("My jobs · ScrubSite");
    expect(pageTitle("/customer/jobs/abc")).toBe("Your clean · ScrubSite");
    expect(pageTitle("/customer/book")).toBe("Book a clean · ScrubSite");
    expect(pageTitle("/invite/123")).toBe("Crew invite · ScrubSite");
  });
  it("falls back to the brand", () => {
    expect(pageTitle("/nowhere")).toBe("ScrubSite");
    expect(pageTitle(null)).toBe(HOME_TITLE);
  });
});
