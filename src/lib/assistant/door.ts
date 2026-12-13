import { TIME_WINDOWS } from "@/lib/schedule";
import { TIER_INFO } from "@/lib/pricing";
import {
  availabilitySchema,
  bookingRequestSchema,
  problems,
  quoteSchema,
  type AssistService,
  type AssistSlot,
  type QuoteRequest,
} from "./input";
import { assistPath } from "./link";
import { openWindows, slotStart } from "./availability";

/**
 * 1.10.0: the AI assistant booking door, as plain functions. The REST routes under
 * /api/assistant/v1 and the MCP server at /api/mcp both call these, so both doors answer the same.
 *
 * What it can do: describe the services, price a first clean from the owner's rate card, list open
 * arrival windows, and make a booking link. What it can't: book, hold a time, take a card or a
 * deposit, or read anything about any customer, address or cleaner. Booking happens only when the
 * customer opens the link, signs in, adds their address and pays the deposit in the app.
 */

export type Rpc = (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

export interface DoorDeps {
  rpc: Rpc;
  /** The app's own origin, for booking links; null when it can't be trusted (see appOrigin). */
  origin: string | null;
  now?: () => Date;
}

export type DoorResult = { status: number; body: Record<string, unknown> };

export interface Rules {
  currency: string;
  time_zone: string;
  max_days_ahead: number;
  rush_hours: number;
  rush_pct: number;
  deposit_pct: number;
  cancel_free_hours: number;
  late_cancel_fee: number;
  travel_free_miles: number;
  travel_per_mile: number;
  max_service_miles: number;
}

const fail = (status: number, code: string, message: string, details?: string[]): DoorResult => ({
  status,
  body: { error: { code, message, ...(details?.length ? { details } : {}) } },
});

const NOT_READY = fail(503, "not_ready", "Booking by AI assistant isn't switched on for this site yet. The customer can still book at the website.");
const UNAVAILABLE = fail(502, "unavailable", "Prices can't be read right now. Try again in a minute.");

const missingFunction = (e: { code?: string; message?: string }) =>
  e.code === "PGRST202" || e.code === "42883" || /could not find the function/i.test(e.message ?? "");

const n = (v: unknown, fallback = 0) => {
  const x = typeof v === "string" ? Number(v) : v;
  return typeof x === "number" && Number.isFinite(x) ? x : fallback;
};
const money = (v: unknown) => Math.round(n(v) * 100) / 100;

export function readRules(raw: unknown): Rules {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    currency: typeof r.currency === "string" ? r.currency : "USD",
    time_zone: typeof r.time_zone === "string" ? r.time_zone : "America/Detroit",
    max_days_ahead: n(r.max_days_ahead, 90),
    rush_hours: n(r.rush_hours, 24),
    rush_pct: n(r.rush_pct),
    deposit_pct: n(r.deposit_pct),
    cancel_free_hours: n(r.cancel_free_hours, 48),
    late_cancel_fee: money(r.late_cancel_fee),
    travel_free_miles: n(r.travel_free_miles),
    travel_per_mile: money(r.travel_per_mile),
    max_service_miles: n(r.max_service_miles),
  };
}

async function loadRules(deps: DoorDeps): Promise<Rules | DoorResult> {
  const { data, error } = await deps.rpc("assistant_rules");
  if (error) return missingFunction(error) ? NOT_READY : UNAVAILABLE;
  return readRules(data);
}

const isResult = (x: unknown): x is DoorResult => !!x && typeof x === "object" && "status" in x && "body" in x;

function policies(r: Rules) {
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return {
    deposit: `${pct(r.deposit_pct)} of the total is paid by the customer in the app to book; the rest after the clean is approved.`,
    cancellation: `Free to cancel or reschedule up to ${r.cancel_free_hours} hours before the start; later than that a $${r.late_cancel_fee.toFixed(2)} late-cancellation fee may apply.`,
    rush: `Cleans starting within ${r.rush_hours} hours of booking add a ${pct(r.rush_pct)} rush fee.`,
    travel: `Not in this price: the first ${r.travel_free_miles} miles from the nearest ScrubSite hub are free, then $${r.travel_per_mile.toFixed(2)} a mile. The app adds it once the customer enters the address. Homes more than ${r.max_service_miles} miles from a hub aren't served yet.`,
    first_clean: "Every new customer starts with a Baseline Deep Clean (deep or move-out). Its photos set the standard every later clean is checked against. Maintenance cleans and plans open up after it.",
    approval: "Nothing is booked, held or charged by this door. The customer books by opening the link, signing in, checking the details, adding the address and paying the deposit.",
  };
}

