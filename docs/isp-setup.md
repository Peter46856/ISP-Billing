# ISP administration setup

Sign in at `/admin/` using the credentials chosen from the ISP invitation. Each ISP saves its own configuration.

1. Open **Routers & network**, choose **Add router**, and enter the RouterOS v7 REST HTTPS host, port and credentials. The certificate must be trusted by the billing server. **Test connection** reads the router identity; registration alone does not prove connectivity.
2. Select **Use for Hotspot** for the ISP default. Multiple routers may be registered for PPPoE; current Hotspot processing uses one default per ISP. RADIUS binding requires a separately configured FreeRADIUS bridge and RouterOS setup.
3. Open **Payment settings → M-Pesa Daraja → Configure**. Save this ISP consumer key, secret, shortcode, STK passkey, environment and public HTTPS callback URL `/webhooks/<isp-slug>/mpesa`. Use **Check OAuth credentials** to check token access without initiating a payment. Blank saved password fields retain existing encrypted secrets. Enable/disable controls affect future payments.
4. The `AIRTEL_MONEY` configuration is the existing generic aggregator adapter. It is not a complete native Airtel integration; confirm the provider implements the adapter contract before enabling it.
5. Add a service plan, subscriber and service. Under **Subscribers → Open → Manage service**, configure a draft PPPoE service with a router, subscriber credentials and an existing RouterOS PPP profile matching the plan rate. Queue activation or suspension and refresh to inspect provisioning jobs. Queuing is not completion.
6. Ensure the required workers are running. Local startup disables embedded workers. Saving settings does not launch workers, make payments, migrate sessions or configure RouterOS automatically.

Settings edits and manual tests are audited. Gateway secrets are encrypted and omitted from responses. Router destination changes are blocked once linked to service configurations; register another router for a migration.

Hardware provisioning and live gateway transactions require separate deployment verification. No lab router was available for hardware verification.


Permanent PayBill accounts, subscriber renewal, and opt-in PPPoE billing policies are described in [subscriber renewal](subscriber-renewal.md). Configure provider callbacks and restricted router networking before enabling them.
