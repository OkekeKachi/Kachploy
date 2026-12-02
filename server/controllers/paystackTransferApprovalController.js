'use strict';

const releaseTransferApprovalService = require('../services/releaseTransferApprovalService');

const handleTransferApproval = async (req, res) => {
    try {
        await releaseTransferApprovalService.evaluateTransferApproval(req.body);
        return res.status(200).json({});
    } catch (error) {
        if (!(error instanceof releaseTransferApprovalService.ReleaseTransferApprovalRejected)) {
            console.error('Transfer approval rejected unexpectedly:', {
                name: error && error.name,
                code: error && error.code,
            });
        }
        return res.status(400).json({});
    }
};

module.exports = {
    handleTransferApproval,
};
