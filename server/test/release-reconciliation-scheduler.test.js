'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    RECONCILIATION_INTERVAL_ENV,
    DEFAULT_INTERVAL_MS,
    parseReconciliationInterval,
    createReconciliationScheduler,
} = require('../services/reconciliationScheduler');

test('the reconciliation interval defaults to one minute and can be disabled', () => {
    assert.equal(parseReconciliationInterval(undefined), DEFAULT_INTERVAL_MS);
    assert.equal(parseReconciliationInterval(''), DEFAULT_INTERVAL_MS);
    assert.equal(parseReconciliationInterval('0'), 0);
    assert.equal(parseReconciliationInterval('2500'), 2500);
    assert.throws(() => parseReconciliationInterval('-1'), TypeError);
    assert.throws(() => parseReconciliationInterval('soon'), TypeError);
    assert.equal(RECONCILIATION_INTERVAL_ENV, 'RELEASE_RECONCILIATION_INTERVAL_MS');
});

test('an interval of zero produces a disabled scheduler', async () => {
    const scheduler = createReconciliationScheduler({ intervalMs: 0 });
    assert.equal(scheduler.started, false);
    const result = await scheduler.runOnce();
    assert.equal(result.skipped, true);
    scheduler.stop();
});

test('a tick passes the provider to the worker and never overlaps itself', async () => {
    const seen = [];
    let finish;

    const scheduler = createReconciliationScheduler({
        intervalMs: 60 * 1000,
        provider: { providerId: 'scheduler-test-provider' },
        runWorker: (options) => {
            seen.push(options);
            return new Promise((resolve) => {
                finish = resolve;
            });
        },
    });

    const first = scheduler.runOnce();
    await Promise.resolve();

    const overlapping = await scheduler.runOnce();
    assert.equal(overlapping.skipped, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].provider.providerId, 'scheduler-test-provider');
    assert.equal(seen[0].source, 'reconciliation-scheduler');

    finish({ examined: 0 });
    assert.deepEqual(await first, { examined: 0 });

    scheduler.stop();
});

test('a worker failure is reported without rejecting the tick', async () => {
    const errors = [];
    const scheduler = createReconciliationScheduler({
        intervalMs: 60 * 1000,
        provider: {},
        onError: (error) => errors.push(error),
        runWorker: async () => {
            const error = new Error('listing failed');
            error.code = 'LISTING_FAILED';
            throw error;
        },
    });

    const result = await scheduler.runOnce();
    assert.equal(result.error, 'LISTING_FAILED');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'LISTING_FAILED');

    scheduler.stop();
});
