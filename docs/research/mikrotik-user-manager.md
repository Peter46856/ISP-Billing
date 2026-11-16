# MikroTik User Manager vs. WebCom ISP Billing System — fact sheet

**Scope:** MikroTik RouterOS manual (manual.mikrotik.com) and the RouterOS package list. **Accessed:** 16 Nov 2026. "Not listed" = not found in the pages reviewed; not proof of absence.

**1. Identity.** User Manager is MikroTik's RADIUS server implementation, shipped as a RouterOS package. Docs: "a RADIUS server implementation in RouterOS which provides centralized user authentication and authorization to a certain service".

**2. Deployment.** Runs on RouterOS hardware, CHR or virtual instances. There is no vendor-hosted SaaS and no separate console outside RouterOS. Available "on all architectures except SMIPS", with a warning about limited flash space.

**3. Cost.** No separate licence fee is documented beyond the RouterOS licence. The manual states User Manager is "limited by the RouterOS license level" and that "the number of active sessions will be limited, including multiple connections per user".

**4. Protocols.** PAP, CHAP, MS-CHAP, MS-CHAPv2, EAP-TLS, EAP-TTLS and EAP-PEAP. RFC 2865 / RFC 3579 compliant; CoA on port 3799 (configurable); RadSec or UDP transport to NAS clients.

**5. Services it can authenticate.** The manual names DHCP, Dot1x, Hotspot, IPsec, PPP and Wireless. For hotspot it is the RADIUS backend the router consults; RADIUS is only consulted when no local user matches.

**6. What operators get.** A user database, user groups, profiles, custom RADIUS attributes, per-user statistics, a web interface where "each user can see their account statistics and manage available profiles", and optional purchase of data plans.

**7. Payments.** The only payment gateway documented for self-service plan purchase is **PayPal** (User Manager has `paypal-allow` and `paypal-use-sandbox` settings). No M-Pesa, card acquiring or bank-transfer workflow is documented.

**8. Invoicing and accounting.** No invoice generation, tax handling, proration, dunning, credit notes, receipt allocation, reconciliation or financial audit trail is documented in the User Manager manual. The web interface exposes user/session data, not a finance ledger.

**9. Hotspot / vouchers.** MikroTik Hotspot is a separate RouterOS feature (`/ip/hotspot`) with user profiles and a captive portal; User Manager supplies AAA. No voucher resale, cash-reconciliation or stock-control workflow is documented for User Manager.

**10. Multi-tenant.** No tenant isolation: one RouterOS device holds one User Manager database. Running several ISPs means running several routers or a shared database with no tenancy boundary. No central multi-ISP dashboard is documented.

**11. CPE / TR-069.** Not supported. User Manager is RADIUS; RouterOS has no ACS for TR-069 CPE management.

**12. Reporting.** Custom reports are mentioned as a capability ("Customized reports can be generated to ease processing by the billing department"). No revenue, tax or reconciliation report set is documented.

**13. Support.** Community and documentation support from MikroTik; no commercial SLA, onboarding or migration service for User Manager is documented.

**14. Strengths.** (1) No extra licence cost if the router licence already covers the session count. (2) Standards-based RADIUS with EAP support and CoA. (3) Local authentication that keeps working when the WAN is down. (4) Very small operational footprint: one package on hardware the operator already owns.

**15. Limitations.** (1) No invoices, tax, proration, dunning or receipts — money handling stays manual. (2) PayPal is the only documented self-service payment method; no M-Pesa. (3) Session counts are capped by RouterOS licence level. (4) No tenant isolation, so it cannot serve several ISPs from one database. (5) No CPE/TR-069 management. (6) No audit trail for financial changes.

**16. Claims to avoid.** "MikroTik User Manager cannot sell plans" (it can, via PayPal); "unlimited users" (licence-capped sessions); "free forever" (RouterOS licence level still applies); "supports M-Pesa" (not documented); "has no reporting" (custom reports are mentioned — say no finance/invoice reporting).

## Sources (all accessed 16 Nov 2026)
- https://manual.mikrotik.com/docs/authentication-authorization-accounting/user-manager (overview, auth methods, licence session limits, PayPal, CoA 3799, web interface, reports)
- https://manual.mikrotik.com/docs/authentication-authorization-accounting/radius (RADIUS client behaviour, default ports, RadSec)
- https://manual.mikrotik.com/docs/cli-reference/user-manager (package name, PayPal settings, ports, RadSec)
- https://manual.mikrotik.com/docs/authentication-authorization-accounting/hotspot-captive-portal (hotspot captive portal)
- https://help.mikrotik.com/docs/spaces/ROS/pages/328146/User+Manager (RouterOS package list: "user-manager — MikroTik's RADIUS server")
