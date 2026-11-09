'use strict';
jest.mock('../services/mikrotikClient',()=>({getMikrotikClient:jest.fn()}));
const {getMikrotikClient}=require('../services/mikrotikClient');
const {createOrUpdateMikrotikUser}=require('../services/mikrotikService');
let client;
beforeEach(()=>{jest.resetAllMocks();client={get:jest.fn().mockResolvedValue({status:200,data:[]}),post:jest.fn().mockResolvedValue({status:201,data:{'.id':'new'}}),patch:jest.fn().mockResolvedValue({status:200,data:{'.id':'old'}})};getMikrotikClient.mockResolvedValue(client);});
test('Hotspot data quota reaches RouterOS without losing bigint precision',async()=>{await createOrUpdateMikrotikUser('voucher','password','plan',60,'tx','9007199254740993');expect(client.post.mock.calls[0][1]).toMatchObject({'limit-uptime':'60m','limit-bytes-total':'9007199254740993'});});
test('no purchased byte quota explicitly sets unlimited without inheriting a previous cap',async()=>{client.get.mockResolvedValue({status:200,data:[{'.id':'old',name:'voucher'}]});await createOrUpdateMikrotikUser('voucher','password','plan',60,'tx',null);expect(client.patch.mock.calls[0][1]['limit-bytes-total']).toBe('0');});
test.each(['-1','1.2','9223372036854775808'])('unsafe Hotspot byte quota %s never reaches router',async cap=>{await expect(createOrUpdateMikrotikUser('voucher','password','plan',60,'tx',cap)).rejects.toThrow('byte limit');expect(getMikrotikClient).not.toHaveBeenCalled();});
