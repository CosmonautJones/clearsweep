# Booking by AI assistant (1.10.0)

Customers can ask their own AI assistant (ChatGPT, Claude, Gemini and the like) to set up a ScrubSite clean.
The assistant can price the clean, see open arrival windows and hand the customer a booking link. It can't
book, hold a time, take a card or charge a deposit. The customer books by opening the link, signing in,
checking what the assistant filled in, adding the address and paying the deposit in the app, as with any
other booking.

## The flow

1. **Price it.** The assistant sends the service (`deep`, `move_out` or `maintenance`), the home's size,
   bedrooms, bathrooms, floors and condition, and optionally a date and arrival window. The door prices it
   from the owner's rate card through the database, the same way the booking screen does. The travel fee
   isn't included because the door never learns the address; the app adds it once the customer enters it.
2. **Pick a time.** The door lists the four daily arrival windows (8–11 AM, 11 AM–2 PM, 2–5 PM, 5–8 PM,
   Michigan time) from today up to the owner's booking horizon, marking windows inside the rush period.
3. **Make the link.** The assistant asks for a booking link for one service, home and window. The answer
   is `status: "awaiting_customer"`, `booked: false`, the link (`approve_url`), the price and a short
   message the assistant can pass on. Nothing is stored or held.
4. **The customer books.** The link opens `/customer/book/assist/<code>`. Signed-out visitors go through
   sign-in or sign-up and come back to it. The booking screen opens with the home and time filled in and
   a note that the assistant filled it in. The customer checks it, adds the address and pays the deposit.

New customers always start with a Baseline Deep Clean. `deep` and `move_out` become the Baseline Deep Clean
for a new customer and a one-time clean for a returning one. `maintenance` is priced as the Baseline Deep
Clean a new customer books first; in the app it needs a plan, and the usual notice explains that.

## Two ways in

| Door | Where | For |
| --- | --- | --- |
| MCP server | `POST /api/mcp` | Assistants that connect to remote MCP servers. Tools: `get_services`, `get_quote`, `list_open_times`, `request_booking`. Streamable HTTP, JSON replies, no sessions, no sign-in. |
| JSON API | `/api/assistant/v1/…` | Everything else. `GET services`, `POST quote`, `GET availability?from=&days=`, `POST booking-requests`. Described in `GET /api/assistant/v1/openapi.json`. |
| Guide | `GET /llms.txt` | A plain-text page that tells an assistant what ScrubSite is and where the doors are. |

The MCP server answers the `initialize` handshake for protocol versions 2025-03-26, 2025-06-18 and
2025-11-25. A client that opens with the newer `server/discover` gets "method not found" and falls back to
`initialize`.

## What keeps it safe

- **No customer data.** The door's two database functions, `assistant_rules()` and `assistant_quote()`,
  are the only things it calls, with the public anon key. They read the rate card and return the price
  lines, total, deposit and policies. They never return addresses, hubs, distances, cleaner payouts or the
  business's share, and they don't touch any customer, job or payment row.
- **Nothing booked, nothing charged.** No endpoint writes anything. The deposit is paid only by the
  customer, in the app, through the normal checkout.
- **The link is not trusted.** It carries only the service, the home details and the time (no address,
  name, price or secret). The booking screen fills itself in from it and the server prices everything
  again at checkout. A changed or broken link fills in nothing it shouldn't and can't book anything.
- **Strict input.** Unknown fields are refused, so an assistant can't slip an address or a name in, and
  errors name the field without echoing what was sent.
- **Limits.** Per caller address: 30 requests a minute, 600 a day and 40 booking links a day, plus a
  site-wide daily cap (`ASSISTANT_DAILY_CAP`, default 20,000). The daily counts use the database's shared
  counter when the service key is set (live) and fall back to per-instance counts otherwise (the demo).
- **CORS is open** (`*`) because the door is public and holds no secrets; no cookies or sign-in are used.

## Setting it up

1. Apply `supabase/migrations/20261213000032_assistant_door.sql` (demo first, then live). Until it is
   applied, every door answers `503 not_ready` ("isn't switched on yet") instead of guessing a price.
   Deploy and migration can go in either order.
2. Make sure `APP_URL` (or Vercel's production URL) is set so booking links point at the right site. On live
   without either, the door refuses to make links rather than trust the request's own address.
3. Test: `tests/assistant-door.sql` (database, rolls back) and `npm test` (`src/lib/assistant/`,
   `src/app/api/mcp/route.test.ts`).

## Not done yet

- No real crew capacity: an open window is one the customer can ask for, the same as on the booking screen.
- No listing in an assistant app store or MCP registry. Sharing the MCP address (`https://<site>/api/mcp`)
  is enough for assistants that accept a custom connector.
- Prices are still the placeholder rate card until the real rates are set.
