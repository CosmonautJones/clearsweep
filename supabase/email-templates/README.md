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
