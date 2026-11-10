'use strict';

const crypto = require('crypto');

// Accept caller-supplied correlation IDs only when they are short, printable
// and delimiter-free, so a request header cannot poison logs or response
// headers. Anything else gets a fresh UUID.
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,99}$/;

/**
 * Assigns req.id and echoes it in X-Request-Id. Runs before pino-http so every
 * access log line and error response can be correlated.
 */
function requestContext(req, res, next) {
    const incoming = req.get('x-request-id');
    req.id = REQUEST_ID.test(incoming || '') ? incoming : crypto.randomUUID();
    res.set('X-Request-Id', req.id);
    next();
}

module.exports = { requestContext, REQUEST_ID };
