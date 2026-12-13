import { APP_VERSION } from "@/lib/version";
import { CONDITIONS, FLOORING, SERVICES, WINDOW_KEYS } from "./input";
import { LIMITS } from "./server";

/** 1.10.0: the door described for machines: an OpenAPI 3.1 document and an llms.txt guide. */

const home = {
  type: "object",
  additionalProperties: false,
  required: ["sqft", "bedrooms", "bathrooms"],
  properties: {
    sqft: { type: "integer", minimum: 300, maximum: 25000 },
    bedrooms: { type: "integer", minimum: 0, maximum: 25 },
    bathrooms: { type: "number", minimum: 0, maximum: 25, multipleOf: 0.5 },
    flooring: { type: "array", maxItems: 5, items: { type: "string", enum: [...FLOORING] } },
    condition: { type: "string", enum: [...CONDITIONS], default: "moderate" },
  },
};
const slot = {
  type: "object",
  additionalProperties: false,
  required: ["date", "window"],
  properties: { date: { type: "string", format: "date", description: "America/Detroit local date" }, window: { type: "string", enum: [...WINDOW_KEYS] } },
};
const service = { type: "string", enum: [...SERVICES] };
const error = {
  type: "object",
  properties: { error: { type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, details: { type: "array", items: { type: "string" } } } } },
};
const errors = {
  "400": { description: "Invalid fields", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
  "429": { description: "Too many requests (see Retry-After)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
  "503": { description: "Booking by assistant isn't switched on yet", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
};
const ok = (description: string) => ({ description, content: { "application/json": { schema: { type: "object" } } } });

export function openApi(origin: string | null) {
  return {
    openapi: "3.1.0",
    info: {
      title: "ScrubSite booking for AI assistants",
      version: APP_VERSION,
      description:
        "Price a home clean, see open arrival windows and make a booking link for the customer. Nothing here books, holds or charges anything: the customer books by opening the link, adding the address and paying the deposit in the app. No sign-in needed. " +
        `Limits per caller: ${LIMITS.perMinute} requests a minute, ${LIMITS.perDay} a day, ${LIMITS.linksPerDay} booking links a day.`,
    },
    servers: [{ url: origin ?? "/" }],
    paths: {
      "/api/assistant/v1/services": { get: { operationId: "getServices", summary: "Services, windows and booking rules", responses: { "200": ok("Services"), ...errors } } },
      "/api/assistant/v1/quote": {
        post: {
          operationId: "getQuote",
          summary: "Price a first clean",
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/QuoteRequest" } } } },
          responses: { "200": ok("The price, without the travel fee"), ...errors },
        },
      },
      "/api/assistant/v1/availability": {
        get: {
          operationId: "listOpenTimes",
          summary: "Open arrival windows",
          parameters: [
            { name: "from", in: "query", schema: { type: "string", format: "date" } },
            { name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 14, default: 7 } },
          ],
          responses: { "200": ok("Days with their open windows"), ...errors },
        },
      },
      "/api/assistant/v1/booking-requests": {
        post: {
          operationId: "requestBooking",
          summary: "Make a booking link for the customer",
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/BookingRequest" } } } },
          responses: { "201": ok("status awaiting_customer, booked false, approve_url, quote"), "409": { description: "That window can't be booked" }, ...errors },
        },
      },
    },
    components: {
      schemas: {
        Home: home,
        Slot: slot,
        QuoteRequest: { type: "object", additionalProperties: false, required: ["service", "home"], properties: { service, home: { $ref: "#/components/schemas/Home" }, slot: { $ref: "#/components/schemas/Slot" } } },
        BookingRequest: { type: "object", additionalProperties: false, required: ["service", "home", "slot"], properties: { service, home: { $ref: "#/components/schemas/Home" }, slot: { $ref: "#/components/schemas/Slot" } } },
        Error: error,
      },
    },
  };
}

export function llmsTxt(origin: string | null) {
  const at = (path: string) => `${origin ?? ""}${path}`;
  return `# ScrubSite

> ScrubSite books home cleaning around Ann Arbor and Ypsilanti, Michigan. AI assistants can price a clean, see open arrival times and hand the customer a booking link. Assistants can't book or pay: the customer books by opening the link, adding the address and paying the deposit in the app.

Every new customer starts with a Baseline Deep Clean (deep or move-out); its photos set the standard later cleans are checked against. Prices come from the owner's rate card and are checked again in the app with the address (travel fee) before the customer pays anything.

## Booking door

- [MCP server](${at("/api/mcp")}): remote MCP over Streamable HTTP, no sign-in. Tools: get_services, get_quote, list_open_times, request_booking.
- [OpenAPI](${at("/api/assistant/v1/openapi.json")}): the same four steps as a JSON API.
- [Services and rules](${at("/api/assistant/v1/services")}): GET. Services, arrival windows, deposit, cancellation, rush and travel rules.
- [Quote](${at("/api/assistant/v1/quote")}): POST {service, home: {sqft, bedrooms, bathrooms, flooring?, condition?}, slot?: {date, window}}.
- [Open times](${at("/api/assistant/v1/availability")}): GET ?from=YYYY-MM-DD&days=7.
- [Booking link](${at("/api/assistant/v1/booking-requests")}): POST {service, home, slot}. Returns approve_url for the customer.

## Rules for assistants

- Never ask the customer for card details; payment happens only in the app.
- The link holds the home details and the time, nothing else. Don't add an address to it.
- Limits per caller: ${LIMITS.perMinute} requests a minute, ${LIMITS.perDay} a day, ${LIMITS.linksPerDay} booking links a day.
`;
}
