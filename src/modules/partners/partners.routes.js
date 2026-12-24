const express = require('express');
const env = require('../../config/env');
const logger = require('../../infra/logger');
const mailer = require('../../integrations/email'); // module object so tests can stub sendEmail
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler, HttpError } = require('../../shared/http');
const PartnerEnquiry = require('./partnerEnquiry.model');

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?\d{10,15}$/; // mobile or landline, with or without the country code
const text = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

// POST /api/partners/enquiries { name, email, phone }  (public: the website's partner form)
// List them with scripts/partner-enquiries.js. Also emailed to PARTNER_INBOX when that is set.
router.post(
  '/enquiries',
  rateLimit({ name: 'partner-enquiry', max: 5, windowSec: 10 * 60 }),
  asyncHandler(async (req, res) => {
    const name = text(req.body?.name);
    const email = text(req.body?.email).toLowerCase();
    const phone = text(req.body?.phone).replace(/[\s().-]/g, '');
    if (!name) throw new HttpError(400, 'Please enter your name');
    if (name.length > 80) throw new HttpError(400, 'Keep your name under 80 characters');
    if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'Please enter a valid email address');
    if (!PHONE_RE.test(phone)) throw new HttpError(400, 'Please enter a valid phone number, with the area code');

    // The first entry wins, so nobody can overwrite a business's details by
    // typing its email. The answer is the same either way.
    const { upsertedCount } = await PartnerEnquiry.updateOne(
      { email },
      { $setOnInsert: { name, email, phone } },
      { upsert: true }
    );
    if (upsertedCount && env.email.partnerInbox) {
      // Already saved, so a mail problem must not fail the request.
      mailer
        .sendEmail({
          to: env.email.partnerInbox,
          subject: 'New TripTape partner enquiry',
          text: `${name}\n${email}\n${phone}\n\nSent from the website's partner form.`,
        })
        .catch((err) => logger.warn(`[partners] enquiry email failed: ${err.message}`));
    }
    res.status(201).json({ message: 'Thanks! We will be in touch.' });
  })
);

module.exports = router;
