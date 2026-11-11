'use strict';
jest.mock('../db',()=>({query:jest.fn(),withTransaction:jest.fn()}));
jest.mock('../services/tenantGateways',()=>({gateway:jest.fn()}));
jest.mock('../services/mpesaReceiptClaims',()=>({claimReceipt:jest.fn().mockResolvedValue()}));
jest.mock('../services/accessReaction',()=>({reactToServicePayment:jest.fn()}));
const {query,withTransaction}=require('../db');
const {gateway}=require('../services/tenantGateways');
const {reactToServicePayment}=require('../services/accessReaction');
const {minorUnits,receiveConfirmation}=require('../services/c2bPayments');
const {requireC2bSource}=require('../middleware/requireC2bSource');
const {reconcileAccess}=require('../services/serviceBilling');
let client;
const payload={TransID:'TESTRECEIPT01',BusinessShortCode:'123456',TransAmount:'100.00',BillRefNumber:'P1234567890ABCDEF',TransactionType:'Pay Bill'};
beforeEach(()=>{jest.resetAllMocks();client={query:jest.fn()};withTransaction.mockImplementation(fn=>fn(client));gateway.mockResolvedValue({shortcode:'123456'});query.mockResolvedValue({rowCount:0});});
test.each([['0.01','1'],['100.10','10010'],['9999999999.99','999999999999']])('exact decimal conversion %s', (input,expected)=>expect(minorUnits(input)).toBe(expected));
test.each(['0','-1','1e3','0.001',100,'10000000000.00'])('rejects unsafe amount %p',input=>expect(()=>minorUnits(input)).toThrow());
test('foreign shortcode cannot create a receipt',async()=>{await expect(receiveConfirmation({...payload,BusinessShortCode:'999'})).rejects.toMatchObject({status:403});expect(withTransaction).not.toHaveBeenCalled();});
test('confirmation replay returns prior ledger entry without new credit',async()=>{client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{shortcode:'123456',account_reference:payload.BillRefNumber,amount_minor:'10000'}]});const result=await receiveConfirmation(payload);expect(result.replayed).toBe(true);expect(client.query).toHaveBeenCalledTimes(2);expect(reactToServicePayment).not.toHaveBeenCalled();});
test('a matched PayBill confirmation allocates and reconciles access immediately',async()=>{
    client.query
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({rows:[]})
        .mockResolvedValueOnce({rows:[{id:'payment',receipt_number:payload.TransID,status:'REVIEW'}]})
        .mockResolvedValueOnce({rowCount:1,rows:[{id:'svc',subscriber_id:'sub',access_type:'PPPOE'}]})
        .mockResolvedValueOnce({rowCount:0})
        .mockResolvedValueOnce({rows:[{id:'receipt'}]})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
    const result=await receiveConfirmation(payload);
    expect(result.payment.status).toBe('MATCHED');
    expect(reactToServicePayment).toHaveBeenCalledWith('svc');
});
test('conflicting receipt replay cannot change amount',async()=>{client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{shortcode:'123456',account_reference:payload.BillRefNumber,amount_minor:'5000'}]});await expect(receiveConfirmation(payload)).rejects.toMatchObject({status:409});});
test('empty source list fails closed and exact matching rejects prefix spoofing',()=>{const old=process.env.MPESA_C2B_TRUSTED_IPS,res={status:jest.fn().mockReturnThis(),json:jest.fn()},next=jest.fn();try{delete process.env.MPESA_C2B_TRUSTED_IPS;requireC2bSource({ip:'196.201.1.2'},res,next);expect(res.status).toHaveBeenCalledWith(503);process.env.MPESA_C2B_TRUSTED_IPS='196.201.1.2';requireC2bSource({ip:'196.201.1.20'},res,next);expect(next).not.toHaveBeenCalled();requireC2bSource({ip:'::ffff:196.201.1.2'},res,next);expect(next).toHaveBeenCalledTimes(1);}finally{if(old===undefined)delete process.env.MPESA_C2B_TRUSTED_IPS;else process.env.MPESA_C2B_TRUSTED_IPS=old;}});
test.each([[true,true,'DISABLE','HOLD'],[false,true,'ENABLE','PAID'],[false,false,'RESTRICT','RESTRICTED']])('manual hold %s and paid %s queue %s',async(hold,paid,operation,target)=>{client.query.mockResolvedValueOnce({rows:[{enabled:true,manual_hold:hold,paid,applied_mode:'UNKNOWN',status:'ACTIVE'}]}).mockResolvedValueOnce({rowCount:0}).mockResolvedValueOnce({rows:[{id:'job'}]}).mockResolvedValue({});await reconcileAccess('service');expect(client.query.mock.calls.find(([sql])=>sql.startsWith('INSERT INTO service_network_jobs'))[1]).toEqual(['service',operation,target]);});
test('an administrative hold still disconnects a paid service after the manual hold is cleared', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ enabled: true, manual_hold: false, admin_disabled: true, paid: true, applied_mode: 'UNKNOWN', status: 'ACTIVE' }] }).mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rows: [{ id: 'job' }] }).mockResolvedValue({});
    await reconcileAccess('service');
    expect(client.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO service_network_jobs'))[1]).toEqual(['service', 'DISABLE', 'HOLD']);
});
test('unpaid service with a DISCONNECT policy fully disables and records the disconnected target',async()=>{
    client.query.mockResolvedValueOnce({rows:[{enabled:true,manual_hold:false,admin_disabled:false,paid:false,depletion_action:'DISCONNECT',applied_mode:'RESTRICTED',status:'ACTIVE'}]})
        .mockResolvedValueOnce({rowCount:0}).mockResolvedValueOnce({rows:[{id:'job'}]}).mockResolvedValue({});
    await reconcileAccess('service');
    expect(client.query.mock.calls.find(([sql])=>sql.startsWith('INSERT INTO service_network_jobs'))[1]).toEqual(['service','DISABLE','DISCONNECTED']);
    expect(client.query.mock.calls.find(([sql])=>sql.startsWith('UPDATE subscriber_services'))[1]).toEqual(['SUSPEND_PENDING','service']);
});
test('unpaid service with the default restrict policy keeps renewal access',async()=>{
    client.query.mockResolvedValueOnce({rows:[{enabled:true,manual_hold:false,admin_disabled:false,paid:false,depletion_action:'RESTRICT',applied_mode:'PAID',status:'ACTIVE'}]})
        .mockResolvedValueOnce({rowCount:0}).mockResolvedValueOnce({rows:[{id:'job'}]}).mockResolvedValue({});
    await reconcileAccess('service');
    expect(client.query.mock.calls.find(([sql])=>sql.startsWith('INSERT INTO service_network_jobs'))[1]).toEqual(['service','RESTRICT','RESTRICTED']);
});
test('savePolicy persists the depletion action and defaults it to restrict',async()=>{
    const {savePolicy}=require('../services/serviceBilling');
    const serviceId='12345678-1234-4234-8234-123456789014';
    const base={enabled:true,cycle_days:30,tax_bps:0,restricted_profile:'billing-renewal',restricted_rate:'128k/128k',network_reviewed:true,reason:'Approved by the ISP owner'};
    client.query.mockResolvedValueOnce({rows:[{id:serviceId,status:'ACTIVE',access_type:'PPPOE',service_id:'config'}]})
        .mockResolvedValueOnce({rowCount:0}).mockResolvedValueOnce({rows:[{applied_mode:'UNKNOWN'}]})
        .mockResolvedValueOnce({}).mockResolvedValueOnce({});
    await savePolicy(serviceId,{...base,depletion_action:'DISCONNECT'},'operator');
    const insert=client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO service_billing_policies'));
    expect(insert[1][6]).toBe('DISCONNECT');
    client.query.mockReset();
    client.query.mockResolvedValueOnce({rows:[{id:serviceId,status:'ACTIVE',access_type:'PPPOE',service_id:'config'}]})
        .mockResolvedValueOnce({rowCount:0}).mockResolvedValueOnce({rows:[{applied_mode:'UNKNOWN'}]})
        .mockResolvedValueOnce({}).mockResolvedValueOnce({});
    await savePolicy(serviceId,base,'operator');
    expect(client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO service_billing_policies'))[1][6]).toBe('RESTRICT');
});
test('savePolicy rejects an unknown depletion action before opening a transaction',async()=>{
    const {savePolicy}=require('../services/serviceBilling');
    await expect(savePolicy('12345678-1234-4234-8234-123456789014',{enabled:true,cycle_days:30,tax_bps:0,restricted_profile:'billing-renewal',restricted_rate:'128k/128k',depletion_action:'DELETE',network_reviewed:true,reason:'Approved by the ISP owner'},'operator')).rejects.toMatchObject({status:400});
    expect(withTransaction).not.toHaveBeenCalled();
});
test('savePolicy refuses to disable automation while disconnected',async()=>{
    const {savePolicy}=require('../services/serviceBilling');
    const serviceId='12345678-1234-4234-8234-123456789014';
    client.query.mockResolvedValueOnce({rows:[{id:serviceId,status:'ACTIVE',access_type:'PPPOE',service_id:'config'}]})
        .mockResolvedValueOnce({rowCount:0}).mockResolvedValueOnce({rows:[{applied_mode:'DISCONNECTED'}]});
    await expect(savePolicy(serviceId,{enabled:false,cycle_days:30,tax_bps:0,restricted_profile:'billing-renewal',restricted_rate:'128k/128k',network_reviewed:true,reason:'Approved by the ISP owner'},'operator')).rejects.toMatchObject({status:409});
});
test('terminal router failure requires review rather than endlessly requeuing',async()=>{client.query.mockResolvedValueOnce({rows:[{enabled:true,manual_hold:false,paid:true,applied_mode:'UNKNOWN',status:'ERROR'}]}).mockResolvedValueOnce({rowCount:0});await reconcileAccess('service');expect(client.query.mock.calls.some(([sql])=>sql.startsWith('INSERT'))).toBe(false);});

test('settlement still records an unmatched receipt when new gateway charges are disabled',async()=>{
 query.mockResolvedValue({rowCount:1,rows:[{shortcode:'123456'}]});gateway.mockRejectedValue(new Error('Disabled gateway'));
 client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{id:'payment',receipt_number:payload.TransID,status:'REVIEW'}]}).mockResolvedValueOnce({rowCount:0});
 const result=await receiveConfirmation(payload);expect(result.payment.status).toBe('REVIEW');expect(gateway).not.toHaveBeenCalled();
});
