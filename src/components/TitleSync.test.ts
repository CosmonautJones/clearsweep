import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

let path = "/";
vi.mock("next/navigation", () => ({ usePathname: () => path }));

const { TitleSync } = await import("./TitleSync");

// 1.9.1: the title is rendered, not set in an effect, so it is in the server's HTML on a full page load.
describe("TitleSync", () => {
  it("renders the page's title on the server", () => {
    path = "/owner/pricing";
    expect(renderToString(createElement(TitleSync))).toContain("<title>Pricing · ScrubSite</title>");
    path = "/login";
    expect(renderToString(createElement(TitleSync))).toContain("<title>Log in · ScrubSite</title>");
  });
  it("keeps the full marketing title on the home page", () => {
    path = "/";
    expect(renderToString(createElement(TitleSync))).toContain("<title>ScrubSite — See every room get clean</title>");
  });
});
