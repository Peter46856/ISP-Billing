# VISP (visp.net) vs. WebCom ISP Billing System — fact sheet

**Scope:** visp.net marketing and help-documentation pages. **Accessed:** 16 Nov 2026. "Not listed" = not found in the pages reviewed; not proof of absence.

**1. Identity.** Visp.net, Inc. Calls itself "The Ultimate ISP Billing Solution" and "The Ultimate WISP Billing Solution". US contact details: +1 541-955-6900, success@visp.net.

**2. Positioning.** WISP billing plus network control: HyperRADIUS authentication, activation servers for point-to-point/point-to-multipoint and Wi-Fi at "RV parks, campgrounds or marinas", payment enforcement, subscriber self-service.

**3. Deployment.** Vendor-hosted ("Fully managed-hosted Radius", "No Proprietary Hardware"). No self-hosted option listed on the pricing page.

**4. Pricing (16 Nov 2026).** Per subscriber per month: **$1.30** for 0–3,000 subscribers, **$1.10** for 3,001–8,000, **$0.80** for 8,001+. **$250 minimum** billing includes the first 192 subscribers. **$500 setup/onboarding deposit**, which becomes credits after 30 days and is refundable within the first 30 days. "30-Day 100% Money-Back Guarantee".

**5. What the price includes (vendor list).** Complete ISP billing and automation; subscriber self-help portal; fully managed hosted RADIUS; "Integrated Hotspot Solution"; "100% Uptime-Guaranteed"; no proprietary hardware. Support: personal setup and training, network setup assistance, unlimited billing/automation coaching.

**6. MikroTik hotspot.** Documented step by step: reset/upgrade RouterOS, hotspot wizard, server profile with RADIUS accounting and NAS port type 19, MAC/HTTP-CHAP/HTTP-PAP logins, walled-garden entries for `vportal.visp.net`, `wlogin.userservices.net` and `secure.nmi.com`, and generation of a custom `login.html` uploaded to the router.

**7. MikroTik PPPoE.** Documented: IP pools, PPPoE server with PAP/CHAP, RADIUS authentication and accounting, firewall/redirect rules for suspended subscribers, queue types.

**8. RADIUS.** HyperRADIUS is vendor-hosted. The public guide publishes fixed server addresses and ports **1645/1646** (not the IANA default 1812/1813) plus a realm per ISP. Smart Session uses CoA on port **3799** for on-the-fly disconnects and speed changes, and is "only compatible with Hotspot and PPPoE authentication methods".

**9. M-Pesa.** Not listed. The payment references found are card-gateway oriented (the hotspot walled garden allows `secure.nmi.com`). No Safaricom, Daraja or mobile-money page appears in the help centre or pricing page.

**10. Tax.** Avalara integration is marketed for tax compliance.

**11. Billing features.** Automated billing and invoicing, payment enforcement (suspension/reactivation), subscriber self-management, location IDs to restrict which packages appear at which site, online signup, communication via email/SMS/Facebook.

**12. Network monitoring.** Integrations with Preseem and Saisei are listed.

**13. TR-069/ACS.** Not listed on the pricing page; no ACS add-on or line item appears among the included services.

**14. Strengths.** (1) Explicit MikroTik hotspot and PPPoE runbooks, including walled-garden domains and a generated `login.html`. (2) Hosted RADIUS with CoA-based live changes. (3) Published per-subscriber bands, minimum and setup deposit. (4) Hotspot listed as included rather than a separate product.

**15. Limitations.** (1) USD per-subscriber pricing with a $250 floor and $500 onboarding deposit. (2) No M-Pesa or African mobile-money path documented. (3) Vendor-hosted only; no on-premise option listed. (4) Fixed RADIUS endpoints/ports published in a help article, with secrets issued by the vendor's success team. (5) US business hours not published on the pricing page; "100% uptime guarantee" is a marketing claim, not a published SLA document.

**16. Claims to avoid.** "VISP cannot do M-Pesa" (say "not listed"); "VISP is US-only" (pricing is USD and support is US-based, availability is not stated); "VISP has no hotspot support" (it is listed and documented); "100% uptime SLA" (the page says guarantee, not SLA terms).

## Sources (all accessed 16 Nov 2026)
- https://visp.net/ (navigation, positioning, contact details)
- https://visp.net/pricing/ (bands, $250 minimum, $500 onboarding deposit, included services, uptime claim)
- https://visp.net/help_documentation/mikrotik-hotspot-configuration (hotspot runbook, walled garden, login.html)
- https://visp.net/help_documentation/pppoe-configuration (PPPoE runbook, suspended-subscriber redirect)
- https://visp.net/help_documentation/radius-configuration (RADIUS addresses, ports 1645/1646)
- https://visp.net/help_documentation/set-up-smartsession-authentication (CoA 3799, Hotspot/PPPoE only)
- https://visp.net/help_documentation/location-id (location-scoped packages)
- https://visp.net/integrate-avalara/
- https://visp.net/hyper-radius/
