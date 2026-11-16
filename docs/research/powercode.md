# Powercode vs. WebCom ISP Billing System — fact sheet

**Scope:** powercode.com, wiki.powercode.com (144 public pages), Master License Agreement (MLA). **Accessed:** 15 Nov 2026. "Not listed" = not found there, not proof of absence.

**1. Identity.** Bertram Communications, LLC DBA Powercode; Random Lake, Wisconsin, US; founded 2002; claims "2,700+ ISPs". Renamed 1 Jul 2026: **Command** (BSS/OSS), **Link** (edge DHCP/monitoring, replacing VMU/BMU), **Atlas** (outside plant, in development) (powercode.com/command, /link, /eol).

**2. Positioning.** Established WISP/fiber/tier-2–3 operators with in-house ops staff; per-subscriber licence; self-hosted. *Observation:* assumes a US billing and support context, not prepaid hotspot or mobile money.

**3. Deployment.** On-prem on customer hardware, or datacenter/colo/customer cloud. Ubuntu 22.04 (Virtual BMU) or CentOS 7 for v19+. Needs daily outbound access to Powercode licence servers; MLA §5.1.2: "If the Licensed Software is unable to connect … access … will be suspended."

**4. MikroTik / RouterOS.** API integration; account needs "administrator access" and API enabled. Documented actions: DHCP server/network/leases/options, simple queues for rate limits, filter and NAT rules, address lists, redirect of delinquent/contract customers; status change toggles the delinquent list, service change updates queue limits (wiki: bmu/mikrotik). Also needs a Virtual BMU server for SNMP. No hotspot server, portal, voucher or User Manager automation documented. Vendor warns behavior after activation is not guaranteed — back up first.

**5. Link.** DHCPv4, DHCPv6 PD, ICMP/SNMP probes, lease events to Command. Does **not** rate-limit or redirect delinquent users; shaping stays with MikroTik or a third-party shaper (wiki: bmu/link-bmu; swiftfox.net). BMU/VMU: no new installs from 1 Jul 2026, updates stop, end-of-support "TBA" (powercode.com/eol).

**6. PPPoE / RADIUS.** External FreeRADIUS on MySQL, operator-run; Powercode pushes reply attributes, user groups, status-based attributes (wiki: network/mysql-freeradius). No CoA/disconnect, PPPoE provisioning or PPP secret management documented.

**7. M-Pesa / Daraja.** **Not listed.** No M-Pesa, Daraja, STK Push, PayBill or C2B reference in the 144 wiki pages or product pages. Documented processors: Stripe V2, ACH, eCheck (wiki: billing-2/billing-options). Any M-Pesa flow needs custom work on the REST API.

**8. Billing.** Recurring invoicing, autopay, card retries, late fees, cut-off days, payment plans, QuickBooks, tax zones × tax types. Proration documented only for first pre-install → active (wiki: billing-2/billing-options, items/taxes). Dunning: delinquent status, Twilio pre-delinquent SMS, "X Days After Delinquency" emails. Currency: one "Currency Symbol" setting (default "$"); **no multi-currency or FX listed**.

**9. Multi-tenant / MSP.** "Multibranding" adds portal URLs, logos, branded emails, but not additional payment gateways, terminal IDs or merchant IDs, and no auto-differentiated reporting (wiki: config/multibranding). MLA §3.1(ix) bars operating "a service bureau … for the benefit of third parties".

**10. CPE / TR-069 / ACS.** **Not listed.** No TR-069, CWMP, ACS or GenieACS documentation. Equipment features: inventory, auto parent/child, DHCP log, NETCONF switches, cnMaestro/Unimus/ReadyNet/Tarana integrations.

**11. Pricing (as of 15 Nov 2026).** **No public price list**; /pricing, /features/billing, /setup and /docs/mla.html return 404. MLA §5.1.2 basis: monthly in advance = *Monthly Cost Per Subscriber* × *highest daily total of Billable Accounts last month*; invoiced on the 1st, due 10:00 CST on the 10th, else suspension; 1.5%/month interest. Link Advanced is a "contact sales" add-on; implementation and training are billed per Service Order. Third-party 2019 figures ($1.40/subscriber at 250 → $0.63 at 25,000) are **unverified, not current**.

**12. Support / SLA / training.** MLA §6.2: up to **four hours per month** included, only while not delinquent. Phone support Mon–Fri 09:00–17:00 **CST**; after-hours at quarter-hour rates, one-hour minimum. Excludes BMU, OSPF, DHCP relay, routing config. Customer keeps backups, installs updates within 60 days. **No uptime SLA found.** Training is paid professional services. LinkedIn: "No up front costs, no setup fees."

**13. Strengths.** (1) MikroTik integration documented at action level, with a blunt backup warning. (2) Billing depth described operationally, not just marketed. (3) Self-hosted data plus REST API and operator-run FreeRADIUS leave integration room.

**14. Limitations for a Kenyan MikroTik operator.** (1) No documented M-Pesa collection or payment-to-reactivation path. (2) No documented prepaid/hotspot product: no captive portal, vouchers or time/data packages, only a "Hotspot" licence class "charged daily". (3) One currency symbol, no FX, while licences bill in USD. (4) A missed payment or failed licence check-in can suspend the platform. (5) Link drops shaping and delinquent redirect; support is US Central, 4 h/month. (6) No TR-069/ACS; MLA §3.1(ix) restricts serving third parties.

**15. Claims to avoid.** "Powercode cannot do M-Pesa / TR-069 / hotspot" — say "not documented". Don't quote $1.40 as current. Don't call it Windows-only (it is Linux). Don't say it has no API. Don't claim a fixed setup fee or published SLA.

## Sources (accessed 15 Nov 2026)
- powercode.com/ · /command · /link · /eol · /contact
- wiki.powercode.com/ — bmu/mikrotik, bmu/link-bmu, network/mysql-freeradius, items/taxes, config/multibranding, billing-2/billing-options, config/billing, documentation/rest-api, accounts/system-emails, third-party-integrations/twilio-pre-delinquent-sms, centos-server/installing-centos
- MLA (live links 404): web.archive.org/web/20260513221131/https://powercode.com/docs/mla.html
- swiftfox.net/compare/powercode · iterativebilling.com/blog/best-isp-billing-system · linkedin.com/company/powercode
