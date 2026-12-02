'use strict';

process.env.PAYSTACK_SECRET_KEY =
    process.env.PAYSTACK_SECRET_KEY || 'sk_test_release_transfer_finalize';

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
const { PaystackHttpError } = require('../services/paystackTransferClient');

const RELEASE_ID = 'rel_ms-1';
const TRANSFER_REFERENCE = 'rel_ms-1_attempt_1';
const TRANSFER_CODE = 'trf_otp_1';

let client;

test.before(async () => {
    client = await startTestServer();
});

test.after(async () => {
    await client.close();
});

test.beforeEach(() => {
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

function seedPayoutAccount() {
    client.seed('payoutAccounts', 'employee-1', {
        uid: 'employee-1',
        bankAccountNumber: '0123456789',
        bankCode: '057',
        bankName: 'Access Bank',
        accountName: 'Ada Employee',
        providerEnvironment: 'test',
        updatedAt: { _seconds: 1767225600, _nanoseconds: 0 },
    });
}

async function createOtpPendingRelease() {
    seedFundedMilestone();
    seedPayoutAccount();
    const employer = await client.authed('employer-1');

    const created = await employer.post('/releases', {
        body: { targetType: 'milestone', targetId: 'ms-1' },
    });
    assert.equal(created.status, 201);

    client.paystackTransfer.queue('createRecipient', () => ({
        status: true,
        data: { recipient_code: 'RCP_otp_1' },
    }));
    client.paystackTransfer.queue('initiateTransfer', () => ({
        status: true,
        data: {
            transfer_code: TRANSFER_CODE,
            status: 'otp',
            reference: TRANSFER_REFERENCE,
        },
    }));

    const approved = await employer.post(`/releases/${RELEASE_ID}/approve`, {
        body: {
            confirmPayoutAccount: {
                accountName: 'Ada Employee',
                accountNumberLast4: '6789',
            },
        },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.outcome, 'unknown');
    assert.equal(client.readDoc('releaseRequests', RELEASE_ID).status, 'needs_review');
    assert.equal(client.readDoc('releaseAttempts', `${RELEASE_ID}__attempt_1`).status, 'unknown');

    return employer;
}

test('an admin can finalize an OTP transfer and reconciliation settles the release', async () => {
    await createOtpPendingRelease();

    client.paystackTransfer.queue('finalizeTransfer', () => ({
        status: true,
        data: {
            transfer_code: TRANSFER_CODE,
            status: 'success',
            reference: TRANSFER_REFERENCE,
        },
    }));
    client.paystackTransfer.queue('getTransfer', () => ({
        status: true,
        data: {
            transfer_code: TRANSFER_CODE,
            status: 'success',
            reference: TRANSFER_REFERENCE,
            amount: 500000,
            currency: 'NGN',
        },
    }));

    const adminToken = client.token('admin-1', { admin: true });
    const finalized = await client.post(
        `/admin/releases/${RELEASE_ID}/finalize-transfer`,
        { token: adminToken, body: { otp: '123456' } }
    );

    assert.equal(finalized.status, 200);
    assert.equal(finalized.body.finalized.status, 'success');
    assert.equal(finalized.body.reconciliation.reconciled, true);

    const finalizeCall = client.paystackTransfer.calls.find(
        (call) => call.operation === 'finalizeTransfer'
    );
    assert.ok(finalizeCall, 'finalizeTransfer must be called');
    assert.deepEqual(finalizeCall.args[0], {
        transfer_code: TRANSFER_CODE,
        otp: '123456',
    });

    const lookupCall = client.paystackTransfer.calls.find(
        (call) => call.operation === 'getTransfer'
    );
    assert.ok(lookupCall, 'the transfer must be reconciled by lookup');
    assert.equal(lookupCall.args[0], TRANSFER_REFERENCE);

    assert.equal(client.readDoc('releaseRequests', RELEASE_ID).status, 'succeeded');
    assert.equal(client.readDoc('releaseAttempts', `${RELEASE_ID}__attempt_1`).status, 'succeeded');

    const events = client.readAll('releaseEvents');
    const otpEvent = Object.values(events).find(
        (event) => event.eventType === 'release_transfer_otp_submitted'
    );
    assert.ok(otpEvent, 'the OTP submission must be audited');
    assert.doesNotMatch(JSON.stringify(events), /123456/);
});

test('a malformed OTP is rejected before Paystack is called', async () => {
    await createOtpPendingRelease();

    const adminToken = client.token('admin-1', { admin: true });
    const finalized = await client.post(
        `/admin/releases/${RELEASE_ID}/finalize-transfer`,
        { token: adminToken, body: { otp: 'not-a-code' } }
    );

    assert.equal(finalized.status, 400);
    assert.equal(
        client.paystackTransfer.calls.some(
            (call) => call.operation === 'finalizeTransfer'
        ),
        false
    );
    assert.equal(client.readDoc('releaseRequests', RELEASE_ID).status, 'needs_review');
});

test('a Paystack OTP rejection is a safe 400 without echoing the code', async () => {
    await createOtpPendingRelease();

    client.paystackTransfer.queue('finalizeTransfer', () => {
        throw new PaystackHttpError('rejected', {
            statusCode: 400,
            operation: 'finalizeTransfer',
        });
    });

    const adminToken = client.token('admin-1', { admin: true });
    const finalized = await client.post(
        `/admin/releases/${RELEASE_ID}/finalize-transfer`,
        { token: adminToken, body: { otp: '123456' } }
    );

    assert.equal(finalized.status, 400);
    assert.equal(finalized.body.message, 'Paystack rejected the transfer OTP');
    assert.doesNotMatch(JSON.stringify(finalized.body), /123456/);
    assert.equal(client.readDoc('releaseRequests', RELEASE_ID).status, 'needs_review');
});

test('only an admin can finalize a transfer OTP', async () => {
    const employer = await createOtpPendingRelease();

    const finalized = await employer.post(
        `/admin/releases/${RELEASE_ID}/finalize-transfer`,
        { body: { otp: '123456' } }
    );

    assert.equal(finalized.status, 403);
    assert.equal(
        client.paystackTransfer.calls.some(
            (call) => call.operation === 'finalizeTransfer'
        ),
        false
    );
    assert.equal(client.readDoc('releaseRequests', RELEASE_ID).status, 'needs_review');
});

test('a release with no transfer to finalize is refused', async () => {
    seedFundedMilestone();
    const employer = await client.authed('employer-1');
    const created = await employer.post('/releases', {
        body: { targetType: 'milestone', targetId: 'ms-1' },
    });
    assert.equal(created.status, 201);

    const adminToken = client.token('admin-1', { admin: true });
    const finalized = await client.post(
        `/admin/releases/${RELEASE_ID}/finalize-transfer`,
        { token: adminToken, body: { otp: '123456' } }
    );

    assert.equal(finalized.status, 409);
    assert.equal(
        client.paystackTransfer.calls.some(
            (call) => call.operation === 'finalizeTransfer'
        ),
        false
    );
});
