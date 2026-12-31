jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../config/attm', () => ({ baseURL: 'http://attm', username: 'u', password: 'p' }), { virtual: true });

const ITEMS = [{ TransactionType: 'Binning', GRNNo: '208479', DocNo: '216880/FY2627', ItemCode: 'A', Quantity: 5, Type: 'ST' }];
const loginOk = (t) => ({ status: 200, data: { status: 1, AuthenticationID: t } });
const pushOk = { status: 200, data: { TokenNo: 't', Status: 1, Reason: 'done' } };
let axios, push;

beforeEach(() => {
    jest.resetModules();
    delete process.env.ATTM_PREBINNING_URL;
    axios = require('axios');
    axios.post.mockReset();
    push = require('../service/attmService').pushATTMPreBinning;
});

const urls = () => axios.post.mock.calls.map((c) => c[0].split('/').pop());

test('logs in once and reuses the token', async () => {
    axios.post.mockResolvedValueOnce(loginOk('t1')).mockResolvedValue(pushOk);
    expect((await push(ITEMS)).status).toBe(1);
    await push(ITEMS);
    expect(urls()).toEqual(['ERPLogin', 'createERPPreBinning', 'createERPPreBinning']);
    expect(axios.post.mock.calls[1][1].data[0]).toEqual({
        TransactionType: 'Fresh', GRNNo: '216880/FY2627', DocNo: '208479', ItemCode: 'A', Quantity: '5', Type: 'ST'
    });
    expect(axios.post.mock.calls[2][2].headers.authenticatetoken).toBe('t1');
});

test('simultaneous pushes share one login', async () => {
    axios.post.mockImplementation(async (url) => (url.endsWith('ERPLogin') ? loginOk('t1') : pushOk));
    await Promise.all([push(ITEMS), push(ITEMS)]);
    expect(urls().filter((u) => u === 'ERPLogin')).toHaveLength(1);
});

test('refused token triggers a new login and one retry', async () => {
    axios.post.mockResolvedValueOnce(loginOk('old')).mockResolvedValueOnce({ status: 403, data: {} })
        .mockResolvedValueOnce(loginOk('new')).mockResolvedValueOnce(pushOk);
    expect((await push(ITEMS)).status).toBe(1);
    expect(axios.post.mock.calls[3][2].headers.authenticatetoken).toBe('new');
});

test('stops after one retry', async () => {
    axios.post.mockImplementation(async (url) => (url.endsWith('ERPLogin') ? loginOk('t') : { status: 403, data: {} }));
    expect((await push(ITEMS)).status).toBe(0);
    expect(axios.post).toHaveBeenCalledTimes(4);
});

test('failed login is reported and nothing is pushed', async () => {
    axios.post.mockResolvedValue({ status: 202, data: { status: 0, Reason: 'Authentication Failure' } });
    expect((await push(ITEMS)).message).toMatch(/ATTM login failed: Authentication Failure/);
    expect(urls()).toEqual(['ERPLogin']);
});

test('lowercase status is also accepted as success', async () => {
    axios.post.mockResolvedValueOnce(loginOk('t')).mockResolvedValueOnce({ status: 200, data: { status: 1, Reason: 'done' } });
    expect((await push(ITEMS)).status).toBe(1);
});

test('missing document number is refused before calling ATTM', async () => {
    expect((await push([{ ...ITEMS[0], DocNo: '' }])).status).toBe(0);
    expect(axios.post).not.toHaveBeenCalled();
});

test('ATTM business error is passed through without a retry', async () => {
    axios.post.mockResolvedValueOnce(loginOk('t')).mockResolvedValueOnce({ status: 202, data: { status: 0, message: 'dup', data: [1] } });
    expect(await push(ITEMS)).toEqual({ status: 0, message: 'dup', data: [1] });
});
