'use strict';

process.env.PAYSTACK_SECRET_KEY =
    process.env.PAYSTACK_SECRET_KEY || 'sk_test_transfer_approval';
process.env.PAYSTACK_MODE = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('../testing/testApp');
const {
    employment,
    contract,
    milestone,
    payment,
    task,
} = require('../testing/fixtures');

const RELEASE_ID = 'rel_ms-1';
const ATTEMPT_1 = `${RELEASE_ID}__attempt_1`;
const ATTEMPT_2 = `${RELEASE_ID}__attempt_2`;
const TRANSFER_REFERENCE = `${RELEASE_ID}_attempt_1`;
const RECIPIENT = 'RCP_approval_1';
const PAYOUT_CONFIRMATION = Object.freeze({
    accountName: 'Ada Employee',
    accountNumberLast4: '6789',
});
const APPROVAL_PATH = '/payments/paystack/transfer-approval';

let client;

test.before(async () => {
    client = await startTestServer();
});

test.after(async () => {
    process.env.PAYSTACK_MODE = 'test';
    await client.close();
});

test.beforeEach(() => {
    process.env.PAYSTACK_MODE = 'test';
    delete process.env.PAYSTACK_LIVE_PAYOUTS_ENABLED;
    client.fake.resetAll();
    client.paystack.reset();
    client.paystackTransfer.reset();
    delete client.app.locals.releaseProvider;
});

function seedFundedMilestone() {
    client.seed('employments', 'emp-1', employment({ status: 'active' }));
    client.seed(
        'contracts',
        'emp-1',
        contract({ paymentMode: 'milestones', status: 'active' })
    );
    client.seed(
        'milestones',
        'ms-1',
        milestone({
            contractId: 'emp-1',
            employmentId: 'emp-1',
            taskId: 'task-1',
            amountMinor: 500000,
        })
    );
    client.seed(
        'payments',
        'ms-1',
        payment({
            milestoneId: 'ms-1',
            contractId: 'emp-1',
            employmentId: 'emp-1',
            employerId: 'employer-1',
            employeeId: 'employee-1',
            amountMinor: 500000,
            currency: 'NGN',
            status: 'paid',
        })
    );
    client.seed(
        'tasks',
        'task-1',
        task({
            employmentId: 'emp-1',
            milestoneId: 'ms-1',
            status: 'approved',
        })
    );
}

async function savePayoutAccount(employee) {
    client.paystackTransfer.respondWithBanks([
        { name: 'Access Bank', code: '057', currency: 'NGN' },
    ]);
    client.paystackTransfer.respondWithAccountName('Ada Employee');

    const saved = await employee.put('/users/payout-account', {
        body: {
            bankAccountNumber: '0123456789',
            bankCode: '057',
            accountName: 'Spoofed Name',
        },
    });
    assert.equal(saved.status, 200);
}

function approvalPayload(overrides = {}) {
    return {
        amount: 500000,
        currency: 'NGN',
        recipient: RECIPIENT,
        reference: TRANSFER_REFERENCE,
        source: 'balance',
        reason: 'milestone release',
        ...overrides,
    };
}

