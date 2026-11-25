'use strict';

const { query } = require('../db');
const expenses = require('../services/expenses');
const tickets = require('../services/supportTickets');
const traffic = require('../services/trafficLogs');
const logger = require('../utils/logger');

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

function fail(res, err) {
    logger.error({ err }, '[PARITY] Operation failed');
    return res.status(err.status || (err.code === '23505' ? 409 : 500)).json({ error: err.status ? err.message : 'Operation failed.' });
}

async function listExpenses(req, res) {
    try { return res.json({ expenses: await expenses.list(req.query) }); }
    catch (err) { return fail(res, err); }
}
async function createExpense(req, res) {
    try { return res.status(201).json(await expenses.create(req.body, req.admin.sub, req.ip)); }
    catch (err) { return fail(res, err); }
}
async function expenseTotals(req, res) {
    try { return res.json(await expenses.totals(req.query)); }
    catch (err) { return fail(res, err); }
}

async function listTickets(req, res) {
    try { return res.json({ tickets: await tickets.list(req.query) }); }
    catch (err) { return fail(res, err); }
}
async function getTicket(req, res) {
    try { return res.json(await tickets.get(req.params.id)); }
    catch (err) { return fail(res, err); }
}
async function createTicket(req, res) {
    try { return res.status(201).json(await tickets.create(req.body, req.admin.sub, req.ip)); }
    catch (err) { return fail(res, err); }
}
async function addTicketMessage(req, res) {
    try { return res.status(201).json(await tickets.addMessage(req.params.id, req.body, req.admin.sub, req.ip)); }
    catch (err) { return fail(res, err); }
}
async function updateTicketStatus(req, res) {
    try { return res.json(await tickets.changeStatus(req.params.id, req.body, req.admin.sub, req.ip)); }
    catch (err) { return fail(res, err); }
}
async function archiveTicket(req, res) {
    try { return res.json(await tickets.archive(req.params.id, req.body, req.admin.sub, req.ip)); }
    catch (err) { return fail(res, err); }
}
async function restoreTicket(req, res) {
    try { return res.json(await tickets.restore(req.params.id, req.body, req.admin.sub, req.ip)); }
    catch (err) { return fail(res, err); }
}

async function listTraffic(req, res) {
    try { return res.json({ samples: await traffic.list(req.query) }); }
    catch (err) { return fail(res, err); }
}
async function customerBalances(req, res) {
    if (req.query.subscriber_id !== undefined && !uuid(req.query.subscriber_id)) return res.status(400).json({ error: 'Invalid subscriber ID.' });
    try {
        const result = req.query.subscriber_id
            ? await query('SELECT * FROM billing_customer_balances WHERE customer_id = $1', [req.query.subscriber_id])
            : await query('SELECT * FROM billing_customer_balances ORDER BY customer_id LIMIT 200');
        return res.json({ balances: result.rows });
    } catch (err) { return fail(res, err); }
}
async function serviceConnections(req, res) {
    if (req.query.service_id !== undefined && !uuid(req.query.service_id)) return res.status(400).json({ error: 'Invalid service ID.' });
    try {
        const result = req.query.service_id
            ? await query('SELECT * FROM service_connections WHERE id = $1', [req.query.service_id])
            : await query('SELECT * FROM service_connections ORDER BY start_date DESC LIMIT 200');
        return res.json({ connections: result.rows });
    } catch (err) { return fail(res, err); }
}

module.exports = {
    listExpenses, createExpense, expenseTotals,
    listTickets, getTicket, createTicket, addTicketMessage, updateTicketStatus, archiveTicket, restoreTicket,
    listTraffic, customerBalances, serviceConnections,
};
