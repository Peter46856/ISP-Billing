'use strict';

const logger = require('../utils/logger');

function body(req, error, code) {
    return {
        error,
        code,
        ...(req.id ? { requestId: req.id } : {}),
    };
}

function notFoundHandler(req, res) {
    res.status(404).json(body(req, 'Not found.', 'NOT_FOUND'));
}

/**
 * Central error boundary. Known body-parser failures become 4xx responses with
 * a stable code; everything else is logged with the request id and returned as
 * a generic 500 so internal details never reach the client.
 */
function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
    if (res.headersSent) return next(err);

    if (err.type === 'entity.too.large' || err.status === 413) {
        return res.status(413).json(body(req, 'Request body too large.', 'PAYLOAD_TOO_LARGE'));
    }
    if (err.type === 'entity.parse.failed') {
        return res.status(400).json(body(req, 'Invalid JSON body.', 'INVALID_JSON'));
    }
    if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
        return res.status(415).json(body(req, 'Unsupported request encoding.', 'UNSUPPORTED_ENCODING'));
    }
    if (err.type === 'request.aborted') {
        return res.status(400).json(body(req, 'Request aborted.', 'REQUEST_ABORTED'));
    }

    logger.error({ err, requestId: req.id }, '[UNHANDLED ERROR]');
    return res.status(500).json(body(req, 'Internal server error.', 'INTERNAL_ERROR'));
}

module.exports = { notFoundHandler, errorHandler };
