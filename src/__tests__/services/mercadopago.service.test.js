import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { MercadoPagoService } from '../../services/mercadopago.service.js';

const mockPaymentGet = jest.fn();
const mockPaymentUpdate = jest.fn();
const mockBookingUpdate = jest.fn();
const mockBookingUpdateMany = jest.fn();
const mockBookingFindUnique = jest.fn();
const mockUserUpdate = jest.fn();
const mockUserFindUnique = jest.fn();
const mockPreferenceCreate = jest.fn();
const mockRefundTotal = jest.fn();
const mockOAuthCreate = jest.fn();
const mockOAuthRefresh = jest.fn();
const mockOAuthGetAuthorizationURL = jest.fn();
const mockSendPaymentConfirmedEmail = jest.fn();
const mockEncrypt = jest.fn((plaintext) => `encrypted(${plaintext})`);
const mockDecrypt = jest.fn((ciphertext) =>
  ciphertext.replace(/^encrypted\((.*)\)$/, '$1')
);

jest.mock('mercadopago', () => {
  // Signature validation is pure/stateless (no network calls), so keep the
  // real implementation - only the network-calling classes get mocked.
  const actual = jest.requireActual('mercadopago');
  return {
    MercadoPagoConfig: jest.fn().mockImplementation(() => ({})),
    Preference: jest
      .fn()
      .mockImplementation(() => ({ create: mockPreferenceCreate })),
    Payment: jest.fn().mockImplementation(() => ({ get: mockPaymentGet })),
    PaymentRefund: jest
      .fn()
      .mockImplementation(() => ({ total: mockRefundTotal })),
    OAuth: jest.fn().mockImplementation(() => ({
      create: mockOAuthCreate,
      refresh: mockOAuthRefresh,
      getAuthorizationURL: mockOAuthGetAuthorizationURL,
    })),
    WebhookSignatureValidator: actual.WebhookSignatureValidator,
    InvalidWebhookSignatureError: actual.InvalidWebhookSignatureError,
  };
});

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({
    payment: { update: mockPaymentUpdate },
    booking: {
      update: mockBookingUpdate,
      updateMany: mockBookingUpdateMany,
      findUnique: mockBookingFindUnique,
    },
    user: { update: mockUserUpdate, findUnique: mockUserFindUnique },
  })),
}));

jest.mock('../../services/mail.service.js', () => ({
  MailService: jest.fn().mockImplementation(() => ({
    sendPaymentConfirmedEmail: mockSendPaymentConfirmedEmail,
  })),
}));

jest.mock('../../services/mp-token-crypto.service.js', () => ({
  encrypt: (plaintext) => mockEncrypt(plaintext),
  decrypt: (ciphertext) => mockDecrypt(ciphertext),
}));

describe('MercadoPagoService.validateWebhookSignature', () => {
  const originalSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET;

  afterEach(() => {
    process.env.MERCADOPAGO_WEBHOOK_SECRET = originalSecret;
    jest.clearAllMocks();
  });

  it('returns true when no secret is configured', () => {
    delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    const service = new MercadoPagoService();
    const req = { headers: {}, body: {}, query: {} };

    expect(service.validateWebhookSignature(req)).toBe(true);
  });

  it('returns false when the signature or data id is missing', () => {
    process.env.MERCADOPAGO_WEBHOOK_SECRET = 'secret';
    const service = new MercadoPagoService();
    const req = { headers: {}, body: {}, query: {} };

    expect(service.validateWebhookSignature(req)).toBe(false);
  });

  it('returns true for a correctly computed signature', () => {
    process.env.MERCADOPAGO_WEBHOOK_SECRET = 'secret';
    const service = new MercadoPagoService();
    const dataId = '12345';
    const ts = '1700000000';
    const manifest = `id:${dataId};request-id:req-1;ts:${ts};`;
    const v1 = crypto
      .createHmac('sha256', 'secret')
      .update(manifest)
      .digest('hex');

    const req = {
      headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': 'req-1' },
      body: { data: { id: dataId } },
      query: { 'data.id': dataId },
    };

    expect(service.validateWebhookSignature(req)).toBe(true);
  });

  it('returns false for a tampered signature', () => {
    process.env.MERCADOPAGO_WEBHOOK_SECRET = 'secret';
    const service = new MercadoPagoService();
    const req = {
      headers: {
        'x-signature': 'ts=1700000000,v1=deadbeef',
        'x-request-id': 'req-1',
      },
      body: { data: { id: '12345' } },
      query: { 'data.id': '12345' },
    };

    expect(service.validateWebhookSignature(req)).toBe(false);
  });

  it('builds the manifest from the query string data.id, not the body', () => {
    // MercadoPago's own reference implementation signs using the query
    // string's data.id - if a webhook ever carried a different value in
    // the body, using the body would break validation.
    process.env.MERCADOPAGO_WEBHOOK_SECRET = 'secret';
    const service = new MercadoPagoService();
    const ts = '1700000000';
    const manifest = `id:12345;request-id:req-1;ts:${ts};`;
    const v1 = crypto
      .createHmac('sha256', 'secret')
      .update(manifest)
      .digest('hex');

    const req = {
      headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': 'req-1' },
      body: { data: { id: 'not-the-real-id' } },
      query: { 'data.id': '12345' },
    };

    expect(service.validateWebhookSignature(req)).toBe(true);
  });

  it('preserves the data id case when building the manifest (matches the official SDK validator)', () => {
    process.env.MERCADOPAGO_WEBHOOK_SECRET = 'secret';
    const service = new MercadoPagoService();
    const ts = '1700000000';
    const manifest = `id:ABC123;request-id:req-1;ts:${ts};`;
    const v1 = crypto
      .createHmac('sha256', 'secret')
      .update(manifest)
      .digest('hex');

    const req = {
      headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': 'req-1' },
      body: {},
      query: { 'data.id': 'ABC123' },
    };

    expect(service.validateWebhookSignature(req)).toBe(true);
  });
});

