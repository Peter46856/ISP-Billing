# Platform billing notifications

Platform billing already creates `DUE_SOON`, `GRACE`, and `OVERDUE` records for unpaid ISP software invoices. This feature turns those records into a tenant-scoped notification outbox.

## Safe delivery model

1. The Super Admin adds approved notification contacts for each ISP.
2. The platform billing worker records dunning stages and queues one message for each active contact and stage.
3. The notification worker delivers only SMS messages after Africa's Talking SMS is explicitly configured and activated.
4. WhatsApp and email contacts remain queued; they are never silently rerouted to another channel.

Destinations are masked in every management screen. API keys are encrypted at rest. An Africa's Talking acceptance is recorded as `SENT`; carrier delivery reporting is not yet implemented, so it must not be treated as handset delivery proof.

## Configure Africa's Talking SMS

1. Create an Africa's Talking application and generate its API key.
2. Register an approved sender ID for production SMS. Use the sandbox environment first.
3. Sign in at `/platform/`, open **Notifications**, then select **Configure Africa's Talking SMS**.
4. Save the username, API key, sender ID and environment. Keep delivery disabled until a sandbox test is ready.
5. Add an SMS notification contact for a test ISP.
6. Run the two workers in separate terminals:

```powershell
npm run worker:platform
npm run worker:notifications
```

The first worker creates invoice/dunning work; the second submits queued SMS. Do not use production credentials until you have verified sender approval, recipient consent, and message cost with your Africa's Talking account.

## Current scope

Implemented: controlled contact management, due-stage queueing, masked audit records, Africa's Talking SMS submission and provider acceptance reference.

Not implemented: delivery-report callbacks, reply/opt-out handling, WhatsApp Cloud API templates, email delivery, campaign/bulk messaging, or subscriber marketing messages.
