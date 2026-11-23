'use strict';

jest.mock('../db', () => ({ query: jest.fn() }));

const { query } = require('../db');
const reporting = require('../services/reporting');
const controller = require('../controllers/reportController');

const now = Date.parse('2026-11-19T12:34:56.000Z');

function response() {
    const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnThis(),
    };
    return res;
}

beforeEach(() => jest.resetAllMocks());

test('report windows default to the last 365 days and use exclusive UTC bounds', () => {
    const range = reporting.normalizeRange({}, now);
    expect(range).toEqual({
        from: '2025-11-20',
        to: '2026-11-19',
        fromTs: '2025-11-20T00:00:00.000Z',
        toTs: '2026-11-20T00:00:00.000Z',
    });
});

test('report windows accept explicit dates and reject invalid or oversized ranges', () => {
    expect(reporting.normalizeRange({ from: '2026-01-01', to: '2026-01-31' }, now)).toMatchObject({
        from: '2026-01-01', to: '2026-01-31', toTs: '2026-02-01T00:00:00.000Z',
    });
    expect(() => reporting.normalizeRange({ from: '2026-02-30', to: '2026-03-01' }, now)).toThrow('start date');
    expect(() => reporting.normalizeRange({ from: '2026-12-01', to: '2026-11-01' }, now)).toThrow('on or before');
    expect(() => reporting.normalizeRange({ from: '2010-01-01', to: '2026-01-01' }, now)).toThrow('cannot exceed');
});

test('CSV cells are quoted, escaped and protected against spreadsheet formulas', () => {
    expect(reporting.csvCell('Ada, Wanjiku')).toBe('"Ada, Wanjiku"');
    expect(reporting.csvCell('say "hello"')).toBe('"say ""hello"""');
    expect(reporting.csvCell('=SUM(A1)')).toBe('"\'=SUM(A1)"');
    expect(reporting.csvCell('+254712345678')).toBe('"\'+254712345678"');
    expect(reporting.csvCell(1500)).toBe('"1500"');
    expect(reporting.csvCell(null)).toBe('""');
});

test('CSV output contains a header row, CRLF lines and no stray quote breaks', () => {
    const columns = [{ header: 'Name', key: 'name' }, { header: 'Total', key: 'total' }];
    const csv = reporting.toCsv(columns, [
        { name: 'Ada "A"', total: '1500.00' },
        { name: 'Wanjiku', total: '0.00' },
    ]);
    expect(csv).toBe('"Name","Total"\r\n"Ada ""A""","1500.00"\r\n"Wanjiku","0.00"\r\n');
});

test('report overview derives figures from balance views and orders aging buckets', async () => {
    query.mockResolvedValueOnce({ rows: [{ invoices: '3', invoiced_minor: '300000', collected_minor: '150000', credited_minor: '20000', outstanding_minor: '130000', paid_invoices: '1', partial_invoices: '1', unpaid_invoices: '1' }] })
        .mockResolvedValueOnce({ rows: [{ receipts: '2', received_minor: '200000', reversed_minor: '5000', unallocated_minor: '50000' }] })
        .mockResolvedValueOnce({ rows: [{ method: 'MPESA_DARAJA', receipts: '1', total_minor: '150000' }, { method: 'CASH_MANUAL', receipts: '1', total_minor: '50000' }] })
        .mockResolvedValueOnce({ rows: [{ bucket: '31-60', invoices: '1', outstanding_minor: '100000' }, { bucket: 'CURRENT', invoices: '2', outstanding_minor: '30000' }] })
        .mockResolvedValueOnce({ rows: [{ month: '2026-11', invoices: '3', invoiced_minor: '300000', collected_minor: '150000', credited_minor: '20000' }] });

    const range = reporting.normalizeRange({ from: '2026-11-01', to: '2026-11-19' }, now);
    const result = await reporting.overview(range);

    expect(query).toHaveBeenCalledTimes(5);
    expect(query.mock.calls[0][1]).toEqual([range.fromTs, range.toTs]);
    expect(query.mock.calls[0][0]).toContain('billing_invoice_balances');
    expect(query.mock.calls[1][0]).toContain('billing_receipt_balances');
    expect(query.mock.calls[3][0]).toContain('outstanding_minor > 0');
    expect(result.invoices).toMatchObject({ count: 3, invoicedMinor: '300000', collectedMinor: '150000', creditedMinor: '20000', outstandingMinor: '130000' });
    expect(result.receipts.netMinor).toBe('195000');
    expect(result.monthly[0].creditedMinor).toBe('20000');
    expect(result.aging.map(row => row.bucket)).toEqual(['CURRENT', '1-30', '31-60', '60+']);
    expect(result.aging[2]).toEqual({ bucket: '31-60', invoices: 1, outstandingMinor: '100000' });
    expect(result.methods[0]).toEqual({ method: 'MPESA_DARAJA', count: 1, totalMinor: '150000' });
});

test('CSV export is bounded, formats money and derives a dated filename', async () => {
    query.mockResolvedValueOnce({ rows: [{ invoice_number: 12, total_minor: '150000', payment_status: 'PARTIAL' }] });
    const range = reporting.normalizeRange({ from: '2026-11-01', to: '2026-11-19' }, now);
    const result = await reporting.exportRows('invoices', range);
    expect(query.mock.calls[0][1]).toEqual([range.fromTs, range.toTs, reporting.MAX_ROWS]);
    expect(query.mock.calls[0][0]).toContain('LIMIT $3');
    expect(result.filename).toBe('webcom-invoices-2026-11-01-to-2026-11-19.csv');
    expect(result.rows[0].total_minor).toBe('1500.00');
    await expect(reporting.exportRows('secrets', range)).rejects.toThrow('Unknown report type.');
});

test('credit notes have a bounded CSV export without changing collected totals', async () => {
    query.mockResolvedValueOnce({ rows: [{ created_at: '2026-11-20T00:00:00.000Z', category: 'GOODWILL', invoice_number: 12, subscriber_reference: 'SUB-1', display_name: 'Ada', amount_minor: '2000', reason: 'Approved service recovery' }] });
    const range = reporting.normalizeRange({ from: '2026-11-01', to: '2026-11-19' }, now);
    const result = await reporting.exportRows('credit_notes', range);
    expect(query.mock.calls[0][0]).toContain('billing_credit_notes');
    expect(query.mock.calls[0][1]).toEqual([range.fromTs, range.toTs, reporting.MAX_ROWS]);
    expect(result.filename).toBe('webcom-credit-notes-2026-11-01-to-2026-11-19.csv');
    expect(result.columns.map(column => column.header)).toContain('Amount (KES)');
    expect(result.rows[0].amount_minor).toBe('20.00');
});

test('report controller validates input and sends a UTF-8 CSV attachment', async () => {
    const bad = response();
    await controller.summary({ query: { from: '2026-12-01', to: '2026-11-01' } }, bad);
    expect(bad.status).toHaveBeenCalledWith(400);

    query.mockResolvedValueOnce({ rows: [] });
    const res = response();
    await controller.download({ query: { type: 'payments', from: '2026-11-01', to: '2026-11-19' } }, res);
    expect(res.set).toHaveBeenCalledWith('Content-Type', 'text/csv; charset=utf-8');
    expect(res.set).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="webcom-payments-2026-11-01-to-2026-11-19.csv"');
    expect(res.send.mock.calls[0][0]).toContain('\uFEFF"Created (UTC)"');
});