async function setupInFlightApproval({ outcome = 'unknown' } = {}) {
    seedFundedMilestone();
    const employer = await client.authed('employer-1');
    const employee = await client.authed('employee-1');
    await savePayoutAccount(employee);

    const created = await employer.post('/releases', {
        body: { targetType: 'milestone', targetId: 'ms-1' },
    });
    assert.equal(created.status, 201);

    const provider = {
        providerId: 'approval-test-provider',
        calls: [],
        async submitRelease(input, hooks) {
            this.calls.push(structuredClone(input));
            await hooks.onRecipientCreated(RECIPIENT);
            if (outcome === 'succeeded') {
                return { outcome, providerReference: 'TRF_approval_1' };
            }
            return {
                outcome: 'unknown',
                providerReference: 'TRF_approval_1',
                failureReason: 'approval_pending',
            };
        },
    };
    client.app.locals.releaseProvider = provider;

    const approved = await employer.post(`/releases/${RELEASE_ID}/approve`, {
        body: { confirmPayoutAccount: PAYOUT_CONFIRMATION },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.outcome, outcome);

    const attempt = client.readDoc('releaseAttempts', ATTEMPT_1);
    assert.equal(attempt.recipientCode, RECIPIENT);
    assert.equal(typeof attempt.payoutAccountFingerprint, 'string');

    return { employer, employee, provider };
}

function eventCount(eventType) {
    return Object.values(client.readAll('releaseEvents')).filter(
        (event) => event.eventType === eventType
    ).length;
}

test('approves an authentic claimed transfer without completing the payout', async () => {
    await setupInFlightApproval();

    const res = await client.post(APPROVAL_PATH, { body: approvalPayload() });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {});
    const attempt = client.readDoc('releaseAttempts', ATTEMPT_1);
    assert.equal(attempt.transferApprovalStatus, 'approved');
    assert.equal(attempt.transferApprovalReference, TRANSFER_REFERENCE);
    assert.equal(attempt.status, 'unknown');
    assert.equal(client.readDoc('releaseRequests', RELEASE_ID).status, 'needs_review');
    assert.equal(eventCount('release_transfer_approval_granted'), 1);
    assert.equal(Object.keys(client.readAll('ledgerEntries')).length, 0);
});

test('unknown transfers are rejected', async () => {
    await setupInFlightApproval();

    const res = await client.post(APPROVAL_PATH, {
        body: approvalPayload({ reference: 'rel_missing_attempt_1' }),
    });

    assert.equal(res.status, 400);
    assert.deepEqual(res.body, {});
    assert.equal(client.readDoc('releaseAttempts', ATTEMPT_1).transferApprovalStatus, undefined);
});

test('wrong amount, currency, recipient and environment are rejected', async () => {
    await setupInFlightApproval();

    for (const bad of [
        approvalPayload({ amount: 500001 }),
        approvalPayload({ currency: 'USD' }),
        approvalPayload({ recipient: 'RCP_wrong' }),
    ]) {
        const res = await client.post(APPROVAL_PATH, { body: bad });
        assert.equal(res.status, 400);
    }

    const previousMode = process.env.PAYSTACK_MODE;
    process.env.PAYSTACK_MODE = 'live';
    try {
        const res = await client.post(APPROVAL_PATH, {
            body: approvalPayload(),
        });
        assert.equal(res.status, 400);
    } finally {
        process.env.PAYSTACK_MODE = previousMode;
    }

    const attempt = client.readDoc('releaseAttempts', ATTEMPT_1);
    assert.equal(attempt.transferApprovalStatus, undefined);
    assert.ok(eventCount('release_transfer_approval_rejected') >= 4);
});

