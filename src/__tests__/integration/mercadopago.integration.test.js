import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import app from '../../app.js';

jest.mock('mercadopago', () => {
  const actual = jest.requireActual('mercadopago');
  return {
    ...actual,
    MercadoPagoConfig: jest.fn().mockImplementation(() => ({})),
    OAuth: jest.fn().mockImplementation(() => ({
      // Pure/stateless (no network, ignores `this.config`) - safe to keep real.
      getAuthorizationURL: actual.OAuth.prototype.getAuthorizationURL,
      create: jest.fn().mockResolvedValue({
        user_id: 999111,
        access_token: 'sandbox-access-token',
        refresh_token: 'sandbox-refresh-token',
        expires_in: 15552000,
      }),
      refresh: jest.fn(),
    })),
  };
});

const prisma = new PrismaClient();
const suffix = Date.now();

const hostEmail = `mp-host-${suffix}@example.com`;
const password = 'password123';

let provinceId;
let cityId;
let listingId;
let bookingId;
let hostToken;

async function signUpVerifyAndLogin(email, fullName) {
  await request(app).post('/api/auth/signUp').send({
    email,
    fullName,
    password,
    confirmPassword: password,
  });

  const verificationToken = await prisma.emailVerificationToken.findFirst({
    where: { email },
  });
  await request(app)
    .post('/api/auth/verifyEmail')
    .send({ token: verificationToken.token });

  const loginRes = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  return loginRes.body.accessToken;
}

beforeAll(async () => {
  hostToken = await signUpVerifyAndLogin(hostEmail, 'MP Host');
});

afterAll(async () => {
  if (bookingId) await prisma.booking.deleteMany({ where: { id: bookingId } });
  if (listingId) await prisma.listing.deleteMany({ where: { id: listingId } });
  if (cityId) await prisma.city.deleteMany({ where: { id: cityId } });
  if (provinceId)
    await prisma.province.deleteMany({ where: { id: provinceId } });
  await prisma.user.deleteMany({ where: { email: hostEmail } });
  await prisma.$disconnect();
});

describe('MercadoPago connect/status/disconnect flow (integration)', () => {
  it('requires auth to request an authorization URL', async () => {
    const res = await request(app).get('/api/mercadopago/connect');
    expect(res.status).toBe(401);
  });

  it('starts disconnected', async () => {
    const res = await request(app)
      .get('/api/mercadopago/status')
      .set('Authorization', `Bearer ${hostToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ connected: false });
  });

  it('connects the host account end to end via the OAuth callback', async () => {
    const connectRes = await request(app)
      .get('/api/mercadopago/connect')
      .set('Authorization', `Bearer ${hostToken}`);
    expect(connectRes.status).toBe(200);

    const state = new URL(connectRes.body.url).searchParams.get('state');
    expect(state).toBeTruthy();

    const callbackRes = await request(app)
      .get('/api/mercadopago/callback')
      .query({ code: 'test-authorization-code', state });

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.location).toBe(
      `${process.env.FRONTEND_URL}/profile?mp=connected`
    );

    const statusRes = await request(app)
      .get('/api/mercadopago/status')
      .set('Authorization', `Bearer ${hostToken}`);
    expect(statusRes.body).toEqual({ connected: true });

    const user = await prisma.user.findUnique({ where: { email: hostEmail } });
    expect(user.mpUserId).toBe('999111');
    expect(user.mpAccessToken).not.toBe('sandbox-access-token'); // stored encrypted
  });

  it('redirects to the error page for a tampered state', async () => {
    const res = await request(app)
      .get('/api/mercadopago/callback')
      .query({ code: 'test-authorization-code', state: 'not-a-real-state' });

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `${process.env.FRONTEND_URL}/profile?mp=error`
    );
  });

  it('disconnects cleanly when there is no CONFIRMED booking pending', async () => {
    const res = await request(app)
      .delete('/api/mercadopago/disconnect')
      .set('Authorization', `Bearer ${hostToken}`);

    expect(res.status).toBe(200);

    const statusRes = await request(app)
      .get('/api/mercadopago/status')
      .set('Authorization', `Bearer ${hostToken}`);
    expect(statusRes.body).toEqual({ connected: false });
  });

  it('refuses to disconnect while a CONFIRMED booking is still upcoming', async () => {
    // Reconnect first
    const connectRes = await request(app)
      .get('/api/mercadopago/connect')
      .set('Authorization', `Bearer ${hostToken}`);
    const state = new URL(connectRes.body.url).searchParams.get('state');
    await request(app)
      .get('/api/mercadopago/callback')
      .query({ code: 'test-authorization-code', state });

    const province = await prisma.province.create({
      data: { name: `MP Test Province ${suffix}` },
    });
    provinceId = province.id;
    const city = await prisma.city.create({
      data: { name: `MP Test City ${suffix}`, provinceId },
    });
    cityId = city.id;
    const listing = await prisma.listing.create({
      data: {
        title: 'MP integration listing',
        description: 'A place used to test the disconnect guard',
        address: '123 Test St',
        pricePerNight: 100,
        propertyType: 'APARTMENT',
        rooms: 1,
        bathrooms: 1,
        beds: 1,
        petFriendly: false,
        maxGuests: 2,
        cityId,
        userEmail: hostEmail,
      },
    });
    listingId = listing.id;
    const booking = await prisma.booking.create({
      data: {
        listingId,
        userEmail: hostEmail,
        startDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        endDate: new Date(Date.now() + 9 * 24 * 60 * 60 * 1000),
        guests: 1,
        totalPrice: 220,
        status: 'CONFIRMED',
      },
    });
    bookingId = booking.id;

    const res = await request(app)
      .delete('/api/mercadopago/disconnect')
      .set('Authorization', `Bearer ${hostToken}`);

    expect(res.status).toBe(409);

    const statusRes = await request(app)
      .get('/api/mercadopago/status')
      .set('Authorization', `Bearer ${hostToken}`);
    expect(statusRes.body).toEqual({ connected: true });
  });
});
