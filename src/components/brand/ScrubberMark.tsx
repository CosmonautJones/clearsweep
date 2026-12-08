import { BRAND_COLORS as C } from "@/lib/brand";

/**
 * The scrubber: a scrub-brush head with a face and a leaf sprout, in the customer-side light blue and
 * green. Hand-drawn vector, also saved as public/brand/scrubsite-mark.svg. No hooks, so it renders on
 * the server and is visible before the app's JavaScript loads.
 */
export function ScrubberMark({ className, title }: { className?: string; title?: string }) {
  const id = "cs-scrubber";
  return (
    <svg
      className={className}
      viewBox="0 0 140 112"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <defs>
        <linearGradient id={`${id}-body`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={C.sky} />
          <stop offset="1" stopColor={C.skyDeep} />
        </linearGradient>
        <linearGradient id={`${id}-grip`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={C.leaf} />
          <stop offset="1" stopColor={C.leafDeep} />
        </linearGradient>
      </defs>
      {/* Leaf sprout */}
      <path d="M70 14 C70 6 76 1 86 1 C86 9 80 14 70 14 Z" fill={C.leaf} />
      <path d="M70 14 C70 8 66 4 58 4 C58 10 62 14 70 14 Z" fill={C.leafDeep} />
      {/* Grip */}
      <rect x="40" y="12" width="60" height="22" rx="11" fill={`url(#${id}-grip)`} />
      {/* Body */}
      <rect x="8" y="26" width="124" height="56" rx="28" fill={`url(#${id}-body)`} />
      <rect x="22" y="32" width="58" height="10" rx="5" fill="#ffffff" opacity="0.35" />
      {/* Face */}
      <circle cx="50" cy="54" r="6.5" fill="#0b2540" />
      <circle cx="90" cy="54" r="6.5" fill="#0b2540" />
      <circle cx="52.5" cy="51.5" r="2" fill="#ffffff" />
      <circle cx="92.5" cy="51.5" r="2" fill="#ffffff" />
      <circle cx="38" cy="64" r="5" fill="#ff9db5" opacity="0.55" />
      <circle cx="102" cy="64" r="5" fill="#ff9db5" opacity="0.55" />
      <path d="M58 64 Q70 74 82 64" fill="none" stroke="#0b2540" strokeWidth="4" strokeLinecap="round" />
      {/* Bristles */}
      <rect x="14" y="78" width="112" height="24" rx="6" fill="#ffffff" stroke="#bfe9ff" strokeWidth="2" />
      <g stroke={C.sky} strokeWidth="3" strokeLinecap="round">
        {Array.from({ length: 13 }, (_, i) => (
          <line key={i} x1={22 + i * 8} y1="84" x2={22 + i * 8} y2="108" />
        ))}
      </g>
    </svg>
  );
}
