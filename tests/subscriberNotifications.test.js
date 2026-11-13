'use strict';

jest.mock('../db', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../config/env', () => ({ mpesa: { shortcode: '123456' } }));
jest.mock('../utils/crypto', () => ({ decryptSecret: value => 'plain:' + value }));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));

const { query, withTransaction } = require('../db');
const axios = require('axios');
const logger = require('../utils/logger');
const notifications = require('../services/subscriberNotifications');
const { kes, isoDate, invoiceBody, dunningBody } = notifications._test;

let client;

beforeEach(() => {
    jest.resetAllMocks();
    client = { query: jest.fn() };
    withTransaction.mockImplementation(fn => fn(client));
});

const invoice = {
    id: 'invoice-1',
    service_id: 'service-1',
    invoice_number: 'INV-0001',
    total_minor: '150050',
    due_date: '2026-11-20',
};

const destination = {
    subscriber_id: 'subscriber-1',
    phone: '254700000001',
    display_name: 'Jane Wanjiru',
    billing_account: 'P1234567890',
    plan_name: 'Home 10Mbps',
    paybill: '654321',
};

test('formats exact minor units and calendar dates', () => {
    expect(kes('0')).toBe('0.00');
    expect(kes('5')).toBe('0.05');
    expect(kes('150050')).toBe('1,500.50');
    expect(kes('100000000')).toBe('1,000,000.00');
    expect(isoDate('2026-11-20')).toBe('2026-11-20');
    expect(isoDate(new Date('2026-11-20T00:00:00Z'))).toBe('2026-11-20');
});

test('invoice and reminder bodies carry the account, amount and PayBill', () => {
    const issued = invoiceBody({ ...destination, invoice_number: 'INV-0001', total_minor: '150050', due_date: '2026-11-20' });
    expect(issued).toContain('INV-0001');
    expect(issued).toContain('KES 1,500.50');
    expect(issued).toContain('P1234567890');
    expect(issued).toContain('PayBill 654321');
    expect(issued).toContain('Jane');
    expect(issued.length).toBeLessThanOrEqual(480);

    const soon = dunningBody({ ...destination, invoice_number: 'INV-0001', outstanding_minor: '150050', due_date: '2026-11-20' }, 'DUE_SOON');
    expect(soon).toContain('Reminder');
    expect(soon).toContain('KES 1,500.50');
    expect(soon).not.toContain('overdue');

    const overdue = dunningBody({ ...destination, invoice_number: 'INV-0001', outstanding_minor: '150050', due_date: '2026-11-20' }, 'OVERDUE');
    expect(overdue).toContain('overdue');
    expect(overdue).toContain('may be restricted');
});

test('an issued invoice is queued only while this ISP has an active SMS gateway', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [destination] });
    await expect(notifications.queueIssuedInvoice(client, invoice)).resolves.toBe(destination);

    const insert = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO subscriber_notifications'));
    expect(insert[1]).toEqual([
        'subscriber-1', 'service-1', 'invoice-1', 'INVOICE_ISSUED', '254700000001',
        expect.stringContaining('INV-0001'), 'invoice:invoice-1',
    ]);
    expect(client.query.mock.calls[0][0]).toContain('g.provider_name = $2');
    expect(client.query.mock.calls[0][1]).toEqual(['service-1', 'AFRICAS_TALKING_SMS']);
});

test('no active gateway means no invoice message and no insert', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(notifications.queueIssuedInvoice(client, invoice)).resolves.toBeNull();
    expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO subscriber_notifications'))).toBe(false);
});

test('a missing PayBill shortcode falls back to the configured M-Pesa shortcode', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ ...destination, paybill: null }] });
    await notifications.queueIssuedInvoice(client, invoice);
    const insert = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO subscriber_notifications'));
    expect(insert[1][5]).toContain('PayBill 123456');
});

test('GRACE never sends a message', async () => {
    await expect(notifications.queueDunningNotice(client, { stage: 'GRACE', invoice_id: 'invoice-1', service_id: 'service-1' })).resolves.toBeNull();
    expect(client.query).not.toHaveBeenCalled();
});

test('reminders are suppressed for invoices issued today', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ ...destination, invoice_number: 'INV-0001', due_date: '2026-11-20', outstanding_minor: '100', issued_before_today: false, past_due: false, due_soon: true }] });
    await expect(notifications.queueDunningNotice(client, { stage: 'DUE_SOON', invoice_id: 'invoice-1', service_id: 'service-1' })).resolves.toBeNull();
});

test('OVERDUE requires the invoice to actually be past due', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ ...destination, invoice_number: 'INV-0001', due_date: '2026-11-20', outstanding_minor: '100', issued_before_today: true, past_due: false, due_soon: true }] });
    await expect(notifications.queueDunningNotice(client, { stage: 'OVERDUE', invoice_id: 'invoice-1', service_id: 'service-1' })).resolves.toBeNull();
});

test('DUE_SOON is limited to the next three days and never past due', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ ...destination, invoice_number: 'INV-0001', due_date: '2026-11-20', outstanding_minor: '100', issued_before_today: true, past_due: true, due_soon: true }] });
    await expect(notifications.queueDunningNotice(client, { stage: 'DUE_SOON', invoice_id: 'invoice-1', service_id: 'service-1' })).resolves.toBeNull();

    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ ...destination, invoice_number: 'INV-0001', due_date: '2026-12-01', outstanding_minor: '100', issued_before_today: true, past_due: false, due_soon: false }] });
    await expect(notifications.queueDunningNotice(client, { stage: 'DUE_SOON', invoice_id: 'invoice-1', service_id: 'service-1' })).resolves.toBeNull();
});

