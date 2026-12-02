'use strict';

const crypto = require('crypto');
const clock = require('../config/clock');
const { getPaystackMode } = require('../config/paystack');
const {
    RELEASE_CURRENCY,
    parseReleaseTransferReference,
    releaseAttemptId,
    releaseEventId,
} = require('../config/release');
const releaseRepository = require('../repositories/releaseRepository');
const releaseEligibilityService = require('./releaseEligibilityService');
const { fingerprintPayoutAccount } = require('./payoutAccountFingerprint');

const APPROVABLE_RELEASE_STATUSES = new Set(['in_flight', 'needs_review']);
const APPROVABLE_ATTEMPT_STATUSES = new Set(['created', 'submitted', 'unknown']);

class ReleaseTransferApprovalRejected extends Error {
    constructor(reason) {
        super('Transfer approval rejected');
        this.name = 'ReleaseTransferApprovalRejected';
        this.code = 'RELEASE_TRANSFER_APPROVAL_REJECTED';
        this.reason = reason;
    }
}

const nonEmptyText = (value) =>
    typeof value === 'string' && value.trim().length > 0;

const normalizedText = (value) =>
    typeof value === 'string' ? value.trim() : null;

const normalizeEnvironment = (value) => (value === 'live' ? 'live' : 'test');

const callbackDetails = (payload, environment) => {
    const safe = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {};

    const reference = normalizedText(safe.reference);
    const currency = normalizedText(safe.currency);
    const recipient = normalizedText(safe.recipient);
    const amountMinor =
        Number.isSafeInteger(safe.amount) && safe.amount > 0
            ? safe.amount
            : null;

    const details = {
        reference,
        amountMinor,
        currency,
        recipient,
        providerEnvironment: environment,
        valid:
            Boolean(reference)
            && amountMinor !== null
            && currency === RELEASE_CURRENCY
            && Boolean(recipient),
    };

    details.fingerprint = crypto
        .createHash('sha256')
        .update(
            JSON.stringify([
                'kachploy-paystack-transfer-approval-v1',
                details.reference,
                details.amountMinor,
                details.currency,
                details.recipient,
                details.providerEnvironment,
            ])
        )
        .digest('hex');

    return details;
};

const eventIdentity = (release, attempt) => ({
    releaseId: release.id,
    attemptId: attempt.id,
    attemptNumber: attempt.attemptNumber,
});

const grantedEvent = (release, attempt, details, occurredAt) => ({
    id: releaseEventId(
        release.id,
        `transfer_approval_granted:${attempt.attemptNumber}`
    ),
    data: {
        ...eventIdentity(release, attempt),
        eventType: 'release_transfer_approval_granted',
        transferReference: details.reference,
        amountMinor: details.amountMinor,
        currency: details.currency,
        providerEnvironment: details.providerEnvironment,
        callbackFingerprint: details.fingerprint,
        createdAt: occurredAt,
    },
});

const rejectedEvent = (release, attempt, reason, details, occurredAt) => ({
    id: releaseEventId(
        release.id,
        `transfer_approval_rejected:${attempt.attemptNumber}:${reason}:${details.fingerprint}`
    ),
    data: {
        ...eventIdentity(release, attempt),
        eventType: 'release_transfer_approval_rejected',
        reason,
        transferReference: details.reference,
        ...(details.amountMinor !== null
            ? { amountMinor: details.amountMinor }
            : {}),
        ...(details.currency !== null ? { currency: details.currency } : {}),
        providerEnvironment: details.providerEnvironment,
        callbackFingerprint: details.fingerprint,
        createdAt: occurredAt,
    },
});

const approvalDecision = (details, occurredAt) => (release, attempt, payoutAccount) => {
    const reject = (reason) => ({
        approved: false,
        reason,
        events: [rejectedEvent(release, attempt, reason, details, occurredAt)],
    });

    if (release.releaseId !== release.id) {
        return reject('release_inconsistent');
    }
    if (attempt.releaseId !== release.id || attempt.attemptNumber !== release.currentAttemptNumber) {
        return reject('attempt_mismatch');
    }
    if (
        release.currentAttemptId !== attempt.id ||
        release.currentAttemptNumber !== attempt.attemptNumber
    ) {
        return reject('attempt_superseded');
    }

    if (attempt.transferApprovalStatus !== undefined) {
        if (attempt.transferApprovalStatus !== 'approved') {
            return reject('approval_state_unknown');
        }
        if (attempt.transferApprovalFingerprint === details.fingerprint) {
            return {
                approved: true,
                idempotent: true,
                reason: 'already_approved',
            };
        }
        return reject('conflicting_approval');
    }

    if (!details.valid) {
        return reject('invalid_payload');
    }
    if (!APPROVABLE_RELEASE_STATUSES.has(release.status)) {
        return reject('release_not_approvable');
    }
    if (!APPROVABLE_ATTEMPT_STATUSES.has(attempt.status)) {
        return reject('attempt_not_approvable');
    }
    if (!attempt.submissionClaimedAt) {
        return reject('attempt_not_claimed');
    }
    if (normalizeEnvironment(release.providerEnvironment) !== details.providerEnvironment) {
        return reject('environment_mismatch');
    }
    if (
        attempt.providerEnvironment !== undefined
        && normalizeEnvironment(attempt.providerEnvironment) !== details.providerEnvironment
    ) {
        return reject('environment_mismatch');
    }
    if (attempt.transferReference !== details.reference) {
        return reject('reference_mismatch');
    }
    if (
        release.amountMinor !== details.amountMinor ||
        attempt.amountMinor !== details.amountMinor
    ) {
        return reject('amount_mismatch');
    }
    if (
        release.currency !== details.currency ||
        attempt.currency !== details.currency
    ) {
        return reject('currency_mismatch');
    }
    if (attempt.recipientCode !== details.recipient) {
        return reject('recipient_mismatch');
    }

    const payoutFingerprint = fingerprintPayoutAccount(payoutAccount);
    if (
        !payoutFingerprint ||
        attempt.payoutAccountFingerprint !== payoutFingerprint
    ) {
        return reject('payout_account_mismatch');
    }

    return {
        approved: true,
        attemptFields: {
            transferApprovalStatus: 'approved',
            transferApprovalAt: occurredAt,
            transferApprovalFingerprint: details.fingerprint,
            transferApprovalReference: details.reference,
            transferApprovalProviderEnvironment: details.providerEnvironment,
            updatedAt: occurredAt,
        },
        events: [grantedEvent(release, attempt, details, occurredAt)],
    };
};

