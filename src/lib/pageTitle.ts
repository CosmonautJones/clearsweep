/**
 * 1.9.0: the browser tab title for each page, so tabs and history can be told apart.
 * The home page keeps the full marketing title from the root layout.
 */
export const HOME_TITLE = "ScrubSite — See every room get clean";

const TITLES: [RegExp, string][] = [
  [/^\/customer\/book(\/|$)/, "Book a clean"],
  [/^\/customer\/jobs\/[^/]+/, "Your clean"],
  [/^\/customer\/jobs(\/|$)/, "Your cleans"],
  [/^\/customer\/billing(\/|$)/, "Billing"],
  [/^\/customer(\/|$)/, "Home"],
  [/^\/crew\/jobs\/[^/]+/, "Job"],
  [/^\/crew\/jobs(\/|$)/, "My jobs"],
  [/^\/crew\/earnings(\/|$)/, "Earnings"],
  [/^\/crew(\/|$)/, "Radar"],
  [/^\/owner\/jobs(\/|$)/, "Jobs"],
  [/^\/owner\/customers(\/|$)/, "Clients"],
  [/^\/owner\/crew(\/|$)/, "Crew"],
  [/^\/owner\/hubs(\/|$)/, "Hubs"],
  [/^\/owner\/pricing(\/|$)/, "Pricing"],
  [/^\/owner(\/|$)/, "Overview"],
  [/^\/login(\/|$)/, "Log in"],
  [/^\/signup(\/|$)/, "Create account"],
  [/^\/forgot-password(\/|$)/, "Reset password"],
  [/^\/reset-password(\/|$)/, "New password"],
  [/^\/invite(\/|$)/, "Crew invite"],
  [/^\/help(\/|$)/, "Help"],
  [/^\/privacy(\/|$)/, "Privacy"],
  [/^\/terms(\/|$)/, "Terms"],
];

export function pageTitle(path: string | null | undefined): string {
  const p = path || "/";
  if (p === "/") return HOME_TITLE;
  const hit = TITLES.find(([re]) => re.test(p));
  return hit ? `${hit[1]} · ScrubSite` : "ScrubSite";
}
