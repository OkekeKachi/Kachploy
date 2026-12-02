'use strict';

const crypto = require('crypto');

const normalizeEnvironment = (value) => (value === 'live' ? 'live' : 'test');

const normalizePayoutAccount = (account) => {
    if (!account || typeof account !== 'object' || Array.isArray(account)) {
        return null;
    }

    const bankAccountNumber = String(account.bankAccountNumber || '').trim();
    const bankCode = String(account.bankCode || '').trim();
    const accountName =
        typeof account.accountName === 'string' ? account.accountName.trim() : '';

    if (
        !/^\d{10}$/.test(bankAccountNumber)
        || !/^\d{1,10}$/.test(bankCode)
        || !accountName
    ) {
        return null;
    }

    return {
        bankAccountNumber,
        bankCode,
        accountName,
        providerEnvironment: normalizeEnvironment(account.providerEnvironment),
    };
};

const fingerprintPayoutAccount = (account) => {
    const normalized = normalizePayoutAccount(account);
    if (!normalized) return null;

    return crypto
        .createHash('sha256')
        .update(
            [
                'kachploy-paystack-payout-account-v1',
                normalized.providerEnvironment,
                normalized.bankAccountNumber,
                normalized.bankCode,
                normalized.accountName,
            ].join(':')
        )
        .digest('hex');
};

module.exports = {
    fingerprintPayoutAccount,
    normalizePayoutAccount,
};
