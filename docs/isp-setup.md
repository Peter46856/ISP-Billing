# ISP administration setup

Sign in at `/admin/` using the credentials chosen from the ISP invitation. Each ISP saves its own configuration.

1. Open **Routers & network**, choose **Add router**, and enter the RouterOS v7 REST HTTPS host, port and credentials. The certificate must be trusted by the billing server. **Test connection** reads the router identity; registration alone does not prove connectivity.
2. Select **Use for Hotspot** for the ISP default. Multiple routers may be registered for PPPoE; current Hotspot processing uses one default per ISP. RADIUS binding requires a separately configured FreeRADIUS bridge and RouterOS setup.
3. Create the ISP's **Hotspot voucher packages** (price, minutes/hours, optional data cap) and **PPPoE subscription plans** (price, days/months) under **Plans** before downloading the setup script. The two types are stored in `pricing_plans` with `plan_type`, cannot be mixed on a service or in the public portal, and share one immutable financial ledger.
4. Download **Setup script** from the router row to get a generated, plan-aware RouterOS file. Review it, replace its API password/source/portal placeholders, and import it before connecting services. It creates the API group/user, TLS certificate, `/ppp profile` for PPPoE plans, `/ip hotspot user profile` for Hotspot packages, restricted renewal profile/address list/firewall, and walled-garden entries. It does not contain the saved router password and does not configure the PPPoE server, pools or routing.
5. Open **Payment settings → M-Pesa Daraja → Configure**. Save this ISP consumer key, secret, shortcode, STK passkey, environment and public HTTPS callback URL `/webhooks/<isp-slug>/mpesa`. Use **Check OAuth credentials** to check token access without initiating a payment. Blank saved password fields retain existing encrypted secrets. Enable/disable controls affect future payments.
6. The `AIRTEL_MONEY` configuration is the existing generic aggregator adapter. It is not a complete native Airtel integration; confirm the provider implements the adapter contract before enabling it.
7. Add a subscriber and service with a plan of the matching type. Under **Subscribers → Open → Manage service**, configure a draft PPPoE service with a router, subscriber credentials and an existing RouterOS PPP profile matching the plan rate. Queue activation or suspension and refresh to inspect provisioning jobs. Queuing is not completion.
8. Ensure the required workers are running. Local startup disables embedded workers. Saving settings does not launch workers, make payments, migrate sessions or configure RouterOS automatically.

Settings edits and manual tests are audited. Gateway secrets are encrypted and omitted from responses. Router destination changes are blocked once linked to service configurations; register another router for a migration.

Hardware provisioning and live gateway transactions require separate deployment verification. No lab router was available for hardware verification.


Permanent PayBill accounts, subscriber renewal, and opt-in PPPoE billing policies are described in [subscriber renewal](subscriber-renewal.md). Configure provider callbacks and restricted router networking before enabling them.
