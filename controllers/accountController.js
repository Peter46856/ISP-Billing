'use strict';
async function changePassword(req, res) {
    if (!require('../utils/tenantContext').enabled()) return res.status(503).json({ error: 'Database-backed accounts require multi-ISP mode.' });
    try {
        await require('../services/tenantIdentity').changeOwnPassword(req.admin.uid, req.body?.current_password, req.body?.password);
        return res.json({ changed: true, sign_in_required: true });
    } catch (err) { return res.status(err.status || 500).json({ error: err.status ? err.message : 'Password change failed.' }); }
}
module.exports = { changePassword };