test('a reminder uses the notice id as its idempotency key', async () => {
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ ...destination, invoice_number: 'INV-0001', due_date: '2026-11-20', outstanding_minor: '100', issued_before_today: true, past_due: true, due_soon: true }] });
    await notifications.queueDunningNotice(client, { stage: 'OVERDUE', invoice_id: 'invoice-1', service_id: 'service-1', id: 'notice-9' });
    const insert = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO subscriber_notifications'));
    expect(insert[1][3]).toBe('OVERDUE');
    expect(insert[1][6]).toBe('notice:notice-9');
});

test('dispatch is disabled without a usable gateway', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(notifications.dispatchOne()).resolves.toEqual({ sent: 0, reason: 'DISABLED' });
    query.mockResolvedValueOnce({ rows: [{ is_active: false, credentials_json: { username: 'u', api_key: 'k' } }] });
    await expect(notifications.dispatchOne()).resolves.toEqual({ sent: 0, reason: 'DISABLED' });
    query.mockResolvedValueOnce({ rows: [{ is_active: true, credentials_json: { username: 'u' } }] });
    await expect(notifications.dispatchOne()).resolves.toEqual({ sent: 0, reason: 'DISABLED' });
    expect(withTransaction).not.toHaveBeenCalled();
});

test('an empty outbox is reported without calling the provider', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_active: true, credentials_json: { username: 'u', api_key: 'cipher' } }] });
    client.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(notifications.dispatchOne()).resolves.toEqual({ sent: 0, reason: 'EMPTY' });
    expect(axios.post).not.toHaveBeenCalled();
});

test('a claimed message is sent once and marked with the provider reference', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_active: true, credentials_json: { username: 'at-user', api_key: 'cipher', sender_id: 'HOTSPOT', environment: 'production' } }] });
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'notification-1', recipient: '254700000001', body: 'Hello' }] });
    client.query.mockResolvedValueOnce({});
    axios.post.mockResolvedValue({ data: { SMSMessageData: { Recipients: [{ messageId: 'ATXid_1' }] } } });
    query.mockResolvedValueOnce({});

    await expect(notifications.dispatchOne()).resolves.toEqual({ sent: 1 });
    expect(axios.post.mock.calls[0][0]).toBe('https://api.africastalking.com/version1/messaging');
    expect(axios.post.mock.calls[0][1]).toContain('username=at-user');
    expect(axios.post.mock.calls[0][1]).toContain('to=%2B254700000001');
    expect(axios.post.mock.calls[0][1]).toContain('message=Hello');
    expect(axios.post.mock.calls[0][2].headers.apiKey).toBe('plain:cipher');
    expect(axios.post.mock.calls[0][2].maxRedirects).toBeUndefined();
    expect(client.query.mock.calls[1][1]).toEqual(['notification-1']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("status = 'SENT'"), ['ATXid_1', 'notification-1']);
});

test('a rejected message becomes FAILED without logging recipient or body', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_active: true, credentials_json: { username: 'at-user', api_key: 'cipher' } }] });
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'notification-2', recipient: '254700000002', body: 'Private balance' }] });
    client.query.mockResolvedValueOnce({});
    axios.post.mockRejectedValue(Object.assign(new Error('rejected 254700000002 Private balance'), { code: 'ERR_BAD' }));
    query.mockResolvedValueOnce({});

    await expect(notifications.dispatchOne()).resolves.toEqual({ sent: 0, reason: 'FAILED' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("status = 'FAILED'"), ['notification-2']);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('254700000002');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('Private balance');
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ notification_id: 'notification-2' });
});

test('a provider response without a message id is treated as a failure', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_active: true, credentials_json: { username: 'at-user', api_key: 'cipher' } }] });
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'notification-3', recipient: '254700000003', body: 'Hello' }] });
    client.query.mockResolvedValueOnce({});
    axios.post.mockResolvedValue({ data: { SMSMessageData: { Recipients: [{}] } } });
    query.mockResolvedValueOnce({});

    await expect(notifications.dispatchOne()).resolves.toEqual({ sent: 0, reason: 'FAILED' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("status = 'FAILED'"), ['notification-3']);
});

test('a pass stops at its batch limit', async () => {
    query.mockImplementation(async sql => sql.includes('FROM gateways_config')
        ? { rows: [{ is_active: true, credentials_json: { username: 'u', api_key: 'k' } }] }
        : {});
    client.query.mockImplementation(async sql => sql.includes('SELECT id, recipient, body')
        ? { rowCount: 1, rows: [{ id: 'notification-1', recipient: '254700000001', body: 'Hello' }] }
        : {});
    axios.post.mockResolvedValue({ data: { SMSMessageData: { Recipients: [{ messageId: 'ATXid_1' }] } } });

    await expect(notifications.runPass()).resolves.toEqual({ sent: 20, reason: 'BATCH_LIMIT' });
    expect(axios.post).toHaveBeenCalledTimes(20);
});

test('a pass stops when delivery is disabled or the queue empties', async () => {
    query.mockImplementation(async sql => sql.includes('FROM gateways_config')
        ? { rows: [{ is_active: true, credentials_json: { username: 'u', api_key: 'k' } }] }
        : {});
    client.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(notifications.runPass()).resolves.toEqual({ sent: 0, reason: 'EMPTY' });

    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    await expect(notifications.runPass()).resolves.toEqual({ sent: 0, reason: 'DISABLED' });
});

test('subscriber message history is paged newest first', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'notification-1', kind: 'INVOICE_ISSUED' }] });
    await expect(notifications.listForSubscriber('subscriber-1', 10, 20)).resolves.toHaveLength(1);
    expect(query.mock.calls[0][1]).toEqual(['subscriber-1', 10, 20]);
    expect(query.mock.calls[0][0]).toContain('ORDER BY created_at DESC');
});
