/** The columns of `notifications` the dispatcher reads. */
export interface NotificationRow {
  id: string;
  user_id: string;
  job_id: string | null;
  kind: string;
  title: string;
  body: string;
  channels: string[] | null;
  created_at: string;
}

export interface RecipientPrefs {
  notify_push?: boolean | null;
  notify_email?: boolean | null;
}

/** Which delivery providers are configured on this server. */
export interface ChannelConfig {
  push: boolean;
  email: boolean;
}

export interface ChannelChoice {
  push: boolean;
  email: boolean;
}

/**
 * Channels to attempt for one notification: the row must list the channel, the recipient must
 * not have turned it off (missing preference = on, the column default), and the provider must be
 * configured. A missing profile gets nothing.
 */
export function selectChannels(
  notification: Pick<NotificationRow, "channels">,
  profile: RecipientPrefs | null | undefined,
  config: ChannelConfig,
): ChannelChoice {
  if (!profile) return { push: false, email: false };
  const listed = Array.isArray(notification.channels) ? notification.channels : [];
  return {
    push: config.push && listed.includes("push") && profile.notify_push !== false,
    email: config.email && listed.includes("email") && profile.notify_email !== false,
  };
}

/** Demo accounts live on a domain that doesn't exist; never email them. */
export function isDemoAddress(email: string | null | undefined): boolean {
  return !!email && /@clearsweep\.demo\s*$/i.test(email);
}

/** Loose sanity check before handing an address to the email provider. */
export function isDeliverableAddress(email: string | null | undefined): email is string {
  return !!email && email.length <= 254 && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email) && !isDemoAddress(email);
}
