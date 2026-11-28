import { describe, expect, it } from "vitest";
import { secretMatches } from "./auth";

describe("secretMatches", () => {
  it("accepts only the exact secret", () => {
    expect(secretMatches("s3cret-value", "s3cret-value")).toBe(true);
    expect(secretMatches("s3cret-valuE", "s3cret-value")).toBe(false);
    expect(secretMatches("s3cret-value ", "s3cret-value")).toBe(false);
    expect(secretMatches("s3cret", "s3cret-value")).toBe(false);
    expect(secretMatches("s3cret-value-and-more", "s3cret-value")).toBe(false);
  });
  it("rejects missing values on either side, even when both are empty", () => {
    expect(secretMatches(null, "x")).toBe(false);
    expect(secretMatches(undefined, "x")).toBe(false);
    expect(secretMatches("", "x")).toBe(false);
    expect(secretMatches("x", "")).toBe(false);
    expect(secretMatches("", "")).toBe(false);
    expect(secretMatches(null, undefined)).toBe(false);
  });
  it("handles non-ASCII secrets", () => {
    expect(secretMatches("clé-✓", "clé-✓")).toBe(true);
    expect(secretMatches("cle-✓", "clé-✓")).toBe(false);
  });
});
