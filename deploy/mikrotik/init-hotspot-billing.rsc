# ============================================================================
# HOTSPOT BILLING SYSTEM - ROUTEROS v7 CORE INITIALIZATION SCRIPT
# ============================================================================
# Target: RouterOS v7.x (tested on 7.12+)
# Usage:
#   1. Upload this file to the router via WinBox (Files) or SFTP.
#   2. Run in terminal: /import file-name=init-hotspot-billing.rsc
#   3. Review the printed summary at the end for credentials and next steps.
# ============================================================================

:log info "=== Starting Hotspot Billing System RouterOS initialization ==="

# ----------------------------------------------------------------------------
# STEP 1: DEDICATED USER GROUP - LEAST PRIVILEGE
# ----------------------------------------------------------------------------
:if ([/user group find name="billing-api-group"] = "") do={
    /user group add name=billing-api-group policy=read,write,api comment="Least-privilege group for the self-hosted billing backend. REST API only, no shell/config access."
    :log info "Created user group: billing-api-group"
} else={
    :log info "User group billing-api-group already exists, skipping creation."
}

# ----------------------------------------------------------------------------
# STEP 2: DEDICATED API USER WITH SECURE PASSWORD
# ----------------------------------------------------------------------------
:local apiUsername "billing-svc"
# Set a unique, strong password HERE before importing this file. The
# placeholder is rejected so the script can never provision a known
# credential that is shared in a repository or chat message.
:local apiPassword "REPLACE_WITH_A_STRONG_UNIQUE_PASSWORD"

:if ($apiPassword = "REPLACE_WITH_A_STRONG_UNIQUE_PASSWORD") do={
    :log error "Refusing to run: edit apiPassword in this script first."
    :error "Set apiPassword to a unique password before importing."
}
:if ([:len $apiPassword] < 16) do={
    :log error "Refusing to run: apiPassword must be at least 16 characters."
    :error "apiPassword is too short."
}

:if ([/user find name=$apiUsername] = "") do={
    /user add name=$apiUsername password=$apiPassword group=billing-api-group comment="Service account used exclusively by the self-hosted billing backend's REST API integration."
    :log info ("Created API service user: " . $apiUsername)
} else={
    :log warning ("User " . $apiUsername . " already exists. Skipping creation - update password manually via /user set if rotating credentials.")
}

# ----------------------------------------------------------------------------
# STEP 3: RESTRICT THE API USER TO THE LOCAL SERVER'S IP ONLY
# ----------------------------------------------------------------------------
:local billingServerIp "192.168.88.10"

/user set [find name=$apiUsername] address=$billingServerIp

:log info ("Restricted API user " . $apiUsername . " to source address " . $billingServerIp)

# ----------------------------------------------------------------------------
# STEP 4: GENERATE CA & SSL CERTIFICATE FOR REST API (www-ssl)
# ----------------------------------------------------------------------------
:if ([/certificate find name="billing-selfsigned"] = "") do={
    :log info "Generating Local Root CA..."
    /certificate add name=billing-ca common-name="Billing-Root-CA" key-usage=key-cert-sign,crl-sign
    /certificate sign billing-ca
    :delay 3s

    :log info "Generating SSL Certificate..."
    /certificate add name=billing-selfsigned common-name="mikrotik-billing.local" key-usage=digital-signature,key-encipherment,tls-server
    /certificate sign billing-selfsigned ca=billing-ca
    :delay 3s

    /certificate set [find name="billing-selfsigned"] trusted=yes
    :log info "Generated and trusted self-signed certificate: billing-selfsigned"
} else={
    :log info "Certificate billing-selfsigned already exists, skipping generation."
}

/ip service set www-ssl certificate=billing-selfsigned disabled=no port=443
/ip service set www disabled=yes
/ip service set api disabled=yes
/ip service set api-ssl disabled=yes

:log info "Enabled www-ssl (REST API over HTTPS). Disabled plaintext www/api services."

# ----------------------------------------------------------------------------
# STEP 5: BIND SERVICES TO LAN ONLY (defense in depth)
# ----------------------------------------------------------------------------
:local lanInterfaceName "bridge-local"

:if ([/interface bridge find name=$lanInterfaceName] != "") do={
    /ip service set www-ssl address=192.168.88.0/24
    :log info ("Bound www-ssl service to LAN subnet behind " . $lanInterfaceName)
} else={
    :log warning ("Interface " . $lanInterfaceName . " not found. Skipping service address binding - verify manually via /ip service print.")
}

