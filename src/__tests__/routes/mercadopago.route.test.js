import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { MercadoPagoService } from '../../services/mercadopago.service.js';
import mercadoPagoRouter from '../../routes/mercadopago.route.js';

jest.mock('../../services/mercadopago.service.js', () => ({
  MercadoPagoService: jest.fn().mockImplementation(() => ({
    processWebhookRequest: jest.fn((req, res) =>
      res.status(200).json({ ok: true })
    ),
    buildAuthorizationUrl: jest
      .fn()
      .mockReturnValue('https://auth.mercadopago.com/authorization'),
    verifyOAuthState: jest.fn().mockReturnValue('host@example.com'),
    exchangeCodeForToken: jest.fn().mockResolvedValue({
      mpUserId: '1',
      accessToken: 'a',
      refreshToken: 'r',
      expiresIn: 100,
    }),
  })),
}));

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({
    user: { update: jest.fn(), findUnique: jest.fn() },
    booking: { findFirst: jest.fn().mockResolvedValue(null) },
  })),
}));

const app = express();
app.use(express.json());
app.use('/api/mercadopago', mercadoPagoRouter);

const validToken = () =>
  jwt.sign(
    { email: 'host@example.com', type: 'access' },
    process.env.JWT_SECRET
  );

afterEach(() => {
  jest.clearAllMocks();
});

describe('POST /api/mercadopago/webhook', () => {
  it('delegates to MercadoPagoService.processWebhookRequest', async () => {
    const res = await request(app)
      .post('/api/mercadopago/webhook')
      .send({ type: 'payment', data: { id: '123' } });

    expect(res.status).toBe(200);
    expect(MercadoPagoService).toHaveBeenCalled();
    // The route file and the mercadopago.controller.js it imports each hold
    // their own MercadoPagoService instance - find whichever one handled it.
    const calledInstance = MercadoPagoService.mock.results.find(
      (r) => r.value.processWebhookRequest.mock.calls.length > 0
    );
    expect(calledInstance).toBeDefined();
  });
});

describe('GET /api/mercadopago/connect', () => {
  it('requires authentication', async () => {
    const res = await request(app).get('/api/mercadopago/connect');
    expect(res.status).toBe(401);
  });

  it('returns the authorization URL when authenticated', async () => {
    const res = await request(app)
      .get('/api/mercadopago/connect')
      .set('Authorization', `Bearer ${validToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://auth.mercadopago.com/authorization');
  });
});

describe('GET /api/mercadopago/callback', () => {
  it('does not require authentication (MercadoPago redirects the browser here)', async () => {
    const res = await request(app)
      .get('/api/mercadopago/callback')
      .query({ code: 'abc', state: 'signed' });

    expect(res.status).toBe(302);
  });
});

describe('GET /api/mercadopago/status', () => {
  it('requires authentication', async () => {
    const res = await request(app).get('/api/mercadopago/status');
    expect(res.status).toBe(401);
  });
});

describe('DELETE /api/mercadopago/disconnect', () => {
  it('requires authentication', async () => {
    const res = await request(app).delete('/api/mercadopago/disconnect');
    expect(res.status).toBe(401);
  });
});
