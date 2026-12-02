'use strict';

const clock = require('../config/clock');
const { getPaystackMode } = require('../config/paystack');
const payoutAccountRepository = require('../repositories/payoutAccountRepository');
const transferService = require('./paystackTransferService');

class PayoutAccountValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PayoutAccountValidationError';
        this.code = 'PAYOUT_ACCOUNT_INVALID';
    }
}

class PayoutAccountNotFoundError extends Error {
    constructor(message = 'Payout account not found') {
        super(message);
        this.name = 'PayoutAccountNotFoundError';
        this.code = 'PAYOUT_ACCOUNT_NOT_FOUND';
    }
}

class PayoutAccountProviderError extends Error {
    constructor(
        message = 'Paystack account verification failed',
        { statusCode, operation, providerMessage, providerErrorType } = {}
    ) {
        super(message);
        this.name = 'PayoutAccountProviderError';
        this.code = 'PAYOUT_ACCOUNT_PROVIDER_ERROR';
        if (Number.isSafeInteger(statusCode)) this.statusCode = statusCode;
        if (operation) this.operation = operation;
        if (providerMessage) this.providerMessage = providerMessage;
        if (providerErrorType) this.providerErrorType = providerErrorType;
    }
}

const normalizeText = (value) => (typeof value === 'string' ? value.trim() : '');

const normalizeEnvironment = (value) => (value === 'live' ? 'live' : 'test');

const getTransferProvider = (options = {}) => options.provider || transferService;

const normalizePayoutAccount = (input = {}) => {
    const bankAccountNumber = normalizeText(input.bankAccountNumber);
    const bankCode = normalizeText(input.bankCode);

    if (!/^\d{10}$/.test(bankAccountNumber)) {
        throw new PayoutAccountValidationError('bankAccountNumber must be a 10-digit account number');
    }
    if (!/^\d{1,10}$/.test(bankCode)) {
        throw new PayoutAccountValidationError('bankCode must be a valid Paystack bank code');
    }

    return { bankAccountNumber, bankCode };
};

const toProviderError = (error) => {
    if (error instanceof PayoutAccountProviderError) return error;

    return new PayoutAccountProviderError('Paystack account verification failed', {
        ...(error && Number.isSafeInteger(error.statusCode)
            ? { statusCode: error.statusCode }
            : {}),
        ...(error && typeof error.operation === 'string'
            ? { operation: error.operation }
            : {}),
        ...(error && typeof error.providerMessage === 'string'
            ? { providerMessage: error.providerMessage }
            : {}),
        ...(error && typeof error.providerErrorType === 'string'
            ? { providerErrorType: error.providerErrorType }
            : {}),
    });
};

const toSummary = (account) => {
    if (!account) return { configured: false };
    return {
        configured: true,
        bankCode: account.bankCode,
        bankName: account.bankName || null,
        accountName: account.accountName,
        accountNumberLast4: String(account.bankAccountNumber).slice(-4),
        updatedAt: account.updatedAt || null,
    };
};

const getPayoutAccountSummary = async (uid) => {
    const snapshot = await payoutAccountRepository.getPayoutAccount(uid);
    return toSummary(snapshot.exists ? snapshot.data() : null);
};

const getPayoutAccountSummaryForCurrentEnvironment = async (uid, options = {}) => {
    const account = await ensurePayoutAccountForCurrentEnvironment(uid, options);
    return toSummary(account);
};

const getSupportedBanks = async (options = {}) => {
    try {
        return await getTransferProvider(options).listBanks({
            client: options.client,
        });
    } catch (error) {
        throw toProviderError(error);
    }
};

const resolvePayoutAccount = async (input = {}, options = {}) => {
    const { bankAccountNumber, bankCode } = normalizePayoutAccount(input);

    const banks = await getSupportedBanks(options);
    const bank = banks.find((candidate) => candidate.code === bankCode);
    if (!bank) {
        throw new PayoutAccountValidationError('bankCode is not a supported Paystack bank');
    }

    let resolved;
    try {
        resolved = await getTransferProvider(options).resolveBankAccount(
            bankAccountNumber,
            bankCode,
            { client: options.client }
        );
    } catch (error) {
        if (error && (error.statusCode === 400 || error.statusCode === 422)) {
            throw new PayoutAccountValidationError(
                normalizeText(error.providerMessage)
                || 'Could not verify that bank account with Paystack'
            );
        }
        throw toProviderError(error);
    }

    const accountName = normalizeText(resolved && resolved.accountName);
    if (!accountName || accountName.length > 100) {
        throw new PayoutAccountProviderError('Paystack returned an unusable account name');
    }

    return {
        bankAccountNumber,
        bankCode,
        bankName: bank.name,
        accountName,
    };
};

