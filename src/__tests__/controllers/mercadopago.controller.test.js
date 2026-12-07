import { PrismaClient } from '@prisma/client';
import { MercadoPagoService } from '../../services/mercadopago.service.js';
import {
  connectMercadoPago,
  mercadoPagoCallback,
  getMercadoPagoStatus,
  disconnectMercadoPago,
} from '../../controllers/mercadopago.controller.js';

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({
    user: {
      update: jest.fn(),
      findUnique: jest.fn(),
    },
    booking: {
      findFirst: jest.fn(),
    },
  })),
}));

jest.mock('../../services/mercadopago.service.js', () => ({
  MercadoPagoService: jest.fn().mockImplementation(() => ({
    buildAuthorizationUrl: jest.fn(),
    verifyOAuthState: jest.fn(),
    exchangeCodeForToken: jest.fn(),
  })),
}));

jest.mock('../../services/mp-token-crypto.service.js', () => ({
  encrypt: jest.fn((plaintext) => `encrypted(${plaintext})`),
}));

const prismaInstance = PrismaClient.mock.results[0].value;
const { user: userMock, booking: bookingMock } = prismaInstance;
const mercadoPagoServiceInstance = MercadoPagoService.mock.results[0].value;

const mockRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.redirect = jest.fn().mockReturnValue(res);
  return res;
};

afterEach(() => {
  jest.clearAllMocks();
});

describe('connectMercadoPago', () => {
  it('returns the authorization URL for the authenticated user', async () => {
    mercadoPagoServiceInstance.buildAuthorizationUrl.mockReturnValue(
      'https://auth.mercadopago.com/authorization?client_id=abc'
    );
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await connectMercadoPago(req, res);

    expect(
      mercadoPagoServiceInstance.buildAuthorizationUrl
    ).toHaveBeenCalledWith('host@example.com');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      url: 'https://auth.mercadopago.com/authorization?client_id=abc',
    });
  });

  it('returns 500 when building the URL fails', async () => {
    mercadoPagoServiceInstance.buildAuthorizationUrl.mockImplementation(() => {
      throw new Error('MERCADOPAGO_CLIENT_ID is not set');
    });
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await connectMercadoPago(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('mercadoPagoCallback', () => {
  const originalFrontendUrl = process.env.FRONTEND_URL;

  afterEach(() => {
    process.env.FRONTEND_URL = originalFrontendUrl;
  });

  it('persists the encrypted tokens and redirects to the success page', async () => {
    process.env.FRONTEND_URL = 'http://localhost:5173';
    mercadoPagoServiceInstance.verifyOAuthState.mockReturnValue(
      'host@example.com'
    );
    mercadoPagoServiceInstance.exchangeCodeForToken.mockResolvedValue({
      mpUserId: '123456',
      accessToken: 'access-abc',
      refreshToken: 'refresh-abc',
      expiresIn: 15552000,
    });
    const req = { query: { code: 'auth-code-1', state: 'signed-state' } };
    const res = mockRes();

    await mercadoPagoCallback(req, res);

    expect(mercadoPagoServiceInstance.verifyOAuthState).toHaveBeenCalledWith(
      'signed-state'
    );
    expect(
      mercadoPagoServiceInstance.exchangeCodeForToken
    ).toHaveBeenCalledWith('auth-code-1');
    expect(userMock.update).toHaveBeenCalledWith({
      where: { email: 'host@example.com' },
      data: expect.objectContaining({
        mpUserId: '123456',
        mpAccessToken: 'encrypted(access-abc)',
        mpRefreshToken: 'encrypted(refresh-abc)',
        mpTokenExpiresAt: expect.any(Date),
        mpConnectedAt: expect.any(Date),
      }),
    });
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      'http://localhost:5173/profile?mp=connected'
    );
  });

  it('redirects to the error page when the state is invalid', async () => {
    process.env.FRONTEND_URL = 'http://localhost:5173';
    mercadoPagoServiceInstance.verifyOAuthState.mockImplementation(() => {
      throw new Error('Invalid OAuth state type');
    });
    const req = { query: { code: 'auth-code-1', state: 'bad-state' } };
    const res = mockRes();

    await mercadoPagoCallback(req, res);

    expect(userMock.update).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      'http://localhost:5173/profile?mp=error'
    );
  });

  it('redirects to the error page when the code exchange fails', async () => {
    process.env.FRONTEND_URL = 'http://localhost:5173';
    mercadoPagoServiceInstance.verifyOAuthState.mockReturnValue(
      'host@example.com'
    );
    mercadoPagoServiceInstance.exchangeCodeForToken.mockRejectedValue(
      new Error('invalid_grant')
    );
    const req = { query: { code: 'bad-code', state: 'signed-state' } };
    const res = mockRes();

    await mercadoPagoCallback(req, res);

    expect(res.redirect).toHaveBeenCalledWith(
      302,
      'http://localhost:5173/profile?mp=error'
    );
  });

  it('redirects to the error page without exchanging when the host denied access', async () => {
    process.env.FRONTEND_URL = 'http://localhost:5173';
    const req = { query: { error: 'access_denied', state: 'signed-state' } };
    const res = mockRes();

    await mercadoPagoCallback(req, res);

    expect(mercadoPagoServiceInstance.verifyOAuthState).not.toHaveBeenCalled();
    expect(
      mercadoPagoServiceInstance.exchangeCodeForToken
    ).not.toHaveBeenCalled();
    expect(userMock.update).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      'http://localhost:5173/profile?mp=error'
    );
  });

  it('redirects to the error page when the state is missing', async () => {
    process.env.FRONTEND_URL = 'http://localhost:5173';
    const req = { query: { code: 'auth-code-1' } };
    const res = mockRes();

    await mercadoPagoCallback(req, res);

    expect(
      mercadoPagoServiceInstance.exchangeCodeForToken
    ).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      'http://localhost:5173/profile?mp=error'
    );
  });
});

