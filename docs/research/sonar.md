# Sonar vs. WebCom ISP Billing System — fact sheet

**Scope:** sonar.software + docs.sonar.expert (Sonar's own documentation). **Accessed:** 15 Nov 2026. "Not listed" = not found after searching both sources; not proof of absence.

**1. Identity.** Vendor claim: "unified operations platform built exclusively for Internet Service Providers since 2015". © 2026, SOC 2 Type II, "385+ broadband providers … across the US and Canada".

**2. Positioning.** Tier 2 and Tier 3 ISPs, "5,000 to 75,000 subscriber range", fiber/WISP/cable/MDU/VoIP; 40+ M&A transitions in 18 months. *Interpretation:* the published ICP starts above a typical Kenyan hotspot operator.

**3. Deployment.** Vendor-hosted SaaS only. SLA: hosted in Sonar's facilities, weekly full and daily incremental backups plus streaming offsite copies, 99.99% monthly availability with per-minute credits. The customer portal is installed separately by the operator. No self-hosted core or offline mode listed.

**4. MikroTik hotspot.** Not listed. No captive portal, voucher, prepaid time/data package or hotspot-user article in the docs. The nearest mechanism is delinquency control: drop traffic, or HTTP-redirect to the customer portal — docs say redirect works "only … on HTTP traffic, not HTTPS" and is "not a recommended access control method".

**5. RouterOS.** Supported "only … for RouterOS firmware from MikroTik's Long-term release tree". Two integrations: an inline device (api-ssl, address lists pushed from Sonar, queue trees/PCQ for speed, address-list drop/redirect) and a Sonar-controlled DHCP server (static reservations from IPAM, checked every 5 minutes).

**6. PPPoE/RADIUS.** Vendor claim: FreeRADIUS integrated, RADIUS groups for policy, reply attributes for speed. Docs: the operator builds FreeRADIUS 3 on Ubuntu 24.04 via "FreeRADIUS Genie", MySQL, CoA on 3799, MikroTik PPP/PPPoE. RADIUS is operator-run, not Sonar-hosted.

**7. M-Pesa/Daraja.** Not listed. Neither site publishes M-Pesa, Daraja or any African mobile-money gateway. Processor list: Authorize.net (deprecated), Bambora, BluePay, CardConnect (deprecated), PayGate, ProPay, Stripe (deprecated), sonarPay. sonarPay is "payment processing for the U.S. and Canada". PayPal is one-time only; GoCardless needs the portal.

**8. Billing.** Recurring invoicing, taxes, multi-jurisdiction compliance, contracts, VoIP. Proration documented in depth: six toggles (services, quantity, status change, delinquency change, billing-day change, rounding) with formulas. Also multi-month billing, delinquency thresholds, auto-pay retry counts, batch payments, deposit slips, reversals vs refunds. Currency is one instance-level setting and "no currency conversion is performed within Sonar"; 135 currencies added in v2; bilingual EN/FR invoices.

**9. Multi-tenant.** Multiple companies per instance documented for M&A, flanker brands, separating payments. Not documented as isolated per-tenant hosting for resale.

**10. CPE/TR-069.** Not listed. TR-069 appears once, in passing ("other options … like TR-069 and IPFIX"). Polling is SNMP + ICMP. No ACS.

**11. Pricing (15 Nov 2026).** $500/month floor with contract; $1.25 per active subscriber (1–5,000), $1.00 (5,001–10,000), $0.75 (10,001–50,000), custom above 50,000; annual contract. "Estimate only – final quote includes premium features and integrations." sonarPay and DataConnect are premium. Implementation fee: not listed.

**12. Support/SLA.** 99.99% availability, credits on request. Mon–Fri 09:00–19:00 ET; after-hours $250/hr, one-hour minimum. Targets: production down 1 hour, normal request 1 business day, feature request 1 week. Docs, release notes, videos, Sonar Academy, Sonar Casts. Third-party products excluded.

**13. Strengths.** (1) MikroTik/PPPoE docs are specific and current: firmware caveats, api-ssl, queue structure, FreeRADIUS build-out, a known first-validation false negative. (2) Billing depth is documented operationally, not just marketed. (3) Price list, SLA targets and status page are published and checkable.

**14. Limitations.** (1) No documented M-Pesa collection; every M-Pesa payment is manual entry or custom API work, with no documented payment-to-reconnection path. (2) No documented prepaid/hotspot product; the only redirect is HTTP-only and labelled not recommended. (3) USD per-subscriber pricing, annual contract, $500 floor; total cost is quote-only. (4) RouterOS long-term tree only. (5) Single instance currency, no FX conversion — awkward when invoicing in KES.

**15. Claims to avoid.** "Sonar cannot do M-Pesa" (say "not documented"); "$1.75/subscriber", "required implementation retainer", "3–6 months to implement" (competitor page, unverified); "US-only" (pricing and cases are US/Canada; worldwide availability unstated); "no hotspot support" (absence of docs, not a vendor statement); "multi-tenant MSP platform".

## Sources (all accessed 15 Nov 2026)
- https://sonar.software/about-sonar
- https://sonar.software/pricing
- https://sonar.software/platform/billing
- https://sonar.software/platform/network
- https://sonar.software/legal/sla (page last updated 1 Apr 2026)
- https://sonar.software/sonarpay
- https://docs.sonar.expert/networking/mikro-tik-integration-with-sonar
- https://docs.sonar.expert/networking/setting-up-a-sonar-controlled-mikro-tik-dhcp-server
- https://docs.sonar.expert/networking/mikro-tik-controlling-access
- https://docs.sonar.expert/networking/free-radius-3-build-out-integration
- https://docs.sonar.expert/billing/how-sonar-prorates-billing
- https://docs.sonar.expert/billing/billing-parameters
- https://docs.sonar.expert/billing/setting-up-bank-account-credit-card-processors
- https://docs.sonar.expert/system/system-settings-overview
- https://docs.sonar.expert/purchase-orders/purchase-orders-overview-and-usage
