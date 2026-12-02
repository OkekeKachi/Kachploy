'use strict';

/**
 * Completes a Paystack transfer that was initiated into the `otp` state.
 *
 * Paystack sends the one-time code to the account owner when OTP transfer
 * approval is enabled. Only an authenticated administrator can submit it; the
 * OTP is forwarded to Paystack immediately, never persisted, logged or echoed.
 *
 * The finalization response is NOT treated as the authoritative outcome. After
 * the provider accepts the code, the release is reconciled through the normal
 * lookup path, so local state still moves only on a verified provider result.
 */

const clock = require('../config/clock');
const {
    isValidDocumentId,
    releaseAttemptId,
    releaseEventId,
} = require('../config/release');
const releaseRepository = require('../repositories/releaseRepository');
const releaseEventRepository = require('../repositories/releaseEventRepository');
const releaseReconciliationService = require('./releaseReconciliationService');
const transferService = require('./paystackTransferService');
const { ReleaseValidationError } = require('./releaseService');

const FINALIZABLE_STATUSES = Object.freeze(['in_flight', 'needs_review']);

const fail = (message, code) => {
    throw new ReleaseValidationError(message, code);
};

const safeText = (value) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;

const loadRelease = async (releaseId) => {
    if (!isValidDocumentId(releaseId)) {
        fail('releaseId must be a valid document id', 'RELEASE_INVALID_REQUEST');
    }
    const snapshot = await releaseRepository.getReleaseById(releaseId);
    if (!snapshot || !snapshot.exists) {
        fail(`release ${releaseId} was not found`, 'RELEASE_NOT_FOUND');
    }
    const release = { id: snapshot.id, ...snapshot.data() };
    if (release.releaseId !== releaseId) {
        fail('stored release identity is inconsistent', 'RELEASE_INCONSISTENT_RECORD');
    }
    return release;
};

const currentAttemptNumber = (release) => {
    if (Number.isSafeInteger(release.currentAttemptNumber)) {
        return release.currentAttemptNumber;
    }
    if (Number.isSafeInteger(release.attemptCount)) return release.attemptCount;
    return undefined;
};

const appendFinalizeEvent = async (release, attempt, finalized, options) => {
    const actorId =
        safeText(options.actor && options.actor.uid)
        || safeText(options.actor)
        || 'admin-transfer-finalize';

    return releaseEventRepository.appendEventIfAbsent(
        releaseEventId(release.id, `transfer_otp_submitted:${attempt.attemptNumber}`),
        {
            releaseId: release.id,
            attemptId: attempt.id,
            attemptNumber: attempt.attemptNumber,
            eventType: 'release_transfer_otp_submitted',
            providerReference: finalized.transferCode,
            providerStatus: finalized.status || null,
            outcome: finalized.outcome || 'unknown',
            actorId,
            source: safeText(options.source) || 'admin-transfer-finalize',
            createdAt: clock.now(),
        }
    );
};

const finalizeReleaseTransfer = async (releaseId, input = {}, options = {}) => {
    const release = await loadRelease(releaseId);

    if (!FINALIZABLE_STATUSES.includes(release.status)) {
        fail(
            `release cannot be finalized in its current state (${release.status})`,
            'RELEASE_NOT_AWAITING_OTP'
        );
    }

    const attemptNumber = currentAttemptNumber(release);
    if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) {
        fail('release has no transfer attempt to finalize', 'RELEASE_TRANSFER_CODE_MISSING');
    }

    const attemptSnapshot = await releaseRepository.getAttemptById(
        releaseAttemptId(releaseId, attemptNumber)
    );
    if (!attemptSnapshot.exists) {
        fail('release attempt was not found', 'RELEASE_TRANSFER_CODE_MISSING');
    }
    const attempt = { id: attemptSnapshot.id, ...attemptSnapshot.data() };

    const transferCode =
        safeText(attempt.providerReference)
        || safeText(release.lastProviderReference);
    if (!transferCode) {
        fail(
            'release has no Paystack transfer code to finalize',
            'RELEASE_TRANSFER_CODE_MISSING'
        );
    }

    const finalized = await transferService.finalizeTransfer({
        transferCode,
        otp: input.otp,
        providerEnvironment: release.providerEnvironment || 'test',
        client: options.client,
    });

    await appendFinalizeEvent(release, attempt, finalized, options);

    let reconciliation;
    try {
        reconciliation = await releaseReconciliationService.reconcileRelease(
            releaseId,
            {
                provider: options.provider,
                force: true,
                staleAfterMs: options.staleAfterMs,
                actor: options.actor,
                source: safeText(options.source) || 'admin-transfer-finalize',
                reason: 'transfer_otp_finalized',
            }
        );
    } catch (error) {
        reconciliation = {
            reconciled: false,
            reason: 'reconciliation-failed',
            error:
                error && error.code
                    ? error.code
                    : 'RELEASE_RECONCILIATION_FAILED',
        };
    }

    return { finalized, reconciliation };
};

module.exports = {
    FINALIZABLE_STATUSES,
    finalizeReleaseTransfer,
};