const SERVICE_COPY: Record<AssistService, { name: string; summary: string; includes: string[]; bookable_first: boolean }> = {
  deep: {
    name: "Deep Clean (Baseline)",
    summary: TIER_INFO.deep.blurb,
    includes: TIER_INFO.deep.checklist,
    bookable_first: true,
  },
  move_out: {
    name: "Move-In / Move-Out Clean",
    summary: TIER_INFO.move_out.blurb,
    includes: TIER_INFO.move_out.checklist,
    bookable_first: true,
  },
  maintenance: {
    name: "Maintenance Clean (with a plan)",
    summary: `${TIER_INFO.standard.blurb} Needs a finished Baseline Deep Clean and a plan; priced in the app.`,
    includes: TIER_INFO.standard.checklist,
    bookable_first: false,
  },
};

export async function describeServices(deps: DoorDeps): Promise<DoorResult> {
  const rules = await loadRules(deps);
  if (isResult(rules)) return rules;
  return {
    status: 200,
    body: {
      business: "ScrubSite",
      area: "Homes around Ann Arbor and Ypsilanti, Michigan",
      services: (Object.keys(SERVICE_COPY) as AssistService[]).map((id) => ({ id, ...SERVICE_COPY[id] })),
      windows: TIME_WINDOWS.map((w) => ({ id: w.key, label: `${w.label}, ${w.range}` })),
      time_zone: rules.time_zone,
      currency: rules.currency,
      book_up_to_days_ahead: rules.max_days_ahead,
      policies: policies(rules),
      how_to_book: [
        "1. Price it: POST /api/assistant/v1/quote (or the get_quote tool).",
        "2. Pick a time: GET /api/assistant/v1/availability (or list_open_times).",
        "3. Make the booking link: POST /api/assistant/v1/booking-requests (or request_booking) and give the link to the customer.",
        "4. The customer opens it, signs in, checks everything, adds the address and pays the deposit. That is the booking.",
      ],
    },
  };
}

/** The first clean's price. "maintenance" is priced as the Baseline Deep Clean a new customer must book first. */
async function price(deps: DoorDeps, req: QuoteRequest, startISO: string | null): Promise<Record<string, unknown> | DoorResult> {
  const quoted: "deep" | "move_out" = req.service === "move_out" ? "move_out" : "deep";
  const { data, error } = await deps.rpc("assistant_quote", {
    p_service: quoted,
    p_sqft: req.home.sqft,
    p_bedrooms: req.home.bedrooms,
    p_bathrooms: req.home.bathrooms,
    p_flooring: req.home.flooring,
    p_condition: req.home.condition,
    p_window: startISO,
  });
  if (error) return missingFunction(error) ? NOT_READY : UNAVAILABLE;
  const q = (data ?? {}) as Record<string, unknown>;
  const rules = readRules(q.rules);
  const lines = Array.isArray(q.lines)
    ? (q.lines as { label?: unknown; amount?: unknown }[]).map((l) => ({ label: String(l.label ?? ""), amount: money(l.amount) }))
    : [];
  const notes: string[] = [];
  if (req.service === "maintenance")
    notes.push("Maintenance cleans need a finished Baseline Deep Clean and a plan, so this is the price of the Baseline Deep Clean a new customer books first. A customer who already has one sees plan prices in the app.");
  notes.push("The price is checked again in the app with the customer's address (travel fee) and any plan they hold, before they pay anything.");
  return {
    service_requested: req.service,
    service_priced: quoted,
    booking_type: "baseline_deep",
    currency: rules.currency,
    lines,
    total: money(q.total),
    deposit_due_to_book: money(q.deposit),
    balance_after_clean: money(q.balance),
    rush: q.rush === true,
    rush_fee: money(q.rush_fee),
    estimated_hours: Math.round(n(q.labor_hours) * 2) / 2,
    travel_fee_included: false,
    policies: policies(rules),
    notes,
    _rules: rules,
  };
}