describe('MercadoPagoService.refundPayment', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('requests a full refund for the given MercadoPago payment id', async () => {
    mockRefundTotal.mockResolvedValue({ id: 'refund-1', status: 'approved' });
    const service = new MercadoPagoService();

    const result = await service.refundPayment('mp-payment-1', 'host-token');

    expect(mockRefundTotal).toHaveBeenCalledWith({
      payment_id: 'mp-payment-1',
    });
    expect(result).toEqual({ id: 'refund-1', status: 'approved' });
  });

  it('propagates errors from the MercadoPago API', async () => {
    mockRefundTotal.mockRejectedValue(new Error('MercadoPago is down'));
    const service = new MercadoPagoService();

    await expect(
      service.refundPayment('mp-payment-1', 'host-token')
    ).rejects.toThrow('MercadoPago is down');
  });

  it('throws when no hostAccessToken is given', async () => {
    const service = new MercadoPagoService();

    await expect(service.refundPayment('mp-payment-1')).rejects.toThrow(
      'hostAccessToken is required'
    );
  });
});

describe('MercadoPagoService.createPreference', () => {
  const originalFrontendUrl = process.env.FRONTEND_URL;
  const originalBackendUrl = process.env.BACKEND_URL;

  afterEach(() => {
    process.env.FRONTEND_URL = originalFrontendUrl;
    process.env.BACKEND_URL = originalBackendUrl;
    jest.clearAllMocks();
  });

  it('throws when FRONTEND_URL is not set', async () => {
    delete process.env.FRONTEND_URL;
    const service = new MercadoPagoService();

    await expect(
      service.createPreference({ items: [], paymentId: 'payment-1' })
    ).rejects.toThrow('FRONTEND_URL is not set');
  });

  it('throws when BACKEND_URL is not set', async () => {
    delete process.env.BACKEND_URL;
    const service = new MercadoPagoService();

    await expect(
      service.createPreference({ items: [], paymentId: 'payment-1' })
    ).rejects.toThrow('WEBHOOK_BASE_URL');
  });

  it('throws when no hostAccessToken is given', async () => {
    const service = new MercadoPagoService();

    await expect(
      service.createPreference({ items: [], paymentId: 'payment-1' })
    ).rejects.toThrow('hostAccessToken is required');
  });

  it('includes the payer info to improve the approval rate', async () => {
    mockPreferenceCreate.mockResolvedValue({
      id: 'pref-1',
      init_point: 'https://mp.test/pref-1',
    });
    const service = new MercadoPagoService();

    await service.createPreference({
      items: [{ title: 'Listing', quantity: 1, unit_price: 100 }],
      paymentId: 'payment-1',
      hostAccessToken: 'host-token',
      marketplaceFeeAmount: 10,
      payerEmail: 'guest@example.com',
      payerFirstName: 'Jane',
      payerLastName: 'Doe',
    });

    expect(mockPreferenceCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          marketplace_fee: 10,
          payer: { email: 'guest@example.com', name: 'Jane', surname: 'Doe' },
        }),
      })
    );
  });

  it('omits the payer block when there is no payer email', async () => {
    mockPreferenceCreate.mockResolvedValue({
      id: 'pref-2',
      init_point: 'https://mp.test/pref-2',
    });
    const service = new MercadoPagoService();

    await service.createPreference({
      items: [{ title: 'Listing', quantity: 1, unit_price: 100 }],
      paymentId: 'payment-2',
      hostAccessToken: 'host-token',
      marketplaceFeeAmount: 10,
    });

    const callBody = mockPreferenceCreate.mock.calls[0][0].body;
    expect(callBody.payer).toBeUndefined();
  });
});

