'use strict';
const { normalizeRange, toCsv, overview, exportRows } = require('../services/reporting');
const logger = require('../utils/logger');

function fail(res, err) {
    logger.error({ err }, '[REPORTS] Operation failed');
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Report could not be generated.' });
}

async function summary(req, res) {
    try {
        const range = normalizeRange(req.query);
        return res.json({ range: { from: range.from, to: range.to }, ...await overview(range) });
    } catch (err) { return fail(res, err); }
}

async function download(req, res) {
    try {
        const range = normalizeRange(req.query);
        const result = await exportRows(req.query.type, range);
        // The BOM keeps Kenyan subscriber names readable in Excel. Every text
        // cell is quoted and formula-neutralised by toCsv before it is sent.
        const body = '\uFEFF' + toCsv(result.columns, result.rows);
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', 'attachment; filename="' + result.filename + '"');
        res.set('Cache-Control', 'no-store');
        return res.send(body);
    } catch (err) { return fail(res, err); }
}

module.exports = { summary, download };
