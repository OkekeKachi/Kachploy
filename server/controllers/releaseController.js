'use strict';

const releaseService = require('../services/releaseService');
const releaseWorkspaceService = require('../services/releaseWorkspaceService');
const releaseEligibilityService = require('../services/releaseEligibilityService');
const releaseOrchestrationService = require('../services/releaseOrchestrationService');
const releaseReconciliationService = require('../services/releaseReconciliationService');
const releaseTransferFinalizeService = require('../services/releaseTransferFinalizeService');
const payoutAccountService = require('../services/payoutAccountService');
const { createPaystackProvider } = require('../services/paystackProvider');
const { PaystackTransferSafetyError } = require('../services/paystackTransferService');
const {
    PaystackHttpError,
    PaystackTransportError,
} = require('../services/paystackTransferClient');
const { PaystackConfigurationError, getSecretKey } = require('../config/paystack');

const getProvider = (req) => {
    if (req.app.locals.releaseProvider) {
        return req.app.locals.releaseProvider;
    }
    getSecretKey();
    return createPaystackProvider();
};

const sendRecoveryError = (res, error, fallbackMessage) => {
    if (error instanceof releaseReconciliationService.ReleaseReconciliationError) {
        const statusByCode = {
            RELEASE_RECONCILIATION_NOT_FOUND: 404,
            RELEASE_RECONCILIATION_FORBIDDEN: 403,
            RELEASE_RECONCILIATION_INVALID: 400,
            RELEASE_RECONCILIATION_STATE: 409,
            RELEASE_RECONCILIATION_ENVIRONMENT_MISMATCH: 409,
        };
        return res
            .status(statusByCode[error.code] || 409)
            .json({ message: error.message, code: error.code });
    }
    return sendReleaseError(res, error, fallbackMessage);
};

const sendReleaseError = (res, error, fallbackMessage) => {
    if (error instanceof PaystackConfigurationError) {
        return res.status(503).json({ message: 'Payments are not configured on this server' });
    }

    if (error instanceof releaseWorkspaceService.ReleaseWorkspaceError) {
        const status = error.code === 'RELEASE_WORKSPACE_NOT_FOUND' ? 404 : 400;
        return res.status(status).json({ message: error.message });
    }

    if (error instanceof releaseService.ReleaseValidationError) {
        if (error.code === 'RELEASE_NOT_FOUND') {
            return res.status(404).json({ message: 'Release not found' });
        }
        if (
            error.code === 'RELEASE_NOT_ELIGIBLE' ||
            error.code === 'RELEASE_LIVE_PAYOUTS_DISABLED' ||
            error.code === 'RELEASE_NOT_AWAITING_OTP' ||
            error.code === 'RELEASE_TRANSFER_CODE_MISSING'
        ) {
            return res.status(409).json({ message: error.message });
        }
        return res.status(400).json({ message: error.message });
    }

    if (error instanceof payoutAccountService.PayoutAccountValidationError) {
        return res.status(409).json({ message: error.message });
    }

    if (error instanceof payoutAccountService.PayoutAccountProviderError) {
        return res.status(502).json({
            message: error.message || 'Failed to verify the payout account with Paystack',
        });
    }

    if (error instanceof PaystackTransferSafetyError) {
        if (
            error.code === 'RELEASE_TRANSFER_OTP_INVALID'
        ) {
            return res.status(400).json({ message: error.message });
        }
        return res.status(409).json({ message: error.message });
    }

    if (error instanceof PaystackHttpError) {
        if (error.operation === 'finalizeTransfer') {
            if (error.statusCode === 400 || error.statusCode === 422) {
                return res.status(400).json({
                    message: 'Paystack rejected the transfer OTP',
                });
            }
            return res.status(502).json({
                message: 'Paystack rejected the transfer finalization',
            });
        }
        return res.status(502).json({
            message: 'Paystack could not complete the release transfer',
        });
    }

    if (error instanceof PaystackTransportError) {
        return res.status(502).json({
            message:
                'Could not confirm the transfer finalization; reconcile before retrying',
        });
    }

    console.error(fallbackMessage, error);
    return res.status(500).json({ message: 'Failed to process release request' });
};

const createRelease = async (req, res) => {
    const { targetType, targetId } = req.body || {};
    const { employmentId } = req.releaseTarget;

    try {
        const eligibility = await releaseEligibilityService.getReleaseEligibility(employmentId);

        if (targetType === 'milestone') {
            const milestoneTasks = eligibility.tasks.filter(
                (task) => task.milestoneId === targetId
            );
            if (
                milestoneTasks.length === 0
                || milestoneTasks.some((task) => task.status !== 'eligible')
            ) {
                return res.status(409).json({
                    message: 'This milestone is not eligible for release',
                    reason: milestoneTasks[0]?.reason || 'work_not_eligible',
                });
            }
        } else if (eligibility.status !== 'eligible') {
            return res.status(409).json({
                message: 'This contract is not eligible for release',
                reason: eligibility.reason,
            });
        }

        const result = await releaseService.createReleaseRequest({ targetType, targetId });
        return res.status(result.created ? 201 : 200).json({
            release: result.release,
            created: result.created,
        });
    } catch (error) {
        return sendReleaseError(res, error, 'Error creating release request:');
    }
};

const getRelease = async (req, res) => res.status(200).json({ release: req.release });

const getWorkspace = async (req, res) => {
    try {
        const workspace = await releaseWorkspaceService.getReleaseWorkspace(
            req.employment.id,
            req.user.uid
        );
        return res.status(200).json(workspace);
    } catch (error) {
        return sendReleaseError(res, error, 'Error reading release workspace:');
    }
};