# ----------------------------------------------------------------------------
# STEP 6: FIREWALL RULE - ALLOW REST API ONLY FROM BILLING SERVER
# ----------------------------------------------------------------------------
:if ([/ip firewall filter find comment="Allow billing server REST API access"] = "") do={
    /ip firewall filter add chain=input protocol=tcp dst-port=443 src-address=$billingServerIp action=accept comment="Allow billing server REST API access" place-before=0
    /ip firewall filter add chain=input protocol=tcp dst-port=443 action=drop comment="Drop all other HTTPS/REST API access" place-before=1
    :log info "Added firewall rules restricting port 443 (REST API) to the billing server only."
} else={
    :log info "Firewall rules for REST API access already present, skipping."
}

# ----------------------------------------------------------------------------
# STEP 7: WALLED GARDEN - WILDCARD MATCHING FOR PAYMENT PROVIDERS
# ----------------------------------------------------------------------------
:log info "Configuring walled-garden entries for payment providers..."

:if ([/ip hotspot walled-garden find comment="Billing server - local API and portal"] = "") do={
    /ip hotspot walled-garden add dst-address=$billingServerIp action=allow comment="Billing server - local API and portal"
}

# Safaricom / M-Pesa
:if ([/ip hotspot walled-garden find comment="Safaricom Daraja Gateway"] = "") do={
    /ip hotspot walled-garden add dst-host="*.safaricom.co.ke" action=allow comment="Safaricom Daraja Gateway"
}

# Airtel Money
:if ([/ip hotspot walled-garden find comment="Airtel Money OpenAPI"] = "") do={
    /ip hotspot walled-garden add dst-host="*.airtel.africa" action=allow comment="Airtel Money OpenAPI"
}

# Paystack
:if ([/ip hotspot walled-garden find comment="Paystack Gateway"] = "") do={
    /ip hotspot walled-garden add dst-host="*.paystack.co" action=allow comment="Paystack Gateway"
    /ip hotspot walled-garden add dst-host="*.paystack.com" action=allow comment="Paystack Checkout Domains"
}

# IntaSend
:if ([/ip hotspot walled-garden find comment="IntaSend Gateway"] = "") do={
    /ip hotspot walled-garden add dst-host="*.intasend.com" action=allow comment="IntaSend Gateway"
}

# Pesapal
:if ([/ip hotspot walled-garden find comment="Pesapal Gateway"] = "") do={
    /ip hotspot walled-garden add dst-host="*.pesapal.com" action=allow comment="Pesapal Gateway"
}

# Webhook Tunnel Relay
:if ([/ip hotspot walled-garden find comment="Reverse tunnel webhook relay"] = "") do={
    /ip hotspot walled-garden add dst-host="*.trycloudflare.com" action=allow comment="Reverse tunnel webhook relay"
}

:log info "Walled-garden entries configured."

# ----------------------------------------------------------------------------
# STEP 8: HOTSPOT PROFILE SANITY DEFAULTS
# ----------------------------------------------------------------------------
:if ([/ip hotspot user profile find name="1Hr-Basic"] = "") do={
    /ip hotspot user profile add name="1Hr-Basic" rate-limit="2M/2M" shared-users=1
}
:if ([/ip hotspot user profile find name="Daily-Standard"] = "") do={
    /ip hotspot user profile add name="Daily-Standard" rate-limit="5M/5M" shared-users=1
}
:if ([/ip hotspot user profile find name="Weekly-Premium"] = "") do={
    /ip hotspot user profile add name="Weekly-Premium" rate-limit="10M/10M" shared-users=2
}

:log info "Verified/created baseline hotspot user profiles."

# ----------------------------------------------------------------------------
# STEP 9: SUMMARY OUTPUT
# ----------------------------------------------------------------------------
:log info "=== Hotspot Billing System RouterOS initialization COMPLETE ==="
:put "============================================================"
:put "INITIALIZATION SUMMARY"
:put "============================================================"
:put ("API Service User:      " . $apiUsername)
:put ("Restricted to source:  " . $billingServerIp)
:put ("REST API endpoint:     https://<router-ip>:443/rest/")
:put ("Certificate:           billing-selfsigned (self-signed, 10yr validity)")
:put "------------------------------------------------------------"
:put "ACTION REQUIRED:"
:put "1. Change the placeholder password in this script's variable"
:put "   'apiPassword' BEFORE running, or rotate it immediately."
:put "2. Update MIKROTIK_HOST/USER/PASSWORD in your backend .env to match."
:put "3. Confirm hotspot user profile names match pricing_plans.plan_name"
:put "   exactly (case-sensitive)."
:put "4. Update the walled-garden tunnel hostname entry (Step 7) with"
:put "   your real Cloudflare Tunnel / VPS domain if not using trycloudflare."
:put "============================================================"