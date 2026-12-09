import { describe, expect, it, vi } from "vitest";
import { BATCH, runPhotoCleanup, safePaths, type CleanupDb } from "./photoCleanup";

function fakeDb(batches: string[][]): CleanupDb & { forgotten: string[][] } {
  const queue = [...batches];
  const forgotten: string[][] = [];
  return {
    forgotten,
    due: vi.fn(async () => queue.shift() ?? []),
    remove: vi.fn(async (paths: string[]) => paths.filter((p) => !p.includes("missing"))),
    forget: vi.fn(async (paths: string[]) => {
      forgotten.push(paths);
      return paths.length;
    }),
  };
}

describe("safePaths", () => {
  it("keeps plain bucket paths and drops anything that could reach elsewhere", () => {
    expect(safePaths(["u1/scope/a.jpg", "/abs.jpg", "u1/../x.jpg", 5, "u1/scope/a.jpg", "a\\b.jpg"])).toEqual(["u1/scope/a.jpg"]);
    expect(safePaths(null)).toEqual([]);
  });
});

describe("runPhotoCleanup", () => {
  it("removes each due batch, then forgets it, until nothing is due", async () => {
    const full = Array.from({ length: BATCH }, (_, i) => `u1/p${i}.jpg`);
    const db = fakeDb([full, ["u2/a.jpg", "u2/missing.jpg"]]);
    const out = await runPhotoCleanup(db);
    expect(out).toEqual({ removed: BATCH + 1, forgotten: BATCH + 2, batches: 2, more: false });
    expect(db.forgotten[1]).toEqual(["u2/a.jpg", "u2/missing.jpg"]);
  });

  it("forgets nothing when Storage fails, so the next run retries", async () => {
    const db = fakeDb([["u1/a.jpg"]]);
    db.remove = vi.fn(async () => {
      throw new Error("storage remove failed");
    });
    await expect(runPhotoCleanup(db)).rejects.toThrow("storage remove failed");
    expect(db.forget).not.toHaveBeenCalled();
  });

  it("stops at the deadline and says there is more", async () => {
    const db = fakeDb([["u1/a.jpg"]]);
    expect(await runPhotoCleanup(db, Date.now() - 1)).toEqual({ removed: 0, forgotten: 0, batches: 0, more: true });
  });
});