const approveRelease = async (req, res) => {
    const release = req.release;

    if (release.status === 'succeeded') {
        return res.status(200).json({ submitted: false, release, outcome: 'succeeded' });
    }
    if (release.status === 'in_flight') {
        return res.status(200).json({ submitted: false, release, reason: 'in_flight' });
    }
    if (release.status !== 'requested') {
        return res.status(409).json({
            message: 'This release cannot be approved in its current state',
            status: release.status,
        });
    }

    try {
        const confirmed = await payoutAccountService.confirmPayoutAccountForApproval(
            release.employeeId,
            req.body && req.body.confirmPayoutAccount
        );
        if (!confirmed.confirmed) {
            const message = confirmed.reason === 'PAYOUT_ACCOUNT_MISSING'
                ? 'The employee must add a payout account before this release can be approved'
                : 'Confirm the displayed payout destination before approving this release';
            return res.status(409).json({
                message,
                code: confirmed.reason,
                payoutAccount: confirmed.payoutAccount,
            });
        }

        const provider = getProvider(req);
        const result = await releaseOrchestrationService.submitReleaseAttempt(release.id, {
            provider,
            payoutAccount: confirmed.account,
        });

        return res.status(200).json({
            submitted: result.submitted,
            outcome: result.outcome,
            release: result.release || release,
            ...(result.reason ? { reason: result.reason } : {}),
        });
    } catch (error) {
        return sendReleaseError(res, error, 'Error approving release:');
    }
};

const reconcileRelease = async (req, res) => {
    const release = req.release;

    if (!['in_flight', 'needs_review', 'failed', 'succeeded'].includes(release.status)) {
        return res.status(409).json({
            message: 'This release cannot be reconciled in its current state',
            status: release.status,
        });
    }

    try {
        const provider = getProvider(req);
        const result = await releaseReconciliationService.reconcileRelease(release.id, {
            provider,
        });
        return res.status(200).json(result);
    } catch (error) {
        return sendReleaseError(res, error, 'Error reconciling release:');
    }
};

const finalizeReleaseTransfer = async (req, res) => {
    const { otp } = req.body || {};

    try {
        const provider = getProvider(req);
        const result =
            await releaseTransferFinalizeService.finalizeReleaseTransfer(
                req.params.releaseId,
                { otp },
                {
                    provider,
                    actor: { uid: req.user.uid },
                    source: 'admin-transfer-finalize',
                }
            );
        return res.status(200).json(result);
    } catch (error) {
        return sendReleaseError(res, error, 'Error finalizing release transfer:');
    }
};

const actorFor = (req) => ({
    uid: req.user.uid,
    admin: req.user.admin === true,
});

const resolveReleaseByAdmin = async (req, res) => {
    const { outcome, reason, evidence } = req.body || {};

    if (outcome !== 'failed') {
        return res.status(409).json({
            message: 'Only an explicitly failed outcome can be recorded by an administrator; success requires provider verification',
            code: 'RELEASE_RECONCILIATION_UNSUPPORTED_OUTCOME',
        });
    }

    try {
        const result = await releaseReconciliationService.resolveReleaseByAdmin(
            req.params.releaseId,
            { outcome: 'failed', reason, evidence },
            actorFor(req)
        );
        return res.status(200).json({ message: 'Release marked as failed', ...result });
    } catch (error) {
        return sendRecoveryError(res, error, 'Error resolving release:');
    }
};

const retryReleaseByAdmin = async (req, res) => {
    const { reason, evidence, confirmPayoutAccount } = req.body || {};
    const actor = actorFor(req);

    try {
        const inspection = await releaseReconciliationService.inspectRelease(
            actor,
            req.params.releaseId
        );
        if (inspection.release.status !== 'failed') {
            return res.status(409).json({
                message: `Release cannot be retried in its current state (${inspection.release.status})`,
                code: 'RELEASE_RECONCILIATION_STATE',
            });
        }
        if (!inspection.currentAttempt || inspection.currentAttempt.status !== 'failed') {
            return res.status(409).json({
                message: 'Only a definitively failed transfer can be retried',
                code: 'RELEASE_RECONCILIATION_STATE',
            });
        }

        const confirmed = await payoutAccountService.confirmPayoutAccountForApproval(
            inspection.release.employeeId,
            confirmPayoutAccount
        );
        if (!confirmed.confirmed) {
            return res.status(409).json({
                message: 'Confirm the displayed payout destination before retrying this release',
                code: confirmed.reason,
                payoutAccount: confirmed.payoutAccount,
            });
        }

        const authorization = await releaseReconciliationService.authorizeRetry(
            req.params.releaseId,
            { reason, evidence },
            actor
        );
        const submitted = await releaseOrchestrationService.submitReleaseAttempt(
            req.params.releaseId,
            {
                provider: getProvider(req),
                payoutAccount: confirmed.account,
                retryActorUid: actor.uid,
                attemptNumber: authorization.nextAttemptNumber,
            }
        );

        if (!submitted.submitted) {
            return res.status(409).json({
                message: 'The retry was not claimed',
                code: 'RELEASE_RECOVERY_NOT_CLAIMED',
                reason: submitted.reason,
                release: submitted.release,
            });
        }

        return res.status(200).json({
            message: 'Failed transfer retry submitted for verification',
            authorized: true,
            authorization: {
                attemptNumber: authorization.attemptNumber,
                nextAttemptNumber: authorization.nextAttemptNumber,
            },
            submitted,
        });
    } catch (error) {
        return sendRecoveryError(res, error, 'Error retrying release:');
    }
};

module.exports = {
    createRelease,
    getRelease,
    getWorkspace,
    approveRelease,
    reconcileRelease,
    finalizeReleaseTransfer,
    resolveReleaseByAdmin,
    retryReleaseByAdmin,
};
