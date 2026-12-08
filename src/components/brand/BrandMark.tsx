import Image from "next/image";
import { BRAND_MARK_PNG, BRAND_MARK_RATIO } from "@/lib/brand";

/**
 * The smiling ScrubSite scrubber from Travis's logo, for headers and app chrome. Decorative: the link or
 * heading beside it carries the name. `size` is the height in pixels.
 */
export function BrandMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <Image
      src={BRAND_MARK_PNG}
      alt=""
      aria-hidden="true"
      width={Math.round(size * BRAND_MARK_RATIO)}
      height={size}
      className={className}
      priority
    />
  );
}
