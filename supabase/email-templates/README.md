# Account email templates

Paste each file into Supabase: Authentication > Emails > Templates. They use only tables and inline
styles so they render the same in Gmail, Outlook and Apple Mail, and they load no images.

| Template in Supabase | File | Subject |
| --- | --- | --- |
| Confirm signup | confirm-signup.html | Confirm your email for ClearSweep |
| Reset password | reset-password.html | Reset your ClearSweep password |
| Change email address | change-email.html | Confirm your new ClearSweep email |

The sender still reads "Supabase Auth" until custom SMTP (Resend plus a verified domain) is set under
Authentication > Emails > SMTP settings; set the sender name there to "ClearSweep".

## Crew invite (sent by the app, not by Supabase)

`crew-invite.html` is a preview of the email `POST /api/invites/send` sends when the owner invites a
cleaner. Do not paste it into Supabase: the app renders it itself (`src/lib/server/inviteEmail.ts`,
and a unit test keeps this file identical to that output). Subject: "You're invited to join the
BrightClean crew on ClearSweep". It is sent through SMTP when `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
`SMTP_PASS` and `EMAIL_FROM` are set, otherwise through Resend when `RESEND_API_KEY` is set (sender
`EMAIL_FROM`, else `NOTIFY_FROM_EMAIL`). With neither, no email is sent and the Crew screen says so
and shows the link to share by hand. Links are built on `APP_URL`.
