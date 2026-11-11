'use strict';
jest.mock('../services/c2bPayments', () => ({ allocateServiceFunds: jest.fn() }));
jest.mock('../services/serviceBilling', () => ({ reconcileAccess: jest.fn() }));
const { allocateServiceFunds } = require('../services/c2bPayments');
const { reconcileAccess } = require('../services/serviceBilling');
const { reactToServicePayment } = require('../services/accessReaction');

beforeEach(() => jest.resetAllMocks());

test('allocates receipts before reconciling access', async () => {
    const order = [];
    allocateServiceFunds.mockImplementation(async () => { order.push('allocate'); });
    reconcileAccess.mockImplementation(async () => { order.push('reconcile'); });
    await reactToServicePayment('svc');
    expect(allocateServiceFunds).toHaveBeenCalledWith('svc');
    expect(reconcileAccess).toHaveBeenCalledWith('svc');
    expect(order).toEqual(['allocate', 'reconcile']);
});

test('does nothing without a service id', async () => {
    await reactToServicePayment('');
    await reactToServicePayment(null);
    expect(allocateServiceFunds).not.toHaveBeenCalled();
    expect(reconcileAccess).not.toHaveBeenCalled();
});

test('logs and leaves the payment committed when the reaction fails', async () => {
    allocateServiceFunds.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(reactToServicePayment('svc')).resolves.toBeUndefined();
    expect(reconcileAccess).not.toHaveBeenCalled();
});
