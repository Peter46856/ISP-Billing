'use strict';

process.env.OPS_HEALTH_TOKEN = 'attention-token-for-unit-tests-32';

jest.mock('../db', () => ({
    query: jest.fn(),
    healthCheck: jest.fn(),
    registryQuery: jest.fn(),
}));
jest.mock('../services/mikrotikService', () => ({ pingMikrotikRouter: jest.fn() }));

const express = require('express');
const request = require('supertest');
const { query } = require('../db');
const { getAttention } = require('../controllers/healthController');

function app() {
    const server = express();
    server.get('/health/attention', getAttention);
    return server;
}

function counts(review, provisioning, network, stalePaybill = 0) {
    query
        .mockResolvedValueOnce({ rows: [{ count: review }] })
        .mockResolvedValueOnce({ rows: [{ count: provisioning }] })
        .mockResolvedValueOnce({ rows: [{ count: network }] })
        .mockResolvedValueOnce({ rows: [{ count: stalePaybill }] });
}

beforeEach(() => query.mockReset());

test('clear queues return 200', async () => {
    counts(0, 0, 0);
    const response = await request(app())
        .get('/health/attention')
        .set('Authorization', 'Bearer attention-token-for-unit-tests-32');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
        attention: false,
        paymentEventsInReview: 0,
        provisioningFailed: 0,
        networkJobsFailed: 0,
        paybillReviewStale: 0,
    });
});

test('review events and failed network jobs return 503', async () => {
    counts(2, 0, 1);
    const response = await request(app())
        .get('/health/attention')
        .set('x-ops-token', 'attention-token-for-unit-tests-32');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
        attention: true,
        paymentEventsInReview: 2,
        provisioningFailed: 0,
        networkJobsFailed: 1,
    });
});

test('an old unmatched PayBill confirmation raises attention', async () => {
    counts(0, 0, 0, 3);
    const response = await request(app())
        .get('/health/attention')
        .set('x-ops-token', 'attention-token-for-unit-tests-32');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ attention: true, paybillReviewStale: 3 });
    expect(query.mock.calls[3][0]).toContain("status = 'REVIEW'");
    expect(query.mock.calls[3][1]).toEqual([60]);
});

test('a wrong token is rejected before the database is queried', async () => {
    const response = await request(app()).get('/health/attention').set('Authorization', 'Bearer nope');
    expect(response.status).toBe(401);
    expect(query).not.toHaveBeenCalled();
});