const recordRejection = async ({
    release,
    attemptNumber,
    reason,
    details,
    occurredAt,
}) =>
    releaseRepository.applyTransferApprovalDecision({
        releaseId: release.id,
        attemptNumber,
        decide: (currentRelease, attempt) => {
            const isCurrentAttempt =
                currentRelease.currentAttemptId === attempt.id &&
                currentRelease.currentAttemptNumber === attempt.attemptNumber;
            if (
                isCurrentAttempt &&
                attempt.transferApprovalStatus === 'approved' &&
                attempt.transferApprovalFingerprint === details.fingerprint
            ) {
                return {
                    approved: true,
                    idempotent: true,
                    reason: 'already_approved',
                };
            }
            if (attempt.transferApprovalStatus !== undefined) {
                return {
                    approved: false,
                    reason: 'conflicting_approval',
                    events: [
                        rejectedEvent(
                            currentRelease,
                            attempt,
                            'conflicting_approval',
                            details,
                            occurredAt
                        ),
                    ],
                };
            }
            return {
                approved: false,
                reason,
                events: [
                    rejectedEvent(
                        currentRelease,
                        attempt,
                        reason,
                        details,
                        occurredAt
                    ),
                ],
            };
        },
    });

const reject = (reason) => {
    throw new ReleaseTransferApprovalRejected(reason);
};

const evaluateTransferApproval = async (payload) => {
    const reference = payload
        && typeof payload === 'object'
        && !Array.isArray(payload)
        && nonEmptyText(payload.reference)
        ? payload.reference.trim()
        : null;
    if (!reference) {
        reject('invalid_reference');
    }

    const parsed = parseReleaseTransferReference(reference);
    if (!parsed) {
        reject('invalid_reference');
    }

    const releaseSnapshot = await releaseRepository.getReleaseById(parsed.releaseId);
    if (!releaseSnapshot.exists) {
        reject('release_not_found');
    }
    const release = { id: releaseSnapshot.id, ...releaseSnapshot.data() };
    if (release.releaseId !== release.id) {
        reject('release_inconsistent');
    }

    const occurredAt = clock.now();
    const environment = getPaystackMode();
    const details = callbackDetails(payload, environment);
    const attemptId = releaseAttemptId(parsed.releaseId, parsed.attemptNumber);
    const attemptSnapshot = await releaseRepository.getAttemptById(attemptId);

    if (attemptSnapshot.exists) {
        const attempt = { id: attemptSnapshot.id, ...attemptSnapshot.data() };
        if (
            release.currentAttemptId === attemptId &&
            release.currentAttemptNumber === parsed.attemptNumber &&
            attempt.transferApprovalStatus === 'approved' &&
            attempt.transferApprovalFingerprint === details.fingerprint
        ) {
            return {
                approved: true,
                idempotent: true,
                release,
                attempt,
            };
        }
    }

    if (!details.valid) {
        const outcome = await recordRejection({
            release,
            attemptNumber: parsed.attemptNumber,
            reason: 'invalid_payload',
            details,
            occurredAt,
        });
        if (outcome.approved) {
            return { ...outcome, idempotent: true };
        }
        reject(outcome.reason || 'invalid_payload');
    }

    const eligibility = await releaseEligibilityService.getReleaseEligibility(
        release.employmentId
    );
    if (eligibility.status !== 'eligible') {
        const outcome = await recordRejection({
            release,
            attemptNumber: parsed.attemptNumber,
            reason: 'release_not_eligible',
            details,
            occurredAt,
        });
        if (outcome.approved) {
            return { ...outcome, idempotent: true };
        }
        reject('release_not_eligible');
    }

    const outcome = await releaseRepository.applyTransferApprovalDecision({
        releaseId: parsed.releaseId,
        attemptNumber: parsed.attemptNumber,
        decide: approvalDecision(details, occurredAt),
    });

    if (!outcome.handled) {
        reject(outcome.reason || 'approval_not_handled');
    }
    if (!outcome.approved) {
        reject(outcome.reason || 'approval_rejected');
    }

    return outcome;
};

module.exports = {
    ReleaseTransferApprovalRejected,
    evaluateTransferApproval,
};
