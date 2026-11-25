'use strict';

/**
 * services/supportTickets.js
 *
 * Customer support work is operational: tickets can move through states and
 * be archived with an audited reason. Messages are append-only evidence.
 */

const { query, withTransaction } = require('../db');
const { requireReason, requireConfirmation } = require('../utils/recordManagement');
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const STATUSES = ['OPEN', 'PENDING', 'RESOLVED', 'CLOSED'];

async function audit(client, actor, ip, action, id, details) {
    await client.query(`INSERT INTO admin_audit_log (admin_username, action, resource_type, resource_id, details_json, ip_address)
        VALUES ($1,$2,'support_tickets',$3,$4,$5)`, [actor, action, id, JSON.stringify(details), ip]);
}

async function create(body, actor, ip) {
    const data = body || {};
    if (!uuid(data.subscriber_id) || !text(data.subject, 200) ||
        typeof data.description !== 'string' || data.description.trim().length < 10 || data.description.length > 5000) {
        throw problem('Provide subscriber_id, subject and a description of at least 10 characters.', 400);
    }
    return withTransaction(async client => {
        const subscriber = await client.query('SELECT id FROM subscribers WHERE id = $1 FOR SHARE', [data.subscriber_id]);
        if (!subscriber.rowCount) throw problem('Subscriber not found.', 404);
        const result = await client.query(`INSERT INTO support_tickets
                (subscriber_id, subject, description, assigned_to)
            VALUES ($1,$2,$3,$4) RETURNING *`,
        [data.subscriber_id, data.subject.trim(), data.description.trim(), data.assigned_to ? String(data.assigned_to).trim() : null]);
        await audit(client, actor, ip, 'CREATE_SUPPORT_TICKET', result.rows[0].id,
            { subscriber_id: data.subscriber_id, subject: data.subject.trim() });
        return { ticket: result.rows[0] };
    });
}