describe('MercadoPagoService.processPaymentWebhook', () => {
  const mockRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  const connectedHost = {
    email: 'host@example.com',
    mpAccessToken: 'encrypted(host-access-token)',
    mpTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  };

  beforeEach(() => {
    mockUserFindUnique.mockResolvedValue(connectedHost);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('confirms the booking when the payment is approved', async () => {
    mockPaymentGet.mockResolvedValue({
      id: 999,
      status: 'approved',
      external_reference: 'payment-1',
    });
    mockPaymentUpdate.mockResolvedValue({ bookingId: 'booking-1' });
    mockBookingUpdateMany.mockResolvedValue({ count: 1 });
    mockBookingFindUnique.mockResolvedValue({
      startDate: '2027-01-10',
      endDate: '2027-01-15',
      totalPrice: 100,
      user: { email: 'guest@example.com' },
      listing: { title: 'Loft' },
    });

    const service = new MercadoPagoService();
    const res = mockRes();

    await service.processPaymentWebhook('999', '111', res);

    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { mpUserId: '111' },
    });
    expect(mockPaymentUpdate).toHaveBeenCalledWith({
      where: { id: 'payment-1' },
      data: { status: 'APPROVED', paymentId: '999' },
      select: { bookingId: true },
    });
    expect(mockBookingUpdateMany).toHaveBeenCalledWith({
      where: { id: 'booking-1', status: { not: 'CANCELLED' } },
      data: { status: 'CONFIRMED' },
    });
    expect(mockSendPaymentConfirmedEmail).toHaveBeenCalledWith(
      'guest@example.com',
      expect.objectContaining({ listingTitle: 'Loft' })
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('does not resurrect a booking the auto-cancel job already cancelled', async () => {
    mockPaymentGet.mockResolvedValue({
      id: 999,
      status: 'approved',
      external_reference: 'payment-1',
    });
    mockPaymentUpdate.mockResolvedValue({ bookingId: 'booking-1' });
    mockBookingUpdateMany.mockResolvedValue({ count: 0 });
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();

    const service = new MercadoPagoService();
    const res = mockRes();

    await service.processPaymentWebhook('999', '111', res);

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('already CANCELLED')
    );
    expect(res.status).toHaveBeenCalledWith(200);

    consoleSpy.mockRestore();
  });

  it('cancels the booking when the payment is rejected', async () => {
    mockPaymentGet.mockResolvedValue({
      id: 998,
      status: 'rejected',
      external_reference: 'payment-2',
    });
    mockPaymentUpdate.mockResolvedValue({ bookingId: 'booking-2' });

    const service = new MercadoPagoService();
    const res = mockRes();

    await service.processPaymentWebhook('998', '111', res);

    expect(mockBookingUpdate).toHaveBeenCalledWith({
      where: { id: 'booking-2' },
      data: { status: 'CANCELLED' },
    });
  });

  it('does nothing when the payment has no external_reference', async () => {
    mockPaymentGet.mockResolvedValue({ id: 1, status: 'approved' });

    const service = new MercadoPagoService();
    const res = mockRes();

    await service.processPaymentWebhook('1', '111', res);

    expect(mockPaymentUpdate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('acknowledges and skips MP lookup when the mpUserId has no connected host', async () => {
    mockUserFindUnique.mockResolvedValue(null);
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();

    const service = new MercadoPagoService();
    const res = mockRes();

    await service.processPaymentWebhook('999', '999999', res);

    expect(mockPaymentGet).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not resolve a connected host')
    );
    expect(res.status).toHaveBeenCalledWith(200);

    consoleSpy.mockRestore();
  });

  it('acknowledges and skips MP lookup when the webhook has no user_id at all', async () => {
    const service = new MercadoPagoService();
    const res = mockRes();

    await service.processPaymentWebhook('999', undefined, res);

    expect(mockUserFindUnique).not.toHaveBeenCalled();
    expect(mockPaymentGet).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('MercadoPagoService.processWebhookRequest', () => {
  const mockRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };
  const originalSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET;

  beforeEach(() => {
    mockUserFindUnique.mockResolvedValue({
      email: 'host@example.com',
      mpAccessToken: 'encrypted(host-access-token)',
      mpTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
  });

  afterEach(() => {
    process.env.MERCADOPAGO_WEBHOOK_SECRET = originalSecret;
    jest.clearAllMocks();
  });

  it('returns 401 when the signature is invalid', async () => {
    process.env.MERCADOPAGO_WEBHOOK_SECRET = 'secret';
    const service = new MercadoPagoService();
    const req = { headers: {}, body: {}, query: {} };
    const res = mockRes();

    await service.processWebhookRequest(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('acknowledges but ignores non-payment notifications', async () => {
    delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    const service = new MercadoPagoService();
    const req = { headers: {}, body: { type: 'merchant_order' }, query: {} };
    const res = mockRes();

    await service.processWebhookRequest(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockPaymentGet).not.toHaveBeenCalled();
  });

  it('processes a valid payment notification', async () => {
    delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    mockPaymentGet.mockResolvedValue({
      id: 1,
      status: 'approved',
      external_reference: 'payment-1',
    });
    mockPaymentUpdate.mockResolvedValue({ bookingId: 'booking-1' });

    const service = new MercadoPagoService();
    const req = {
      headers: {},
      body: { type: 'payment', data: { id: '1' }, user_id: 111 },
      query: {},
    };
    const res = mockRes();

    await service.processWebhookRequest(req, res);

    expect(mockPaymentUpdate).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('still responds 200 when processing throws', async () => {
    delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    mockPaymentGet.mockResolvedValue({
      id: 1,
      status: 'approved',
      external_reference: 'payment-1',
    });
    mockPaymentUpdate.mockRejectedValue(new Error('DB down'));

    const service = new MercadoPagoService();
    const req = {
      headers: {},
      body: { type: 'payment', data: { id: '1' }, user_id: 111 },
      query: {},
    };
    const res = mockRes();

    await service.processWebhookRequest(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('MercadoPagoService.buildAuthorizationUrl / verifyOAuthState', () => {
  const originalClientId = process.env.MERCADOPAGO_CLIENT_ID;
  const originalRedirectUri = process.env.MERCADOPAGO_OAUTH_REDIRECT_URI;

  afterEach(() => {
    process.env.MERCADOPAGO_CLIENT_ID = originalClientId;
    process.env.MERCADOPAGO_OAUTH_REDIRECT_URI = originalRedirectUri;
    jest.clearAllMocks();
  });

  it('throws when MERCADOPAGO_CLIENT_ID is not set', () => {
    delete process.env.MERCADOPAGO_CLIENT_ID;
    const service = new MercadoPagoService();

    expect(() => service.buildAuthorizationUrl('host@example.com')).toThrow(
      'MERCADOPAGO_CLIENT_ID is not set'
    );
  });

  it('throws when MERCADOPAGO_OAUTH_REDIRECT_URI is not set', () => {
    delete process.env.MERCADOPAGO_OAUTH_REDIRECT_URI;
    const service = new MercadoPagoService();

    expect(() => service.buildAuthorizationUrl('host@example.com')).toThrow(
      'MERCADOPAGO_OAUTH_REDIRECT_URI is not set'
    );
  });

  it('builds the authorization URL with client_id, redirect_uri and a signed state', () => {
    mockOAuthGetAuthorizationURL.mockReturnValue(
      'https://auth.mercadopago.com/authorization?client_id=abc'
    );
    const service = new MercadoPagoService();

    const url = service.buildAuthorizationUrl('host@example.com');

    expect(mockOAuthGetAuthorizationURL).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          client_id: process.env.MERCADOPAGO_CLIENT_ID,
          redirect_uri: process.env.MERCADOPAGO_OAUTH_REDIRECT_URI,
          state: expect.any(String),
        }),
      })
    );
    expect(url).toBe(
      'https://auth.mercadopago.com/authorization?client_id=abc'
    );

    const [{ options }] = mockOAuthGetAuthorizationURL.mock.calls[0];
    const decoded = jwt.verify(options.state, process.env.JWT_SECRET);
    expect(decoded.email).toBe('host@example.com');
    expect(decoded.type).toBe('mp_oauth_state');
  });

  it('round-trips a state through verifyOAuthState', () => {
    const service = new MercadoPagoService();
    const state = jwt.sign(
      { email: 'host@example.com', type: 'mp_oauth_state' },
      process.env.JWT_SECRET,
      { expiresIn: '10m' }
    );

    expect(service.verifyOAuthState(state)).toBe('host@example.com');
  });

  it('rejects a missing state', () => {
    const service = new MercadoPagoService();

    expect(() => service.verifyOAuthState(undefined)).toThrow(
      'Missing OAuth state'
    );
  });

  it('rejects a state signed for a different purpose', () => {
    const service = new MercadoPagoService();
    const state = jwt.sign(
      { email: 'host@example.com', type: 'access' },
      process.env.JWT_SECRET
    );

    expect(() => service.verifyOAuthState(state)).toThrow(
      'Invalid OAuth state type'
    );
  });

  it('rejects a tampered/invalid state', () => {
    const service = new MercadoPagoService();

    expect(() => service.verifyOAuthState('not-a-real-jwt')).toThrow();
  });
});

describe('MercadoPagoService.exchangeCodeForToken', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('exchanges the code and returns the token data', async () => {
    mockOAuthCreate.mockResolvedValue({
      user_id: 123456,
      access_token: 'access-abc',
      refresh_token: 'refresh-abc',
      expires_in: 15552000,
    });
    const service = new MercadoPagoService();

    const result = await service.exchangeCodeForToken('auth-code-1');

    expect(mockOAuthCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ code: 'auth-code-1' }),
      })
    );
    expect(result).toEqual({
      mpUserId: '123456',
      accessToken: 'access-abc',
      refreshToken: 'refresh-abc',
      expiresIn: 15552000,
    });
  });

  it('propagates errors from MercadoPago', async () => {
    mockOAuthCreate.mockRejectedValue(new Error('invalid_grant'));
    const service = new MercadoPagoService();

    await expect(service.exchangeCodeForToken('bad-code')).rejects.toThrow(
      'invalid_grant'
    );
  });
});

describe('MercadoPagoService.refreshAccessToken', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('throws when the user has no MercadoPago account connected', async () => {
    const service = new MercadoPagoService();

    await expect(
      service.refreshAccessToken({ email: 'host@example.com' })
    ).rejects.toThrow('has no MercadoPago account connected');
  });

  it('returns the decrypted token without refreshing when it is still valid', async () => {
    const service = new MercadoPagoService();
    const user = {
      email: 'host@example.com',
      mpAccessToken: 'encrypted(valid-token)',
      mpRefreshToken: 'encrypted(refresh-token)',
      mpTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1h from now
    };

    const token = await service.refreshAccessToken(user);

    expect(token).toBe('valid-token');
    expect(mockOAuthRefresh).not.toHaveBeenCalled();
  });

  it('refreshes and persists new tokens when the current one is about to expire', async () => {
    mockOAuthRefresh.mockResolvedValue({
      access_token: 'new-access-token',
      refresh_token: 'new-refresh-token',
      expires_in: 15552000,
    });
    const service = new MercadoPagoService();
    const user = {
      email: 'host@example.com',
      mpAccessToken: 'encrypted(old-token)',
      mpRefreshToken: 'encrypted(old-refresh-token)',
      mpTokenExpiresAt: new Date(Date.now() + 60 * 1000), // 1 minute from now
    };

    const token = await service.refreshAccessToken(user);

    expect(mockOAuthRefresh).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          refresh_token: 'old-refresh-token',
        }),
      })
    );
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { email: 'host@example.com' },
      data: {
        mpAccessToken: 'encrypted(new-access-token)',
        mpRefreshToken: 'encrypted(new-refresh-token)',
        mpTokenExpiresAt: expect.any(Date),
      },
    });
    expect(token).toBe('new-access-token');
  });

  it('also refreshes when the token has no expiry recorded at all', async () => {
    mockOAuthRefresh.mockResolvedValue({
      access_token: 'new-access-token',
      refresh_token: 'new-refresh-token',
      expires_in: 15552000,
    });
    const service = new MercadoPagoService();
    const user = {
      email: 'host@example.com',
      mpAccessToken: 'encrypted(old-token)',
      mpRefreshToken: 'encrypted(old-refresh-token)',
      mpTokenExpiresAt: null,
    };

    const token = await service.refreshAccessToken(user);

    expect(token).toBe('new-access-token');
  });
});
