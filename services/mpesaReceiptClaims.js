 'use strict';
async function claimReceipt(client,receipt,channel){
    if(typeof receipt!=='string'||!receipt||receipt.length>100)throw new Error('A provider receipt is required.');
    const claimed=await client.query('INSERT INTO mpesa_receipt_claims(receipt_number,channel) VALUES($1,$2) ON CONFLICT(receipt_number) DO NOTHING RETURNING receipt_number',[receipt,channel]);
    if(claimed.rowCount!==1)throw Object.assign(new Error('M-Pesa receipt already belongs to another payment observation. Review before attempting another allocation.'),{status:409});
}
module.exports={claimReceipt};
