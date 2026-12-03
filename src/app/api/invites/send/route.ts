import { inviteEmailStatus, sendInviteEmail } from "@/lib/server/inviteSend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET → `{configured}`: whether this server emails crew invites. */
export function GET(request: Request) {
  return inviteEmailStatus(request);
}

/** POST `{invite_id}` → emails the owner's crew invite. See `sendInviteEmail` for the checks. */
export function POST(request: Request) {
  return sendInviteEmail(request);
}
