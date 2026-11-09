'use strict';

/**
 * scripts/setup-owner.js
 *
 * Issues a one-time owner enrolment link. Safe to run against a production
 * database, but non-local targets require an explicit confirmation flag so a
 * mistyped DB_HOST cannot silently create an owner somewhere unexpected.
 *
 *   CONFIRM_OWNER_SETUP=yes PUBLIC_BASE_URL=https://billing.example.com \
 *     npm run setup:owner
 */

const config = require('../config/env');
const db = require('../db');

function isLocalBootstrapTarget() {
    return ['localhost', '127.0.0.1'].includes(config.db.host)
        && config.db.port === 5433
        && config.db.database === 'hotspot_billing';
}

function publicBaseUrl() {
    return config.server.publicBaseUrl || `http://127.0.0.1:${config.server.port}`;
}

async function main() {
    if (process.env.TENANCY_ENABLED !== 'true') {
        throw new Error('TENANCY_ENABLED must be true to create a platform owner.');
    }

    const local = isLocalBootstrapTarget();
    if (!local && process.env.CONFIRM_OWNER_SETUP !== 'yes') {
        throw new Error(
            'Refusing to create an owner against a non-local database. ' +
            'Verify DB_HOST/DB_PORT/DB_NAME, then re-run with CONFIRM_OWNER_SETUP=yes.'
        );
    }
    if (!local && !config.server.publicBaseUrl) {
        throw new Error('Set PUBLIC_BASE_URL (e.g. https://billing.example.com) so the invitation link is usable.');
    }

    await db.initializeDatabase();
    const invitation = await require('../services/accountInvitations').ownerSetupInvitation();

    console.log('Open this private one-time link to choose YOUR owner username and password:');
    console.log(`${publicBaseUrl()}/activate/#${invitation.invitation_token}`);
    console.log('Expires in 30 minutes. Keep this link private. No credentials were written to code or .env.');
    if (!local) {
        console.log(`Target database: ${config.db.host}:${config.db.port}/${config.db.database} (${config.env})`);
    }
}

main().catch(err => { console.error(err.message); process.exitCode = 1; }).finally(db.closeDatabase);