describe('getMercadoPagoStatus', () => {
  it('returns connected: true when the user has an access token', async () => {
    userMock.findUnique.mockResolvedValue({ mpAccessToken: 'encrypted(x)' });
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await getMercadoPagoStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ connected: true });
  });

  it('returns connected: false when the user has no access token', async () => {
    userMock.findUnique.mockResolvedValue({ mpAccessToken: null });
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await getMercadoPagoStatus(req, res);

    expect(res.json).toHaveBeenCalledWith({ connected: false });
  });

  it('returns 500 when the lookup fails', async () => {
    userMock.findUnique.mockRejectedValue(new Error('DB down'));
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await getMercadoPagoStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('disconnectMercadoPago', () => {
  it('clears the MercadoPago fields when there is no blocking booking', async () => {
    bookingMock.findFirst.mockResolvedValue(null);
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await disconnectMercadoPago(req, res);

    expect(bookingMock.findFirst).toHaveBeenCalledWith({
      where: {
        listing: { userEmail: 'host@example.com' },
        status: 'CONFIRMED',
        startDate: { gte: expect.any(Date) },
      },
    });
    expect(userMock.update).toHaveBeenCalledWith({
      where: { email: 'host@example.com' },
      data: {
        mpUserId: null,
        mpAccessToken: null,
        mpRefreshToken: null,
        mpTokenExpiresAt: null,
        mpConnectedAt: null,
      },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('returns 409 and does not touch the user when a CONFIRMED booking is pending', async () => {
    bookingMock.findFirst.mockResolvedValue({ id: 'booking-1' });
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await disconnectMercadoPago(req, res);

    expect(userMock.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('returns 500 when the booking lookup fails', async () => {
    bookingMock.findFirst.mockRejectedValue(new Error('DB down'));
    const req = { user: { email: 'host@example.com' } };
    const res = mockRes();

    await disconnectMercadoPago(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
  });
});
