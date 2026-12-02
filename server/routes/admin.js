const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const releaseController = require('../controllers/releaseController');
const { protect, requireAdmin } = require('../middleware/auth');

// STAGE 1. Every admin route is protected by BOTH guards, in this order: protect
// verifies the ID token and attaches its claims, requireAdmin then insists on the
// `admin === true` custom claim. No route here reads a stored role, and there is no
// bootstrap route that would let a caller grant itself the claim.
router.get('/disputes', protect, requireAdmin, adminController.listDisputes);
router.get('/reviews', protect, requireAdmin, adminController.listReviews);
router.get('/reviews/:taskId', protect, requireAdmin, adminController.getReview);
router.post('/reviews/:taskId/decision', protect, requireAdmin, adminController.decide);

// Completes a live transfer Paystack placed in the OTP state. The one-time code
// is sent to the Paystack account owner, so only an administrator can supply
// it. The route never echoes or stores the code.
router.post(
  '/releases/:releaseId/finalize-transfer',
  protect,
  requireAdmin,
  releaseController.finalizeReleaseTransfer
);

// Recovery for releases that cannot advance through the employer approval
// route: an unambiguous needs_review record may only be explicitly resolved
// as failed, after which the same admin may authorize one new attempt. Both
// routes are admin-only and the services record actor, reason, evidence and
// timestamps in the release audit trail.
router.post(
  '/releases/:releaseId/resolve',
  protect,
  requireAdmin,
  releaseController.resolveReleaseByAdmin
);
router.post(
  '/releases/:releaseId/retry',
  protect,
  requireAdmin,
  releaseController.retryReleaseByAdmin
);

module.exports = router;
