'use strict';

/**
 * utils/phoneNormalizer.js
 * Normalizes Kenyan MSISDNs into the canonical 2547XXXXXXXX /
 * 2541XXXXXXXX format used across the DB and both webhook + public APIs.
 */

const KENYA_PHONE_REGEX = /^(2547|2541)[0-9]{8}$/;

function normalizeKenyanPhone(rawPhone) {
    if (rawPhone === undefined || rawPhone === null) {
        throw new Error('Phone number is missing.');
    }

    let phone = String(rawPhone).trim().replace(/\s+/g, '').replace(/-/g, '');

    if (phone.startsWith('+')) {
        phone = phone.slice(1);
    }

    if (phone.startsWith('0') && phone.length === 10) {
        phone = `254${phone.slice(1)}`;
    } else if ((phone.startsWith('7') || phone.startsWith('1')) && phone.length === 9) {
        phone = `254${phone}`;
    }

    if (!KENYA_PHONE_REGEX.test(phone)) {
        throw new Error(`Invalid Kenyan MSISDN after normalization: ${phone}`);
    }

    return phone;
}

module.exports = { normalizeKenyanPhone };
