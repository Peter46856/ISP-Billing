# Splynx vs. WebCom ISP Billing System — fact sheet

**Scope:** splynx.com and the Splynx knowledge base / payment-system docs. **Accessed:** 16 Nov 2026. "Not listed" = not found in the pages reviewed; not proof of absence.

**1. Identity.** Splynx s.r.o. ("Splynx ISP Framework"). Positioning: "ISP Billing and Network Management System". Site announces "Splynx v.6.0: Run. Build. Scale." Claims "over 1000 ISPs".

**2. Positioning.** Fixed wireless, fibre, hotspot and WISP operators across Europe, Africa, Australia and the Americas. The site publishes region pages (South Africa, US, UK, Australia/NZ) and a Kenyan customer testimonial (VSquared Networks).

**3. Deployment.** "Cloud-based server installation is Splynx's default"; on-premise is possible and "the same hosting fee applies". No offline mode listed.

**4. Licensing unit.** A customer counts as one active subscriber when they hold 1–4 active services; 5–8 services counts as an additional subscriber, and every further 4 services counts again. "New", "Blocked" and "Inactive" customers are not counted.

**5. Pricing (16 Nov 2026).** Entry plan: **$255/month** = $220 licence (up to 400 subscribers) + $35 maintenance. Licence bands: first 1,000 active subscribers $0.55 each, 1,001–5,000 $0.44, 5,001–10,000 $0.33, above 10,000 $0.165. Maintenance: $35 to 400 subscribers, $70 to 1,900, $140 to 4,900, $200 to 19,900, $650 to 39,900, $1,000 above. Yearly payment takes 10% off the licence. Licences are sold in intervals of 100.

**6. What the licence includes.** Billing and payments, CRM, ticketing, scheduling and field service, inventory, network management with IPv4/IPv6 IPAM, maps, monitoring, customer portal, API, and customer/field/support mobile apps. Paid add-ons: accounting integrations, Huawei OLT GPON, ACS (TR-069) and Whalebone Peacemaker.

**7. TR-069/ACS.** Sold separately: **$100/month per 1,000 devices**, rising to $1,000/month for 10,000 devices. Not part of the base licence.

**8. M-Pesa.** **Safaricom M-PESA add-on.** Docs: "Splynx supports only the Paybill option as the payment option and does not support a Till Number." Uses the Daraja C2B API. Per-partner credentials let one instance route different Paybills to different partner M-PESA accounts. Portal payment uses the "Lipa Na Mpesa Online Passkey"; the customer confirms on their phone. A "Convert received funds to USD" toggle exists for instances that keep accounts in USD.

**9. Hotspot.** Not a Splynx module in the current navigation: the "Wi-Fi Hotspot" product link goes to **powerlynx.app**, Splynx's separate hotspot platform. The Splynx licence FAQ lists no hotspot module. Treat hotspot as a second product with its own pricing.

**10. Payments other than M-Pesa.** Documented gateways include Authorize.net, Braintree, GoCardless, IPpay, Moneris, PayEx, PayFast, Paymentus, PayPal, Paystack, Remita, Netcash, Stripe, Windcave and Worldpay (Payrix).

**11. Currency.** One currency per instance in practice: the M-Pesa add-on offers conversion into USD "if you use USD currency in Splynx". No multi-currency invoicing is documented on the pricing page.

**12. Support.** Included: Mon–Fri 04:00–22:00 and Sat–Sun 08:00–17:00 Central European Time, up to 2 tickets/day, plus 2 hours of configuration help. Paid engineering: **$70/hour**, sold in 2, 5 or 10 hour packages. No uptime SLA figure found on the pricing page.

**13. Strengths.** (1) Published, banded price list with a working calculator — the cost is checkable before a call. (2) M-Pesa is a first-class add-on with per-partner credentials and a portal payment path. (3) Broad licensed feature set including IPAM and mobile apps. (4) On-premise option at the same hosting fee.

**14. Limitations.** (1) Cost scales in USD with active subscribers and a maintenance band on top. (2) M-Pesa is Paybill only; Till numbers are explicitly unsupported. (3) Hotspot sits in a separate product (Powerlynx). (4) TR-069/ACS is a paid add-on priced per 1,000 devices. (5) Support is ticket-based and time-zone limited, with paid engineering beyond the included hours.

**15. Claims to avoid.** "Splynx has no M-Pesa" (it does, Paybill only); "Splynx supports Till numbers"; "Splynx supports STK Push" (docs describe portal payment with phone confirmation, not the term); "$255 is the price" (that is the entry band); "hotspot is included" (separate Powerlynx product); "$0.55 per subscriber flat" (banded).

## Sources (all accessed 16 Nov 2026)
- https://splynx.com/pricing/ (price bands, maintenance bands, entry plan, support hours, ACS add-on, add-on list)
- https://wiki.splynx.com/addons_modules/safaricom-mpesa (Paybill-only statement, C2B, per-partner credentials, USD conversion)
- https://docs.splynx.com/payment_systems (gateway list)
- https://splynx.com/isp-billing/
- https://splynx.com/tr069-acs/
- https://powerlynx.app (linked from the Splynx pricing navigation as "Wi-Fi Hotspot")
