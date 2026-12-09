import type { ServiceTier } from "./types";

// Prices come from the server (rpc quote_job / jobs.quote) using the owner-editable rate card.
// This file only holds customer-facing tier copy.

export const TIER_INFO: Record<ServiceTier, { label: string; blurb: string; checklist: string[] }> = {
  standard: {
    label: "Maintenance",
    blurb: "Keeps a clean home clean.",
    checklist: [
      "Dust reachable surfaces & shelves",
      "Wipe counters, sinks and stovetop",
      "Clean toilets, tubs and mirrors",
      "Vacuum and mop all floors",
      "Empty trash & make beds",
    ],
  },
  deep: {
    label: "Deep Clean",
    blurb: "Top-to-bottom reset. Every new client starts here: it sets your photo baseline.",
    checklist: [
      "Everything in Maintenance",
      "Baseboards, door frames and switches",
      "Inside microwave & oven exterior degrease",
      "Grout scrub & soap-scum removal",
      "Ceiling fans, vents and light fixtures",
      "Under & behind movable furniture",
    ],
  },
  move_out: {
    label: "Move-In / Move-Out",
    blurb: "Empty-home clean built for deposit checks.",
    checklist: [
      "Everything in Deep Clean",
      "Inside oven, fridge and dishwasher",
      "Inside all cabinets, drawers and closets",
      "Window tracks & sills",
      "Wall spot-cleaning",
    ],
  },
};
