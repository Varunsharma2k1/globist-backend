/**
 * Builds the Express app (no listening, no DB connect) so it can be used by
 * the long-running server and the tests alike.
 */
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const env = require('./config/env');
const requestId = require('./shared/middleware/requestId');
const rateLimit = require('./shared/middleware/rateLimit');
const sanitize = require('./shared/middleware/sanitize');
const errorHandler = require('./shared/middleware/errorHandler');
const modules = require('./modules');
const apiStats = require('./modules/admin/apiStats');
const { webhookRouter } = require('./modules/payments/payments.routes');

const app = express();
app.set('trust proxy', 1); // behind Cloudflare / ALB
app.disable('x-powered-by');

app.use(requestId);
app.use('/api', apiStats.middleware); // request counts for the admin area
// Security headers (HSTS, nosniff, frame-deny, ...). The API serves no HTML, so no CSP needed.
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: env.corsOrigins, credentials: true }));

// Raw-body routes must come before the JSON parser.
app.use('/api/payments', webhookRouter);

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(sanitize);
app.use('/api', rateLimit({ name: 'api' }));

// Local media (dev / until R2 is configured). In prod the CDN serves these.
// The raw bucket is PRIVATE (chat photos, unprocessed uploads): never served
// as plain files. Chat photos go out through expiring signed links instead.
app.use('/uploads/raw', (req, res) => res.status(404).end());
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads'), { maxAge: '1d' }));

for (const [mount, router] of modules) app.use(mount, router);

app.use('/api', (req, res) => res.status(404).json({ message: 'Not found', requestId: req.id }));
app.use(errorHandler);

module.exports = app;
