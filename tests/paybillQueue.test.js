'use strict';

jest.mock('../db', () => ({ query: jest.fn() }));
const { query } = require('../db');
const { filters, listPayments } = require('../services/paybillQueue');

beforeEach(() => query.mockReset());

test('defaults to the review queue with paging', () => {
    expect(filters({})).toEqual({ status: 'REVIEW', q: '', limit: 50, offset: 0 });
});

test('accepts an upper-case search, an explicit status and paging', () => {
    expect(filters({ status: 'all', q: ' p1234567890 ', limit: '25', offset: '50' }))
        .toEqual({ status: 'ALL', q: 'P1234567890', limit: 25, offset: 50 });
});

test.each([
    [{ status: 'SOMETHING' }, 'Status must be'],
    [{ q: 'P1-2' }, 'Search must be'],
    [{ q: 'x'.repeat(101) }, 'Search must be'],
    [{ limit: 0 }, 'Limit must be'],
    [{ limit: 201 }, 'Limit must be'],
    [{ offset: -1 }, 'Offset must be'],
])('rejects invalid filter %j', (input, message) => {
    expect(() => filters(input)).toThrow(message);
});

test('the review filter and search are parameterized, not interpolated', async () => {
    query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ count: 0 }] })
        .mockResolvedValueOnce({ rows: [{ total: 0, review: 0, matched: 0, review_amount_minor: '0', oldest_review_at: null, stale_review: 0 }] });
    const result = await listPayments({ q: 'P17', limit: 10, offset: 20 }, 90);
    expect(result).toMatchObject({ total: 0, status: 'REVIEW', q: 'P17', limit: 10, offset: 20 });
    expect(result.summary).toEqual({
        total: 0, review: 0, matched: 0, review_amount_minor: '0',
        oldest_review_at: null, stale_review: 0, stale_after_minutes: 90,
    });
    const [pageSql, pageParams] = query.mock.calls[0];
    expect(pageSql).toContain("p.status = $1");
    expect(pageSql).toContain('p.account_reference LIKE $2');
    expect(pageSql).toContain('LIMIT $3 OFFSET $4');
    expect(pageParams).toEqual(['REVIEW', '%P17%', 10, 20]);
    const [, countParams] = query.mock.calls[1];
    expect(countParams).toEqual(['REVIEW', '%P17%']);
    expect(query.mock.calls[2][1]).toEqual([90]);
});

test('matched rows include the service and subscriber for review', async () => {
    query
        .mockResolvedValueOnce({ rows: [{ id: 'r1', billing_account: 'P0000000001', display_name: 'Customer' }] })
        .mockResolvedValueOnce({ rows: [{ count: 1 }] })
        .mockResolvedValueOnce({ rows: [{ total: 1, review: 0, matched: 1, review_amount_minor: '0', oldest_review_at: null, stale_review: 0 }] });
    const result = await listPayments({ status: 'MATCHED', limit: 50, offset: 0 }, 60);
    expect(result.payments[0]).toMatchObject({ billing_account: 'P0000000001', display_name: 'Customer' });
    expect(query.mock.calls[0][0]).toContain('LEFT JOIN subscriber_services');
    expect(query.mock.calls[0][0]).toContain('LEFT JOIN subscribers');
});