test('a changed payout account is rejected even when the recipient still matches', async () => {
    await setupInFlightApproval();
    client.seed('payoutAccounts', 'employee-1', {
        uid: 'employee-1',
        bankAccountNumber: '9876543210',
        bankCode: '057',
        bankName: 'Access Bank',
        accountName: 'Ada Employee',
        providerEnvironment: 'test',
        updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const res = await client.post(APPROVAL_PATH, { body: approvalPayload() });

    assert.equal(res.status, 400);
    assert.equal(client.readDoc('releaseAttempts', ATTEMPT_1).transferApprovalStatus, undefined);
    assert.equal(eventCount('release_transfer_approval_rejected'), 1);
});

test('a superseded attempt is rejected', async () => {
    await setupInFlightApproval();
    const release = client.readDoc('releaseRequests', RELEASE_ID);
    client.seed('releaseRequests', RELEASE_ID, {
        ...release,
        attemptCount: 2,
        currentAttemptId: ATTEMPT_2,
        currentAttemptNumber: 2,
    });

    const res = await client.post(APPROVAL_PATH, { body: approvalPayload() });

    assert.equal(res.status, 400);
    assert.equal(client.readDoc('releaseAttempts', ATTEMPT_1).transferApprovalStatus, undefined);
});

test('cancelled and no-longer-eligible releases are rejected', async () => {
    await setupInFlightApproval();
    const release = client.readDoc('releaseRequests', RELEASE_ID);
    client.seed('releaseRequests', RELEASE_ID, {
        ...release,
        status: 'cancelled',
    });

    const cancelled = await client.post(APPROVAL_PATH, {
        body: approvalPayload(),
    });
    assert.equal(cancelled.status, 400);

    seedFundedMilestone();
    client.seed('releaseRequests', RELEASE_ID, {
        ...release,
        status: 'needs_review',
    });
    client.seed(
        'tasks',
        'task-1',
        task({
            employmentId: 'emp-1',
            milestoneId: 'ms-1',
            status: 'assigned',
        })
    );
    const ineligible = await client.post(APPROVAL_PATH, {
        body: approvalPayload(),
    });
    assert.equal(ineligible.status, 400);
    assert.equal(client.readDoc('releaseAttempts', ATTEMPT_1).transferApprovalStatus, undefined);
});

test('an identical replay is idempotent and a conflicting replay is rejected', async () => {
    await setupInFlightApproval();

    const first = await client.post(APPROVAL_PATH, { body: approvalPayload() });
    assert.equal(first.status, 200);
    const replay = await client.post(APPROVAL_PATH, { body: approvalPayload() });
    assert.equal(replay.status, 200);

    const conflicting = await client.post(APPROVAL_PATH, {
        body: approvalPayload({ amount: 500001 }),
    });
    assert.equal(conflicting.status, 400);

    const attempt = client.readDoc('releaseAttempts', ATTEMPT_1);
    assert.equal(attempt.transferApprovalStatus, 'approved');
    assert.equal(attempt.transferApprovalReference, TRANSFER_REFERENCE);
    assert.equal(eventCount('release_transfer_approval_granted'), 1);
    assert.equal(eventCount('release_transfer_approval_rejected'), 1);
});

test('concurrent identical callbacks produce one approval decision', async () => {
    await setupInFlightApproval();

    const responses = await Promise.all([
        client.post(APPROVAL_PATH, { body: approvalPayload() }),
        client.post(APPROVAL_PATH, { body: approvalPayload() }),
    ]);

    assert.deepEqual(responses.map((res) => res.status), [200, 200]);
    assert.equal(client.readDoc('releaseAttempts', ATTEMPT_1).transferApprovalStatus, 'approved');
    assert.equal(eventCount('release_transfer_approval_granted'), 1);
});

test('malformed and incomplete payloads fail closed', async () => {
    await setupInFlightApproval();

    const incomplete = await client.post(APPROVAL_PATH, {
        body: { reference: TRANSFER_REFERENCE },
    });
    assert.equal(incomplete.status, 400);

    const malformed = await client.post(APPROVAL_PATH, {
        body: `{"reference":"${TRANSFER_REFERENCE}"`,
    });
    assert.equal(malformed.status, 400);

    assert.equal(client.readDoc('releaseAttempts', ATTEMPT_1).transferApprovalStatus, undefined);
});

test('database failures fail closed', async () => {
    await setupInFlightApproval();
    const releaseRepository = require('../repositories/releaseRepository');
    const original = releaseRepository.applyTransferApprovalDecision;
    releaseRepository.applyTransferApprovalDecision = async () => {
        throw new Error('database unavailable');
    };

    try {
        const res = await client.post(APPROVAL_PATH, { body: approvalPayload() });
        assert.equal(res.status, 400);
        assert.equal(
            client.readDoc('releaseAttempts', ATTEMPT_1).transferApprovalStatus,
            undefined
        );
    } finally {
        releaseRepository.applyTransferApprovalDecision = original;
    }
});
