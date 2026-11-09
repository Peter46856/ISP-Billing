'use strict';
const assert = require('assert/strict');
require('./environment');
const { query, closeDatabase } = require('../../db');
async function main() {
    const rows = (await query("SELECT * FROM radius_sessions WHERE session_id = 'packet-lab-session'")).rows;
    assert.equal(rows.length, 1); assert.ok(rows[0].stopped_at);
    assert.equal(rows[0].input_bytes, '4294967496');
    assert.equal(rows[0].session_seconds, '600');
    console.log('PASS real RADIUS packet accounting preserves Stop and exact gigaword totals');
}
main().catch(err => { console.error(err); process.exitCode = 1; }).finally(closeDatabase);
