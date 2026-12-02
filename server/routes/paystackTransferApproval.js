'use strict';

const express = require('express');
const router = express.Router();
const paystackTransferApprovalController = require('../controllers/paystackTransferApprovalController');
const { webhookRateLimiter } = require('../middleware/rateLimit');

// Paystack's Server Approval URL. The caller is Paystack, not a signed-in user,
// so this route deliberately has no Firebase authentication. It only validates
// a claimed transfer against persisted records and records the decision; it
// never reconciles, completes, or pays the transfer.
router.post(
    '/',
    webhookRateLimiter,
    paystackTransferApprovalController.handleTransferApproval
);

module.exports = router;