function slotInfo(slot: AssistSlot | undefined, start: string | null) {
  if (!slot) return null;
  const w = TIME_WINDOWS.find((x) => x.key === slot.window);
  return { date: slot.date, window: slot.window, label: w ? `${w.label}, ${w.range}` : slot.window, start, open: !!start };
}

export async function getQuote(input: unknown, deps: DoorDeps): Promise<DoorResult> {
  const parsed = quoteSchema.safeParse(input);
  if (!parsed.success) return fail(400, "invalid_request", "Check the fields and try again.", problems(parsed.error));
  const req = parsed.data;
  // The slot's start is worked out here; the database ignores one that can't be booked (no rush fee).
  let start: string | null = null;
  if (req.slot) {
    const rules = await loadRules(deps);
    if (isResult(rules)) return rules;
    start = slotStart(req.slot, { now: deps.now?.(), maxDays: rules.max_days_ahead });
  }
  const q = await price(deps, req, start);
  if (isResult(q)) return q;
  const { _rules, ...body } = q;
  void _rules;
  const slot = slotInfo(req.slot, start);
  if (slot && !slot.open) (body.notes as string[]).unshift("That date and window can't be booked (it has passed or is too far ahead), so it was priced without a time. Ask list_open_times for open ones.");
  return { status: 200, body: { ...body, slot } };
}

export async function listOpenTimes(input: unknown, deps: DoorDeps): Promise<DoorResult> {
  const parsed = availabilitySchema.safeParse(input ?? {});
  if (!parsed.success) return fail(400, "invalid_request", "Check the fields and try again.", problems(parsed.error));
  const rules = await loadRules(deps);
  if (isResult(rules)) return rules;
  const { days, last_bookable_date } = openWindows({
    now: deps.now?.(),
    from: parsed.data.from ?? null,
    days: parsed.data.days,
    maxDays: rules.max_days_ahead,
    rushHours: rules.rush_hours,
  });
  return {
    status: 200,
    body: {
      time_zone: rules.time_zone,
      days,
      last_bookable_date,
      notes: [
        "These are arrival windows the customer can ask for. A cleaner takes the clean after it is booked, so no window is held until the customer pays the deposit.",
        `Windows marked rush start within ${rules.rush_hours} hours and add a rush fee.`,
      ],
    },
  };
}

export async function requestBooking(input: unknown, deps: DoorDeps): Promise<DoorResult> {
  const parsed = bookingRequestSchema.safeParse(input);
  if (!parsed.success) return fail(400, "invalid_request", "Check the fields and try again.", problems(parsed.error));
  if (!deps.origin) return NOT_READY;
  const req = parsed.data;
  const rules = await loadRules(deps);
  if (isResult(rules)) return rules;
  const start = slotStart(req.slot, { now: deps.now?.(), maxDays: rules.max_days_ahead });
  if (!start)
    return fail(409, "slot_unavailable", "That date and window can't be booked: it has passed or is past the booking horizon. Pick one from list_open_times.");
  const q = await price(deps, req, start);
  if (isResult(q)) return q;
  const { _rules, ...quote } = q;
  void _rules;
  const url = `${deps.origin}${assistPath({ service: req.service, home: req.home, slot: req.slot })}`;
  return {
    status: 201,
    body: {
      status: "awaiting_customer",
      booked: false,
      approve_url: url,
      slot: slotInfo(req.slot, start),
      quote,
      message_for_customer: `Open this link to book your ScrubSite clean: ${url} . Check the details, add your address and pay the ${Math.round(rules.deposit_pct * 100)}% deposit to confirm. Nothing is booked until you do.`,
      what_happens_next: [
        "Give approve_url to the customer. It is safe to show them: it holds the home details and the time, nothing else.",
        "They sign in (or create an account), check the filled-in booking, add their address and pay the deposit themselves.",
        "Only then is the clean booked; the app confirms it and a cleaner picks it up.",
        "Nothing is stored or held by this request, so there is nothing to cancel if they don't go ahead.",
      ],
    },
  };
}