async function list(filters = {}) {
    const limit = Number(filters.limit || 50), offset = Number(filters.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) throw problem('Invalid pagination.', 400);
    const clauses = [];
    const values = [];
    if (filters.status !== undefined) {
        if (!STATUSES.includes(filters.status)) throw problem('Invalid ticket status.', 400);
        values.push(filters.status); clauses.push(`t.status = $${values.length}`);
    }
    if (filters.subscriber_id !== undefined) {
        if (!uuid(filters.subscriber_id)) throw problem('Invalid subscriber ID.', 400);
        values.push(filters.subscriber_id); clauses.push(`t.subscriber_id = $${values.length}`);
    }
    if (filters.include_archived !== true) clauses.push('t.archived_at IS NULL');
    values.push(limit, offset);
    const result = await query(`SELECT t.*, s.display_name AS customer_name, s.external_reference
        FROM support_tickets t JOIN subscribers s ON s.id = t.subscriber_id
        ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
        ORDER BY (t.status IN ('OPEN','PENDING')) DESC, t.created_at DESC, t.id DESC
        LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
    return result.rows;
}

async function get(id) {
    if (!uuid(id)) throw problem('Invalid ticket ID.', 404);
    const ticket = await query(`SELECT t.*, s.display_name AS customer_name, s.external_reference
        FROM support_tickets t JOIN subscribers s ON s.id = t.subscriber_id WHERE t.id = $1`, [id]);
    if (!ticket.rowCount) throw problem('Support ticket not found.', 404);
    const messages = await query(`SELECT id, author, body, created_at FROM support_ticket_messages
        WHERE ticket_id = $1 ORDER BY created_at, id`, [id]);
    return { ticket: ticket.rows[0], messages: messages.rows };
}

async function addMessage(id, body, actor, ip) {
    if (!uuid(id)) throw problem('Invalid ticket ID.', 404);
    if (typeof body?.body !== 'string' || body.body.trim().length < 1 || body.body.length > 5000) throw problem('Provide a message of 1-5000 characters.', 400);
    return withTransaction(async client => {
        const ticket = await client.query('SELECT id, status, archived_at FROM support_tickets WHERE id = $1 FOR UPDATE', [id]);
        if (!ticket.rowCount) throw problem('Support ticket not found.', 404);
        if (ticket.rows[0].archived_at) throw problem('Restore this ticket before adding a message.', 409);
        if (['RESOLVED', 'CLOSED'].includes(ticket.rows[0].status)) throw problem('Reopen this ticket before adding a message.', 409);
        const result = await client.query(`INSERT INTO support_ticket_messages (ticket_id, author, body)
            VALUES ($1,$2,$3) RETURNING *`, [id, actor || 'SYSTEM', body.body.trim()]);
        await audit(client, actor, ip, 'ADD_TICKET_MESSAGE', id, { message_id: result.rows[0].id });
        return { message: result.rows[0] };
    });
}

async function changeStatus(id, body, actor, ip) {
    if (!uuid(id)) throw problem('Invalid ticket ID.', 404);
    const status = body?.status;
    if (!STATUSES.includes(status)) throw problem('Status must be OPEN, PENDING, RESOLVED or CLOSED.', 400);
    const closing = ['RESOLVED', 'CLOSED'].includes(status);
    const reason = closing ? requireReason(body.close_reason || body.reason) : null;
    return withTransaction(async client => {
        const ticket = await client.query('SELECT id, subject, status, archived_at FROM support_tickets WHERE id = $1 FOR UPDATE', [id]);
        if (!ticket.rowCount) throw problem('Support ticket not found.', 404);
        if (ticket.rows[0].archived_at) throw problem('Restore this ticket before changing its status.', 409);
        if (closing) requireConfirmation(body.confirm, ticket.rows[0].subject);
        const result = await client.query(`UPDATE support_tickets SET
                status=$1, assigned_to=COALESCE($2, assigned_to),
                resolved_at=CASE WHEN $1 IN ('RESOLVED','CLOSED') THEN COALESCE(resolved_at, NOW()) ELSE NULL END,
                close_reason=CASE WHEN $1 IN ('RESOLVED','CLOSED') THEN $3 ELSE NULL END
            WHERE id=$4 RETURNING *`, [status, body.assigned_to ? String(body.assigned_to).trim() : null, reason, id]);
        await audit(client, actor, ip, 'UPDATE_TICKET_STATUS', id,
            { from: ticket.rows[0].status, to: status, reason });
        return { ticket: result.rows[0] };
    });
}

async function archive(id, body, actor, ip) {
    if (!uuid(id)) throw problem('Invalid ticket ID.', 404);
    const reason = requireReason(body?.reason);
    return withTransaction(async client => {
        const ticket = await client.query('SELECT id, subject, archived_at FROM support_tickets WHERE id = $1 FOR UPDATE', [id]);
        if (!ticket.rowCount) throw problem('Support ticket not found.', 404);
        if (ticket.rows[0].archived_at) throw problem('This ticket is already archived.', 409);
        requireConfirmation(body.confirm, ticket.rows[0].subject);
        const result = await client.query('UPDATE support_tickets SET archived_at=NOW(), close_reason=$1 WHERE id=$2 RETURNING *', [reason, id]);
        await audit(client, actor, ip, 'ARCHIVE_SUPPORT_TICKET', id, { reason });
        return { ticket: result.rows[0] };
    });
}

async function restore(id, body, actor, ip) {
    if (!uuid(id)) throw problem('Invalid ticket ID.', 404);
    const reason = requireReason(body?.reason);
    return withTransaction(async client => {
        const ticket = await client.query('SELECT id, archived_at FROM support_tickets WHERE id = $1 FOR UPDATE', [id]);
        if (!ticket.rowCount) throw problem('Support ticket not found.', 404);
        if (!ticket.rows[0].archived_at) throw problem('This ticket is not archived.', 409);
        const result = await client.query('UPDATE support_tickets SET archived_at=NULL, close_reason=NULL WHERE id=$1 RETURNING *', [id]);
        await audit(client, actor, ip, 'RESTORE_SUPPORT_TICKET', id, { reason });
        return { ticket: result.rows[0] };
    });
}

module.exports = { create, list, get, addMessage, changeStatus, archive, restore };
