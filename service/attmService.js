const axios = require('axios');
const attmConfig = require('../config/attm');

const PREBINNING_URL = process.env.ATTM_PREBINNING_URL || `${attmConfig.baseURL}/createERPPreBinning`;

let cachedToken = null;
let pendingLogin = null;

const login = async () => {
    const response = await axios.post(`${attmConfig.baseURL}/ERPLogin`, {
        username: attmConfig.username,
        password: attmConfig.password
    }, { timeout: 15000, validateStatus: () => true });

    const body = response.data || {};
    if (response.status !== 200 || body.status !== 1 || !body.AuthenticationID) {
        throw new Error(`ATTM login failed: ${body.message || body.Reason || `HTTP ${response.status}`}`);
    }
    return body.AuthenticationID;
};

// Reuses the token; simultaneous callers share one login
const getToken = async () => {
    if (cachedToken) return cachedToken;
    if (!pendingLogin) {
        pendingLogin = login()
            .then((token) => { cachedToken = token; return token; })
            .finally(() => { pendingLogin = null; });
    }
    return pendingLogin;
};

const postPreBinning = (payload, token) => axios.post(PREBINNING_URL, payload, {
    headers: { 'authenticatetoken': token, 'Content-Type': 'application/json' },
    timeout: 40000,
    validateStatus: () => true
});

// ATTM's ERP_Pre_Binning keeps the document number in GRNNo ("216866/FY2627") and the doc entry in DocNo ("208461"),
// the reverse of the local (Thindal) table, and marks these rows as 'Fresh'
const toATTMRow = (item) => ({
    ...item,
    TransactionType: 'Fresh',
    GRNNo: String(item.DocNo),
    DocNo: String(item.GRNNo),
    Quantity: String(item.Quantity)
});

// ATTM unit: pre-binning is created on the ATTM server through its createERPPreBinning API
const pushATTMPreBinning = async (dataList) => {
    if (dataList.some((item) => !item.DocNo)) {
        return { status: 0, message: 'Document number is missing, ATTM PreBinning was not created', data: [] };
    }

    try
    {
        const payload = {
            ProcessType: 'addPreBinning',
            data: dataList.map(toATTMRow)
        };

        const token = await getToken();
        let response = await postPreBinning(payload, token);

        // 401/403 = token refused before anything was created (it expires after 24h), so one retry is safe
        if (response.status === 401 || response.status === 403) {
            if (cachedToken === token) cachedToken = null;
            response = await postPreBinning(payload, await getToken());
        }

        const body = response.data || {};
        // ATTM answers success with a capital "Status" and failure with a lowercase "status"
        if (response.status === 200 && Number(body.Status ?? body.status) === 1) {
            return { status: 1, Reason: body.Reason || body.message || 'ATTM PreBinning created successfully', data: [] };
        }

        return {
            status: 0,
            message: body.message || body.Reason || `ATTM PreBinning API failed (HTTP ${response.status})`,
            data: body.data || []
        };
    }
    catch (error)
    {
        return { status: 0, message: `ATTM PreBinning API error: ${error.message}`, data: [] };
    }
};

module.exports = { pushATTMPreBinning };
