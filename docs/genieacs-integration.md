# GenieACS / TR-069 integration

The billing platform connects to one platform-owned, self-hosted GenieACS NBI endpoint. ISP administrators do not receive GenieACS credentials or an unrestricted ACS URL.

## Security boundary

1. Deploy GenieACS separately with MongoDB and TLS.
2. Keep NBI private by default. If the billing server is on another host, place NBI behind an HTTPS reverse proxy that adds authentication and permits only the billing server’s source address.
3. Do not expose the GenieACS UI or raw NBI endpoint to ISP administrators.
4. Configure CPE-to-ACS credentials in GenieACS before allowing CPEs to inform. Do not leave the default permissive CPE authentication in production.

GenieACS documents that NBI is unauthenticated by design and defaults to loopback, so an authenticated reverse proxy is required when the billing server cannot call it locally. The billing integration uses the NBI device search and task endpoints; a task can complete immediately or return queued until the CPE’s next inform.

## Platform setup

1. Sign in at `/platform/` and open **CPE, TR-069 & ACS**.
2. Enter the HTTPS NBI URL, reverse-proxy username and password, then activate it.
3. Use **Test ACS connection**. No CPE action is sent by this check.
4. Under CPE assignment, select the ISP and its PPPoE service, then enter the exact GenieACS device ID. The system verifies the device against GenieACS, creates the CPE inventory row, and links its ACS binding.

CPE inventory and the ACS binding are separate records. The platform verifies the device once when first mapped; the binding can be replaced without losing the CPE's service assignment history. Each CPE can have only one active binding and each PPPoE service only one active CPE. The mapping includes a tenant boundary, so an ISP administrator can never enumerate an unassigned device or a different ISP’s CPE.

## ISP workflow

At `/admin/`, open **CPE management**. The ISP can see only its assigned CPEs. The **TR-069 / ACS** column shows the active binding, or **No active binding** when the CPE is inventory-only. For a bound device the ISP can request either:

- **Refresh data** — refreshes the device object in GenieACS.
- **Request reboot** — queues a standard TR-069 reboot task.

Both actions require a reason and are written to the platform audit log. They may wait for a later CPE inform if an immediate connection request cannot reach the device.

## Current scope

Implemented: NBI connectivity, CPE discovery verification, owner-only inventory and binding creation, tenant-scoped CPE inventory, audited Refresh and Reboot tasks, and archive-or-delete removal with ACS history preservation.

Not yet implemented: Wi-Fi credential changes, WAN credentials, firmware files, factory reset, automated provisioning presets, and a GenieACS extension for dynamic credentials. Add these only after testing on a non-production CPE model.
