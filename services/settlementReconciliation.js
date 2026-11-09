'use strict';
const crypto = require('crypto');
const { withTransaction } = require('../db');
const { canonicalJson } = require('./paymentEventInbox');

function invalid(message, status = 400) {
    return Object.assign(new Error(message), { status });
}
function text(value, max) {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}
// Decimal strings avoid floating-point rounding in reconciliation comparisons.
function minorUnits(value) {
    if (typeof value !== 'string' || !/^\d{1,8}(\.\d{1,2})?$/.test(value)) throw invalid('Amounts must be positive decimal strings with at most two decimal places.');
    const [whole, fraction = ''] = value.split('.');
    const amount = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    if (amount <= 0n) throw invalid('Settlement amount must be positive.');
    return amount;
}
function validateImport(body) {
    if (!body || !['MPESA_DARAJA', 'AIRTEL_MONEY'].includes(body.provider) || !text(body.source_reference, 200)) throw invalid('Valid provider and source_reference are required.');
    if (!Array.isArray(body.entries) || body.entries.length < 1 || body.entries.length > 500) throw invalid('Provide between 1 and 500 settlement entries.');
    const receipts = new Set();
    const entries = body.entries.map(row => {
        if (!row || !text(row.receipt_reference, 100) || row.currency !== 'KES' ||
            (row.checkout_reference !== undefined && !text(row.checkout_reference, 100))) throw invalid('Each entry requires receipt_reference, KES currency, and an optional valid checkout_reference.');
        if (receipts.has(row.receipt_reference)) throw invalid('Duplicate receipt in this import.');
        receipts.add(row.receipt_reference);
        const cents = minorUnits(row.amount);
        return { receipt_reference: row.receipt_reference, checkout_reference: row.checkout_reference || null,
            amount: `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`, currency: 'KES' };
    }).sort((a, b) => a.receipt_reference.localeCompare(b.receipt_reference));
    return { provider: body.provider, source_reference: body.source_reference, entries };
}
function classify(entry, rows) {
    if (!rows.length) return 'UNMATCHED';
    if (rows.length > 1) return 'AMBIGUOUS';
    const tx = rows[0];
    if (minorUnits(tx.amount) !== minorUnits(entry.amount)) return 'AMOUNT_MISMATCH';
    if (tx.status !== 'SUCCESS') return 'STATUS_MISMATCH';
    if (entry.checkout_reference && tx.reference_id !== entry.checkout_reference) return 'REFERENCE_MISMATCH';
    if (tx.receipt_reference !== entry.receipt_reference) return 'RECEIPT_MISMATCH';
    return 'MATCHED';
}
async function importSettlement(body, actor, ip) {
    const normalized = validateImport(body);
    const hash = crypto.createHash('sha256').update(canonicalJson(normalized)).digest('hex');
    return withTransaction(async client => {
        const inserted = await client.query(`INSERT INTO settlement_imports
            (provider, source_reference, payload_hash, imported_by) VALUES ($1, $2, $3, $4)
            ON CONFLICT (provider, source_reference) DO NOTHING RETURNING id`,
        [normalized.provider, normalized.source_reference, hash, actor]);
        if (!inserted.rowCount) {
            const existing = await client.query('SELECT id, payload_hash FROM settlement_imports WHERE provider = $1 AND source_reference = $2', [normalized.provider, normalized.source_reference]);
            if (existing.rows[0].payload_hash !== hash) throw invalid('This source reference was already imported with different content.', 409);
            return { id: existing.rows[0].id, duplicate: true };
        }
        const id = inserted.rows[0].id;
        const summary = {};
        for (const entry of normalized.entries) {
            const result = await client.query(`SELECT id, amount::text, status, receipt_reference, reference_id FROM transactions
                WHERE provider = $1 AND (receipt_reference = $2 OR reference_id = $3)
                ORDER BY id LIMIT 2 FOR SHARE`, [normalized.provider, entry.receipt_reference, entry.checkout_reference]);
            const outcome = classify(entry, result.rows);
            summary[outcome] = (summary[outcome] || 0) + 1;
            await client.query(`INSERT INTO settlement_entries
                (import_id, receipt_reference, checkout_reference, amount, currency, transaction_id, outcome)
                VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, entry.receipt_reference, entry.checkout_reference, entry.amount, entry.currency, result.rows.length === 1 ? result.rows[0].id : null, outcome]);
        }
        await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
            VALUES ($1, 'IMPORT_SETTLEMENT', 'settlement_imports', $2, $3, $4)`, [actor, id, JSON.stringify({ summary, source_reference: normalized.source_reference }), ip]);
        return { id, duplicate: false, summary };
    });
}
module.exports = { importSettlement, validateImport, classify, minorUnits };
