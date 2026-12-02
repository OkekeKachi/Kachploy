'use strict';

/**
 * Background release-reconciliation scheduler.
 *
 * The reconciliation worker already knows how to inspect one bounded batch and
 * apply local state through the same transactional decisions as a manual call.
 * This module only decides WHEN it runs: on a fixed interval, in the server
 * process, with overlap suppressed so a slow provider cannot stack up ticks.
 *
 * It is intentionally started from bin/www and not from app.js, so the HTTP app
 * used by tests never starts a timer. An interval of 0 disables it.
 */

const {
    runReconciliationWorker,
} = require('./releaseReconciliationService');
const { createPaystackProvider } = require('./paystackProvider');

const RECONCILIATION_INTERVAL_ENV = 'RELEASE_RECONCILIATION_INTERVAL_MS';
const DEFAULT_INTERVAL_MS = 60 * 1000;

const parseReconciliationInterval = (value) => {
    if (value === undefined || value === null || String(value).trim() === '') {
        return DEFAULT_INTERVAL_MS;
    }

    const parsed = Number(String(value).trim());
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new TypeError(
            `${RECONCILIATION_INTERVAL_ENV} must be a non-negative safe integer of milliseconds`
        );
    }
    return parsed;
};

const createReconciliationScheduler = (options = {}) => {
    const intervalMs =
        options.intervalMs === undefined
            ? parseReconciliationInterval(process.env[RECONCILIATION_INTERVAL_ENV])
            : options.intervalMs;

    if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
        throw new TypeError(
            'intervalMs must be a non-negative safe integer of milliseconds'
        );
    }

    if (intervalMs === 0) {
        return {
            started: false,
            intervalMs,
            runOnce: async () => ({ skipped: true, reason: 'scheduler-disabled' }),
            stop() {},
        };
    }

    const runWorker = options.runWorker || runReconciliationWorker;
    const onError =
        typeof options.onError === 'function'
            ? options.onError
            : (error) => {
                  console.error(
                      'Release reconciliation scheduler tick failed:',
                      error && error.code ? error.code : 'unknown'
                  );
              };

    let running = false;
    let timer = null;

    const runOnce = async () => {
        if (running) {
            return { skipped: true, reason: 'already-running' };
        }
        running = true;

        try {
            const provider = options.provider || createPaystackProvider();
            return await runWorker({
                provider,
                actor: options.actor || 'reconciliation-scheduler',
                source: options.source || 'reconciliation-scheduler',
                staleAfterMs: options.staleAfterMs,
                batchSize: options.batchSize,
                accountingAfterId: options.accountingAfterId,
                repairSucceededAccounting: options.repairSucceededAccounting,
            });
        } catch (error) {
            onError(error);
            return {
                skipped: false,
                error:
                    error && error.code
                        ? error.code
                        : 'RELEASE_RECONCILIATION_SCHEDULER_FAILED',
            };
        } finally {
            running = false;
        }
    };

    timer = setInterval(() => {
        void runOnce();
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();

    return {
        started: true,
        intervalMs,
        runOnce,
        stop() {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
        },
    };
};

const startReconciliationScheduler = (options = {}) =>
    createReconciliationScheduler(options);

module.exports = {
    RECONCILIATION_INTERVAL_ENV,
    DEFAULT_INTERVAL_MS,
    parseReconciliationInterval,
    createReconciliationScheduler,
    startReconciliationScheduler,
};
