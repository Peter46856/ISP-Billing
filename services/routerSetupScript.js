'use strict';

/**
 * services/routerSetupScript.js
 *
 * Renders a reviewable RouterOS v7 setup script from stored router and plan
 * settings. It never includes the stored API password; the operator must set
 * one in the downloaded file before importing it.
 */

const RATE = /^\d+[kKmMgG]?\/\d+[kKmMgG]?$/;
const PLACEHOLDER_PASSWORD = 'REPLACE_WITH_A_STRONG_UNIQUE_PASSWORD';
const PLACEHOLDER_SOURCE = 'REPLACE_WITH_BILLING_SERVER_IP/32';
const PLACEHOLDER_PORTAL_IP = 'REPLACE_WITH_BILLING_PORTAL_IP';

function quote(value) {
    return '"' + String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ').trim() + '"';
}

function comment(value) {
    return String(value ?? '').replace(/[\r\n]+/g, ' ').slice(0, 180);
}

function portalDetails(publicBaseUrl) {
    if (!publicBaseUrl) return { host: '', ip: '' };
    try {
        const url = new URL(publicBaseUrl);
        const host = url.hostname;
        const ip = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ? host : '';
        return { host, ip };
    } catch (_err) {
        return { host: '', ip: '' };
    }
}

function renderSetupScript({ router, plans = [], restrictedProfiles = [], publicBaseUrl = '', apiAllowedSource = '', generatedAt = new Date() }) {
    const apiUser = String(router?.api_username || 'billing-svc');
    const portal = portalDetails(publicBaseUrl);
    const portalHost = portal.host || '<BILLING_PORTAL_HOST>';
    const portalIp = portal.ip || PLACEHOLDER_PORTAL_IP;
    const source = apiAllowedSource || PLACEHOLDER_SOURCE;
    const commonName = /^[a-zA-Z0-9.-]+$/.test(router?.host || '') ? router.host : 'billing-router.local';

    const activePlans = plans.filter(plan => RATE.test(String(plan.speed_limit_up_down || '')));
    // Plans with an explicit type generate only their own profile type.
    // Legacy plans without plan_type (default HOTSPOT) keep both profiles.
    const pppPlans = activePlans.filter(plan => !plan.plan_type || plan.plan_type === 'PPPOE');
    const hotspotPlans = activePlans.filter(plan => !plan.plan_type || plan.plan_type === 'HOTSPOT');
    const skipped = plans.filter(plan => !RATE.test(String(plan.speed_limit_up_down || '')));

    const restricted = new Map();
    for (const row of restrictedProfiles) {
        if (!row?.restricted_profile || !RATE.test(String(row.restricted_rate || ''))) continue;
        restricted.set(row.restricted_profile, row.restricted_rate);
    }
    if (!restricted.size) restricted.set('billing-renewal', '128k/128k');

    const lines = [];
    const add = (...values) => lines.push(...values);

    add(
        '# ============================================================================',
        '# HOTSPOT BILLING - GENERATED ROUTEROS v7 SETUP SCRIPT',
        '# ============================================================================',
        `# Router:    ${comment(router?.name)} (${comment(router?.host)}:${router?.port || 443})`,
        `# Generated: ${generatedAt.toISOString()}`,
        '#',
        '# REVIEW BEFORE IMPORT. This script does not contain your stored router password.',
        '# Edit the four variables below, then upload via WinBox (Files) or SFTP and run:',
        '#   /import file-name=<this-file>.rsc',
        '#',
        '# The script is idempotent for groups, profiles and walled-garden entries. It does',
        '# not overwrite an existing API user password, certificate, or firewall rules.',
        '# ============================================================================',
        '',
        '# --- Operator inputs --------------------------------------------------------',
        `:local apiUsername ${quote(apiUser)}`,
        `:local apiPassword ${quote(PLACEHOLDER_PASSWORD)}`,
        `:local apiSource ${quote(source)}`,
        `:local portalHost ${quote(portalHost)}`,
        `:local portalIp ${quote(portalIp)}`,
        ':local useGeneratedCertificate true',
        '',
        ':if ($apiPassword = ' + quote(PLACEHOLDER_PASSWORD) + ') do={',
        '    :error "Set apiPassword to a unique password before importing this script."',
        '}',
        ':if ([:len $apiPassword] < 16) do={',
        '    :error "apiPassword must be at least 16 characters."',
        '}',
        ':if ($apiSource = ' + quote(PLACEHOLDER_SOURCE) + ') do={',
        '    :error "Set apiSource to the billing server public IP or CIDR before importing this script."',
        '}',
        ':if ($portalIp = ' + quote(PLACEHOLDER_PORTAL_IP) + ') do={',
        '    :log warning "portalIp is still a placeholder; the restricted renewal address list will not be created."',
        '}',
        '',
        '# --- API group and user -----------------------------------------------------',
        ':if ([/user group find name="billing-api-group"] = "") do={',
        '    /user group add name=billing-api-group policy=read,write,api comment="Least-privilege group for the self-hosted billing backend."',
        '}',
        ':if ([/user find name=$apiUsername] = "") do={',
        '    /user add name=$apiUsername password=$apiPassword group=billing-api-group address=$apiSource comment="Hotspot billing REST API service account."',
        '} else={',
        '    /user set [find name=$apiUsername] address=$apiSource',
        '    :log warning "API user already existed; address updated, password left unchanged."',
        '}',
        '',
        '# --- HTTPS for REST (skip if you already use a CA-issued certificate) -------',
        ':if ($useGeneratedCertificate) do={',
        '    :if ([/certificate find name="billing-selfsigned"] = "") do={',
        '        /certificate add name=billing-ca common-name="Billing-Root-CA" key-usage=key-cert-sign,crl-sign',
        '        /certificate sign billing-ca',
        '        :delay 3s',
        `        /certificate add name=billing-selfsigned common-name=${quote(commonName)} key-usage=digital-signature,key-encipherment,tls-server`,
        '        /certificate sign billing-selfsigned ca=billing-ca',
        '        :delay 3s',
        '        /certificate set [find name="billing-selfsigned"] trusted=yes',
        '    }',
        '    /ip service set www-ssl certificate=billing-selfsigned disabled=no port=443',
        '    /ip service set www disabled=yes',
        '    /ip service set api disabled=yes',
        '    /ip service set api-ssl disabled=yes',
        '}',
        '',
        '# --- Restrict REST access to the billing server -----------------------------',
        ':if ([/ip firewall filter find comment="Billing: allow REST from billing server"] = "") do={',
        '    /ip firewall filter add chain=input protocol=tcp dst-port=443 src-address=$apiSource action=accept comment="Billing: allow REST from billing server" place-before=0',
        '    /ip firewall filter add chain=input protocol=tcp dst-port=443 action=drop comment="Billing: drop other REST access" place-before=1',
        '}',
        '',
        '# --- PPPoE profiles, one per active plan ------------------------------------',
        '# The profile name must match the plan name exactly; onboarding snapshots it.',
        ''
    );

    if (!activePlans.length) {
        add('# No active plan has a valid upload/download rate. Create a plan first.');
    }
    for (const plan of pppPlans) {
        const name = quote(plan.plan_name);
        add(`:if ([/ppp profile find name=${name}] = "") do={`,
            `    /ppp profile add name=${name} rate-limit=${quote(plan.speed_limit_up_down)} only-one=yes comment=${quote('Billing plan: ' + comment(plan.plan_name))}`,
            '}');
    }
    if (skipped.length) {
        add('', '# Skipped plans with an invalid rate string: ' + skipped.map(plan => comment(plan.plan_name)).join('; '));
    }

    add(
        '',
        '# --- Restricted renewal profile ---------------------------------------------',
        '# Clients keep only DNS and the billing portal. The worker verifies the profile',
        '# name, rate, only-one and address-list marker before moving a secret here.',
        ''
    );
    for (const [name, rate] of restricted) {
        add(`:if ([/ppp profile find name=${quote(name)}] = "") do={`,
            `    /ppp profile add name=${quote(name)} rate-limit=${quote(rate)} only-one=yes address-list=billing-renewal comment="Billing restricted renewal access"`,
            '}');
    }

    add(
        '',
        '# --- Restricted renewal destination -----------------------------------------',
        ':if (($portalIp != ' + quote(PLACEHOLDER_PORTAL_IP) + ') && ($portalIp != "")) do={',
        '    :if ([/ip firewall address-list find list=billing-renewal address=$portalIp] = "") do={',
        '        /ip firewall address-list add list=billing-renewal address=$portalIp comment="Billing renewal portal"',
        '    }',
        '}',
        '',
        '# --- Restricted renewal firewall --------------------------------------------',
        '# These rules are appended. Confirm they sit before FastTrack and broad accept',
        '# rules with: /ip firewall filter print',
        ':if ([/ip firewall filter find comment="Billing renewal: DNS UDP"] = "") do={',
        '    /ip firewall filter add chain=forward src-address-list=billing-renewal protocol=udp dst-port=53 action=accept comment="Billing renewal: DNS UDP"',
        '    /ip firewall filter add chain=forward src-address-list=billing-renewal protocol=tcp dst-port=53 action=accept comment="Billing renewal: DNS TCP"',
        '    /ip firewall filter add chain=forward src-address-list=billing-renewal dst-address=$portalIp protocol=tcp dst-port=443 action=accept comment="Billing renewal: portal HTTPS"',
        '    /ip firewall filter add chain=forward src-address-list=billing-renewal action=drop comment="Billing renewal: deny other traffic"',
        '}',
        '',
        '# --- Hotspot user profiles, one per active plan -----------------------------',
        ''
    );
    for (const plan of hotspotPlans) {
        const name = quote(plan.plan_name);
        add(`:if ([/ip hotspot user profile find name=${name}] = "") do={`,
            `    /ip hotspot user profile add name=${name} rate-limit=${quote(plan.speed_limit_up_down)} shared-users=1 comment=${quote('Billing plan: ' + comment(plan.plan_name))}`,
            '}');
    }

    add(
        '',
        '# --- Walled garden -----------------------------------------------------------',
        ':if (($portalHost != "<BILLING_PORTAL_HOST>") && ($portalHost != "")) do={',
        '    :if ([/ip hotspot walled-garden find comment="Billing portal"] = "") do={',
        '        /ip hotspot walled-garden add dst-host=$portalHost action=allow comment="Billing portal"',
        '    }',
        '}',
        ':if ([/ip hotspot walled-garden find comment="Billing: M-Pesa Daraja"] = "") do={',
        '    /ip hotspot walled-garden add dst-host="*.safaricom.co.ke" action=allow comment="Billing: M-Pesa Daraja"',
        '}',
        ':if ([/ip hotspot walled-garden find comment="Billing: Airtel Money"] = "") do={',
        '    /ip hotspot walled-garden add dst-host="*.airtel.africa" action=allow comment="Billing: Airtel Money"',
        '}',
        '',
        '# --- Summary -----------------------------------------------------------------',
        ':put "============================================================"',
        ':put "HOTSPOT BILLING SETUP COMPLETE"',
        ':put "============================================================"',
        ':put ("API user:          " . $apiUsername)',
        ':put ("Allowed source:    " . $apiSource)',
        ':put ("Portal host:       " . $portalHost)',
        ':put ("PPP profiles:      " . ' + quote(String(activePlans.length)) + ')',
        ':put ("Restricted:        " . ' + quote(Array.from(restricted.keys()).join(', ')) + ')',
        ':put "------------------------------------------------------------"',
        ':put "NEXT STEPS"',
        ':put "1. Register this router in the admin portal with the same API user."',
        ':put "2. Set its password to the apiPassword used here."',
        ':put "3. Run Test connection; then configure PPPoE and queue Connect now."',
        ':put "4. Confirm the restricted firewall rules and profile rates before"',
        ':put "   enabling automatic renewal."',
        ':put "============================================================"'
    );

    return lines.join('\n') + '\n';
}

module.exports = { renderSetupScript };
