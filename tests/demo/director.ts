import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";

/**
 * Helpers for the recorded demo walkthrough (npm run demo:record).
 *
 * Each "segment" is one person's phone: its own browser context, recorded to its own video, with a
 * caption timeline saved beside it. scripts/demo/compose_walkthrough.py later lays the phone video
 * on a 1920x1080 stage with the captions beside it.
 *
 * The ScrubSite look (name and blue-green colours) is applied in the recorded page only, so the
 * video matches the pitch while the app's own rebrand is still in review. Nothing is changed on the
 * server, and BRAND_OVERLAY=0 records the app exactly as it is.
 */

export const OUT_DIR =
  process.env.DEMO_OUT_DIR || path.join(process.cwd(), "demo-output");
const PHONE = { width: 390, height: 844 };

const BRAND = {
  name: process.env.DEMO_BRAND_NAME || "ScrubSite",
  brand: process.env.DEMO_BRAND || "#1590d0",
  brandDark: process.env.DEMO_BRAND_DARK || "#0b6fa6",
  brandSoft: process.env.DEMO_BRAND_SOFT || "#e1f2fb",
};
const OVERLAY = process.env.BRAND_OVERLAY !== "0";

/** Runs in every recorded page before the app's own scripts. */
function initScript({
  brand,
  overlay,
}: {
  brand: typeof BRAND;
  overlay: boolean;
}) {
  // A soft ring wherever the "finger" taps, so viewers can follow the clicks.
  const style = document.createElement("style");
  style.textContent = `
    .__demo-tap{position:fixed;z-index:2147483647;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;
      background:rgba(21,144,208,.28);border:2px solid rgba(21,144,208,.85);pointer-events:none;
      animation:__demoTap .55s ease-out forwards}
    @keyframes __demoTap{from{transform:scale(.4);opacity:1}to{transform:scale(1.25);opacity:0}}
    ${overlay ? `:root,html{--brand:${brand.brand}!important;--brand-dark:${brand.brandDark}!important;--brand-soft:${brand.brandSoft}!important}` : ""}
  `;
  const addStyle = () =>
    (document.head || document.documentElement).appendChild(style);
  if (document.head) addStyle();
  else document.addEventListener("DOMContentLoaded", addStyle, { once: true });

  window.addEventListener(
    "pointerdown",
    (e) => {
      const dot = document.createElement("div");
      dot.className = "__demo-tap";
      dot.style.left = `${e.clientX}px`;
      dot.style.top = `${e.clientY}px`;
      document.body.appendChild(dot);
      setTimeout(() => dot.remove(), 600);
    },
    true,
  );

  if (!overlay) return;
  // Swap the product name in visible text only.
  const swap = (root: Node) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      if (n.nodeValue && n.nodeValue.includes("ClearSweep"))
        n.nodeValue = n.nodeValue.replaceAll("ClearSweep", brand.name);
    }
    if (document.title.includes("ClearSweep"))
      document.title = document.title.replaceAll("ClearSweep", brand.name);
  };
  const start = () => {
    swap(document.body);
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === "characterData") swap(m.target.parentNode || m.target);
        m.addedNodes.forEach((node) => swap(node));
      }
    }).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  };
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
}

export interface Cue {
  /** Seconds from the start of this segment's video. */
  at: number;
  kicker: string;
  text: string;
}

export interface Segment {
  name: string;
  page: Page;
  context: BrowserContext;
  /** Show a caption on the stage beside the phone, then hold so it can be read. */
  say: (text: string, holdMs?: number) => Promise<void>;
  /** Pause on the current screen. */
  beat: (ms?: number) => Promise<void>;
  /** Marks where the finished video should start (skips sign-in loading frames). */
  markStart: () => void;
  /** Scroll the page (or a scroll container) smoothly by `dy` pixels. */
  glide: (dy: number, ms?: number) => Promise<void>;
  /** Bring an element to the middle of the screen smoothly. */
  show: (target: Locator, ms?: number) => Promise<void>;
  finish: () => Promise<void>;
}

export async function startSegment(
  browser: Browser,
  opts: { name: string; kicker: string; baseURL: string },
): Promise<Segment> {
  mkdirSync(OUT_DIR, { recursive: true });
  const context = await browser.newContext({
    baseURL: opts.baseURL,
    viewport: PHONE,
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    colorScheme: "light",
    timezoneId: "America/Detroit",
    locale: "en-US",
    serviceWorkers: "block",
    recordVideo: { dir: path.join(OUT_DIR, "raw"), size: PHONE },
  });
  context.setDefaultTimeout(25_000);
  context.setDefaultNavigationTimeout(45_000);
  await context.addInitScript(initScript, { brand: BRAND, overlay: OVERLAY });
  const page = await context.newPage();
  const t0 = Date.now();
  const cues: Cue[] = [];
  let startAt = 0;
  const now = () => (Date.now() - t0) / 1000;

  const beat = (ms = 1200) => page.waitForTimeout(ms);
  const glide = async (dy: number, ms = 1400) => {
    await page.evaluate(
      async ({ dy, ms }) => {
        // The owner and crew screens scroll inside <main>; the landing page scrolls the window.
        const main = document.querySelector("main");
        const el =
          main && main.scrollHeight > main.clientHeight + 4
            ? main
            : document.scrollingElement || document.documentElement;
        const from = el.scrollTop;
        const t = performance.now();
        await new Promise<void>((done) => {
          const step = (now: number) => {
            const k = Math.min(1, (now - t) / ms);
            const ease = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
            el.scrollTop = from + dy * ease;
            if (k < 1) requestAnimationFrame(step);
            else done();
          };
          requestAnimationFrame(step);
        });
      },
      { dy, ms },
    );
    await page.waitForTimeout(250);
  };

  return {
    name: opts.name,
    page,
    context,
    beat,
    glide,
    markStart: () => {
      startAt = now();
    },
    say: async (text, holdMs = 2600) => {
      cues.push({ at: now(), kicker: opts.kicker, text });
      await page.waitForTimeout(holdMs);
    },
    show: async (target, ms = 1100) => {
      const box = await target
        .first()
        .boundingBox()
        .catch(() => null);
      if (!box) {
        await target
          .first()
          .scrollIntoViewIfNeeded()
          .catch(() => {});
        return;
      }
      await glide(box.y + box.height / 2 - PHONE.height / 2, ms);
    },
    finish: async () => {
      const end = now();
      const video = page.video();
      await context.close();
      const file = path.join(OUT_DIR, `${opts.name}.webm`);
      if (video) await video.saveAs(file);
      writeFileSync(
        path.join(OUT_DIR, `${opts.name}.json`),
        JSON.stringify(
          { name: opts.name, kicker: opts.kicker, start: startAt, end, cues },
          null,
          2,
        ),
      );
    },
  };
}

/** Try a step; if the demo's screen differs from what we expect, keep recording instead of failing. */
export async function soft(label: string, step: () => Promise<unknown>) {
  try {
    await step();
  } catch (error) {
    console.warn(
      `[walkthrough] skipped "${label}": ${(error as Error).message.split("\n")[0]}`,
    );
  }
}
