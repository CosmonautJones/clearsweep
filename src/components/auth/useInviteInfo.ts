"use client";

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { isUuid, rpcErrorMessage } from "@/lib/authLogic";
import type { CrewInviteInfo } from "@/lib/types";

export type InviteLookup =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "done"; info: CrewInviteInfo };

const INVALID: CrewInviteInfo = { email: null, full_name: null, valid: false };

/** Looks an invite up with `crew_invite_info` (works signed out). A malformed token is simply invalid. */
export function useInviteInfo(token: string | null | undefined): { lookup: InviteLookup; retry: () => void } {
  const [lookup, setLookup] = useState<InviteLookup>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!token) return;
    if (!isUuid(token)) {
      setLookup({ state: "done", info: INVALID });
      return;
    }
    let alive = true;
    setLookup({ state: "loading" });
    (async () => {
      try {
        const { data, error } = await supabase().rpc("crew_invite_info", { p_token: token });
        if (error) throw error;
        const d = (data ?? {}) as Partial<CrewInviteInfo>;
        const info: CrewInviteInfo = {
          email: typeof d.email === "string" ? d.email : null,
          full_name: typeof d.full_name === "string" && d.full_name.trim() ? d.full_name : null,
          valid: d.valid === true && typeof d.email === "string",
        };
        if (alive) setLookup({ state: "done", info });
      } catch (e) {
        if (alive) setLookup({ state: "error", message: rpcErrorMessage(e, "We couldn't check this invite. Please try again.") });
      }
    })();
    return () => {
      alive = false;
    };
  }, [token, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { lookup, retry };
}
