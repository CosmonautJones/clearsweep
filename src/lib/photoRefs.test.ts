import { describe, expect, it } from "vitest";
import { isStorageRef, parseStorageRef, SignedUrlCache, toStorageRef } from "./photoRefs";

describe("storage refs", () => {
  it("round-trips bucket and object path", () => {
    const ref = toStorageRef("job-photos", "1111/scope/17-abc.jpg");
    expect(ref).toBe("sb://job-photos/1111/scope/17-abc.jpg");
    expect(parseStorageRef(ref)).toEqual({ bucket: "job-photos", path: "1111/scope/17-abc.jpg" });
  });

  it("only treats sb:// values as refs", () => {
    expect(isStorageRef("sb://job-photos/a/b.jpg")).toBe(true);
    for (const v of ["/demo/rooms/kitchen-dirty.svg", "https://x.supabase.co/storage/v1/object/public/job-photos/a.jpg", "", null, undefined])
      expect(isStorageRef(v)).toBe(false);
  });

  it("rejects malformed refs", () => {
    for (const v of ["sb://", "sb://job-photos", "sb://job-photos/", "sb:///a.jpg", "sb://job-photos//a.jpg", "sb://job-photos/a/../b.jpg", "sb://job-photos/./a.jpg", "https://a/b", null])
      expect(parseStorageRef(v)).toBeNull();
  });
});

describe("SignedUrlCache", () => {
  it("serves an entry until the safety margin before expiry", () => {
    let now = 1_000_000;
    const cache = new SignedUrlCache(5 * 60_000, () => now);
    cache.set("sb://job-photos/a.jpg", "https://signed/a", 3600_000);
    expect(cache.get("sb://job-photos/a.jpg")).toBe("https://signed/a");
    now += 54 * 60_000;
    expect(cache.get("sb://job-photos/a.jpg")).toBe("https://signed/a");
    now += 60_000; // 55 minutes in: inside the 5-minute margin
    expect(cache.get("sb://job-photos/a.jpg")).toBeUndefined();
    // …and the stale entry is gone for good, even if the clock were to go back.
    now -= 60_000;
    expect(cache.get("sb://job-photos/a.jpg")).toBeUndefined();
  });

  it("misses unknown refs and forgets deleted ones", () => {
    const cache = new SignedUrlCache(0, () => 0);
    expect(cache.get("x")).toBeUndefined();
    cache.set("x", "u", 10);
    cache.delete("x");
    expect(cache.get("x")).toBeUndefined();
  });
});
