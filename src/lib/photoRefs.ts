// Pure helpers for private photo references. No browser or Supabase imports, so they unit-test in node.

export const PHOTO_BUCKET = "job-photos";
const SCHEME = "sb://";

/** Stored value for an object in a private bucket: `sb://<bucket>/<object path>`. */
export function toStorageRef(bucket: string, path: string): string {
  return `${SCHEME}${bucket}/${path}`;
}

export function parseStorageRef(ref: string | null | undefined): { bucket: string; path: string } | null {
  if (typeof ref !== "string" || !ref.startsWith(SCHEME)) return null;
  const rest = ref.slice(SCHEME.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const bucket = rest.slice(0, slash);
  const path = rest.slice(slash + 1);
  if (!path || path.startsWith("/") || path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return { bucket, path };
}

/** True for `sb://…` values, which need a signed URL before they can be shown. Everything else is shown as-is. */
export function isStorageRef(ref: string | null | undefined): ref is string {
  return typeof ref === "string" && ref.startsWith(SCHEME);
}

/** Signed URLs by ref. An entry stops being served `marginMs` before the link itself expires. */
export class SignedUrlCache {
  private entries = new Map<string, { url: string; expiresAt: number }>();

  constructor(
    private readonly marginMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  get(ref: string): string | undefined {
    const e = this.entries.get(ref);
    if (!e) return undefined;
    if (e.expiresAt - this.marginMs <= this.now()) {
      this.entries.delete(ref);
      return undefined;
    }
    return e.url;
  }

  set(ref: string, url: string, ttlMs: number) {
    this.entries.set(ref, { url, expiresAt: this.now() + ttlMs });
  }

  delete(ref: string) {
    this.entries.delete(ref);
  }

  clear() {
    this.entries.clear();
  }
}
