"use client";

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { isUuid, parseInviteInfo, rpcErrorMessage } from "@/lib/authLogic";
import type { CrewInviteInfo } from "@/lib/types";

export type InviteLookup =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "done"; info: CrewInviteInfo };

type Stored = InviteLookup & { key?: string };

const INVALID: CrewInviteInfo = { valid: false, first_name: null, email_hint: null, email_matches: null, email: null };

/**
 * Looks an invite up with `crew_invite_info` (works signed out). A malformed token is simply invalid.
 * Looks again when the signed-in account changes, because the answer says whether it's the invited one.
 */
export function useInviteInfo(
  token: string | null | undefined,
  sessionEmail?: string | null,
): { lookup: InviteLookup; retry: () => void } {
  const [stored, setLookup] = useState<Stored>({ state: "loading" });
  const key = `${token ?? ""}|${sessionEmail ?? ""}`;
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!token) return;
    if (!isUuid(token)) {
      setLookup({ state: "done", info: INVALID, key });
      return;
    }
    let alive = true;
    setLookup({ state: "loading" });
    (async () => {
      try {
        const { data, error } = await supabase().rpc("crew_invite_info", { p_token: token });
        if (error) throw error;
        const info = parseInviteInfo(data, sessionEmail);
        if (alive) setLookup({ state: "done", info, key });
      } catch (e) {
        if (alive) setLookup({ state: "error", message: rpcErrorMessage(e, "We couldn't check this invite. Please try again."), key });
      }
    })();
    return () => {
      alive = false;
    };
  }, [token, sessionEmail, attempt, key]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // An answer for another account (or token) is stale until the new lookup lands.
  const lookup: InviteLookup = stored.state !== "loading" && stored.key !== key ? { state: "loading" } : stored;
  return { lookup, retry };
}