const getFullPayoutAccount = async (uid) => {
    const snapshot = await payoutAccountRepository.getPayoutAccount(uid);
    if (!snapshot.exists) return null;
    const account = snapshot.data();
    if (
        !account
        || !/^\d{10}$/.test(String(account.bankAccountNumber || ''))
        || !/^\d{1,10}$/.test(String(account.bankCode || ''))
        || !normalizeText(account.accountName)
    ) {
        return null;
    }
    return {
        bankAccountNumber: String(account.bankAccountNumber),
        bankCode: String(account.bankCode),
        bankName: normalizeText(account.bankName) || null,
        accountName: normalizeText(account.accountName),
        providerEnvironment: normalizeEnvironment(account.providerEnvironment),
    };
};

/**
 * Returns the stored payout account, re-verifying it against Paystack when this
 * server has switched from Test Mode to Live Mode since the account was saved.
 *
 * A Test Mode resolution says nothing about whether the account is valid for a
 * live transfer, and the account name Paystack resolves can differ between
 * modes. The live re-resolution is deliberately lazy -- it happens immediately
 * before a live payout is approved, not on every read -- and a failure aborts
 * the approval rather than moving money to an account verified only in Test
 * Mode.
 */
const ensurePayoutAccountForCurrentEnvironment = async (uid, options = {}) => {
    const account = await getFullPayoutAccount(uid);
    if (!account) return null;

    const current = getPaystackMode();
    if (current !== 'live' || account.providerEnvironment === 'live') {
        return account;
    }

    const resolved = await resolvePayoutAccount(
        {
            bankAccountNumber: account.bankAccountNumber,
            bankCode: account.bankCode,
        },
        options
    );
    const updatedAt = clock.now();
    await payoutAccountRepository.savePayoutAccount(uid, {
        uid,
        ...resolved,
        providerEnvironment: current,
        updatedAt,
    });

    return { ...resolved, providerEnvironment: current };
};

/**
 * Approval-time confirmation check. The displayed destination is the masked
 * summary of the account that belongs to the employee and has just been
 * re-resolved for the server's current Paystack environment. A confirmation is
 * accepted only when it matches that account exactly; the full account number
 * is never returned to the caller or included in the confirmation payload.
 */
const confirmPayoutAccountForApproval = async (uid, confirmation, options = {}) => {
    const account = await ensurePayoutAccountForCurrentEnvironment(uid, options);
    if (!account) {
        return {
            confirmed: false,
            reason: 'PAYOUT_ACCOUNT_MISSING',
            payoutAccount: { configured: false },
        };
    }

    const payoutAccount = toSummary(account);
    const input = confirmation && typeof confirmation === 'object' && !Array.isArray(confirmation)
        ? confirmation
        : {};
    const accountName = normalizeText(input.accountName);
    const accountNumberLast4 = normalizeText(input.accountNumberLast4);

    if (
        accountName !== payoutAccount.accountName
        || accountNumberLast4 !== payoutAccount.accountNumberLast4
    ) {
        return {
            confirmed: false,
            reason: 'PAYOUT_ACCOUNT_CONFIRMATION_MISMATCH',
            payoutAccount,
        };
    }

    return { confirmed: true, account, payoutAccount };
};

const savePayoutAccount = async (uid, input, options = {}) => {
    const account = await resolvePayoutAccount(input, options);
    const updatedAt = clock.now();
    await payoutAccountRepository.savePayoutAccount(uid, {
        uid,
        ...account,
        providerEnvironment: getPaystackMode(),
        updatedAt,
    });
    return getPayoutAccountSummary(uid);
};

module.exports = {
    PayoutAccountValidationError,
    PayoutAccountNotFoundError,
    PayoutAccountProviderError,
    normalizePayoutAccount,
    getPayoutAccountSummary,
    getPayoutAccountSummaryForCurrentEnvironment,
    getSupportedBanks,
    resolvePayoutAccount,
    getFullPayoutAccount,
    ensurePayoutAccountForCurrentEnvironment,
    confirmPayoutAccountForApproval,
    savePayoutAccount,
};
