"use client";

import { useEffect } from "react";
import { useAuth } from "@/hooks/use-auth";

const POLL_INTERVAL_MS = 60_000;

/**
 * Headless background runner mounted in the dashboard shell.
 * While an agent/admin/owner has the CRM open on any page, checks once a
 * minute whether any scheduled WhatsApp broadcasts on their account have
 * reached `scheduled_at` and triggers `/api/whatsapp/broadcast/process-due`.
 * Server-side atomic delivery locks prevent duplicate sends across tabs/crons.
 */
export function ScheduledBroadcastRunner() {
  const { canSendMessages } = useAuth();

  useEffect(() => {
    if (!canSendMessages) return;

    const tick = () => {
      if (document.visibilityState === "hidden") return;
      void fetch("/api/whatsapp/broadcast/process-due", {
        method: "POST",
      }).catch(() => {});
    };

    tick();
    const timer = setInterval(tick, POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [canSendMessages]);

  return null;
}
