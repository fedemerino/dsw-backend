import { PrismaClient } from '@prisma/client';
import jwt from 'jsonwebtoken';
import {
  MercadoPagoConfig,
  Payment,
  Preference,
  PaymentRefund,
  OAuth,
  WebhookSignatureValidator,
  InvalidWebhookSignatureError,
} from 'mercadopago';
import { MailService } from './mail.service.js';
import { encrypt, decrypt } from './mp-token-crypto.service.js';

// Safety margin before actually refreshing an OAuth access token - refresh a
// little early rather than risk using one that expires mid-request.
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const OAUTH_STATE_TYPE = 'mp_oauth_state';

export class MercadoPagoService {
  constructor() {
    this.client = new MercadoPagoConfig({
      accessToken: process.env.MERCADOPAGO_ACCESS_TOKEN,
    });
    this.prisma = new PrismaClient();
    this.mailService = new MailService();
  }

  /**
   * Builds the MercadoPago authorization URL a host should be redirected to
   * in order to connect their account (OAuth 2.0 authorization-code flow).
   * @param {string} hostEmail - Email of the host initiating the connection
   * @returns {string} Full `https://auth.mercadopago.com/authorization` URL
   */
  buildAuthorizationUrl(hostEmail) {
    const clientId = process.env.MERCADOPAGO_CLIENT_ID?.trim();
    const redirectUri = process.env.MERCADOPAGO_OAUTH_REDIRECT_URI?.trim();
    if (!clientId) {
      throw new Error(
        'MERCADOPAGO_CLIENT_ID is not set. Add it to your .env - see docs/mercadopago-marketplace-plan.md'
      );
    }
    if (!redirectUri) {
      throw new Error(
        'MERCADOPAGO_OAUTH_REDIRECT_URI is not set. Add it to your .env - see docs/mercadopago-marketplace-plan.md'
      );
    }

    const state = jwt.sign(
      { email: hostEmail, type: OAUTH_STATE_TYPE },
      process.env.JWT_SECRET,
      { expiresIn: '10m' }
    );

    const oauth = new OAuth(this.client);
    return oauth.getAuthorizationURL({
      options: { client_id: clientId, redirect_uri: redirectUri, state },
    });
  }

  /**
   * Verifies and decodes a `state` value produced by `buildAuthorizationUrl`.
   * @param {string} state
   * @returns {string} The host email encoded in the state
   * @throws if the state is missing, expired, tampered with, or not one of ours
   */
  verifyOAuthState(state) {
    if (!state) {
      throw new Error('Missing OAuth state');
    }
    const decoded = jwt.verify(state, process.env.JWT_SECRET);
    if (decoded.type !== OAUTH_STATE_TYPE) {
      throw new Error('Invalid OAuth state type');
    }
    return decoded.email;
  }

  /**
   * Exchanges a temporary authorization `code` (received on the OAuth
   * callback redirect) for a long-lived access/refresh token pair.
   * @param {string} code
   * @returns {Promise<{ mpUserId: string, accessToken: string, refreshToken: string, expiresIn: number }>}
   */
  async exchangeCodeForToken(code) {
    const oauth = new OAuth(this.client);
    const response = await oauth.create({
      body: {
        client_id: process.env.MERCADOPAGO_CLIENT_ID?.trim(),
        client_secret: process.env.MERCADOPAGO_CLIENT_SECRET?.trim(),
        redirect_uri: process.env.MERCADOPAGO_OAUTH_REDIRECT_URI?.trim(),
        code,
      },
    });
    return {
      mpUserId: String(response.user_id),
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      expiresIn: response.expires_in,
    };
  }

  /**
   * Returns a valid (decrypted) MercadoPago access token for the given host,
   * transparently refreshing it first if it's expired or about to expire.
   * @param {{ email: string, mpAccessToken: string, mpRefreshToken: string, mpTokenExpiresAt: Date|string|null }} user
   * @returns {Promise<string>} A usable plaintext access token
   */
  async refreshAccessToken(user) {
    if (!user?.mpAccessToken) {
      throw new Error(
        `User ${user?.email ?? '(unknown)'} has no MercadoPago account connected`
      );
    }

    const expiresAt = user.mpTokenExpiresAt
      ? new Date(user.mpTokenExpiresAt).getTime()
      : 0;
    const isExpiringSoon = expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS;
    if (!isExpiringSoon) {
      return decrypt(user.mpAccessToken);
    }

    const oauth = new OAuth(this.client);
    const response = await oauth.refresh({
      body: {
        client_id: process.env.MERCADOPAGO_CLIENT_ID?.trim(),
        client_secret: process.env.MERCADOPAGO_CLIENT_SECRET?.trim(),
        refresh_token: decrypt(user.mpRefreshToken),
      },
    });

    await this.prisma.user.update({
      where: { email: user.email },
      data: {
        mpAccessToken: encrypt(response.access_token),
        mpRefreshToken: encrypt(response.refresh_token),
        mpTokenExpiresAt: new Date(Date.now() + response.expires_in * 1000),
      },
    });

    return response.access_token;
  }

  /**
   * Creates a new preference for a payment. The preference is created under
   * the HOST's own MercadoPago account (marketplace/split-payment model) -
   * `hostAccessToken` is required, and `marketplaceFeeAmount` is the
   * platform's cut, deducted by MercadoPago at settlement time.
   * @param {Object} options
   * @param {Object[]} options.items - Items to pay (title, description, quantity, unit_price)
   * @param {string} options.paymentId - Our DB Payment id (used as external_reference for webhook)
   * @param {string} options.hostAccessToken - The connected host's OAuth access token
   * @param {number} options.marketplaceFeeAmount - Platform commission, in the same currency
   * @param {string} options.payerEmail - Buyer's email (improves approval rate)
   * @param {string} options.payerFirstName - Buyer's first name (improves approval rate)
   * @param {string} options.payerLastName - Buyer's last name (improves approval rate)
   * @returns {Promise<Object>} The preference created (id, init_point, ...)
   */
  async createPreference({
    items,
    paymentId,
    hostAccessToken,
    marketplaceFeeAmount,
    payerEmail,
    payerFirstName,
    payerLastName,
  }) {
    const frontendUrl = process.env.FRONTEND_URL?.trim();
    if (!frontendUrl) {
      throw new Error(
        'FRONTEND_URL is not set. Add it to your .env (e.g. FRONTEND_URL=http://localhost:5173)'
      );
    }

    const webhookBaseUrl = process.env.BACKEND_URL?.trim();
    if (!webhookBaseUrl) {
      throw new Error(
        'WEBHOOK_BASE_URL (or BACKEND_URL) is not set. Add it to your .env (e.g. WEBHOOK_BASE_URL=https://xxxx.ngrok-free.app)'
      );
    }

    if (!hostAccessToken) {
      throw new Error(
        'hostAccessToken is required to create a MercadoPago preference (the host must be connected)'
      );
    }

    const hostClient = new MercadoPagoConfig({ accessToken: hostAccessToken });
    const preference = new Preference(hostClient);
    const response = await preference.create({
      body: {
        items,
        external_reference: paymentId,
        marketplace_fee: marketplaceFeeAmount,
        statement_descriptor: 'RESERVAR',
        ...(frontendUrl.startsWith('https://') && { auto_return: 'approved' }),
        back_urls: {
          success: `${frontendUrl}/payments/success`,
          failure: `${frontendUrl}/payments/failure`,
          pending: `${frontendUrl}/payments/pending`,
        },
        notification_url: `${webhookBaseUrl}/api/mercadopago/webhook`,
        payment_methods: {
          installments: 1,
        },
        ...(payerEmail && {
          payer: {
            email: payerEmail,
            name: payerFirstName,
            surname: payerLastName,
          },
        }),
      },
    });
    return response;
  }

  /**
   * Fully refunds a MercadoPago payment. Must run against the same host
   * account that collected the payment.
   * @param {string} paymentId - MercadoPago's own payment id (our `Payment.paymentId`, NOT `Payment.id`)
   * @param {string} hostAccessToken - The connected host's OAuth access token
   * @returns {Promise<Object>} The refund resource created by MercadoPago
   */
  async refundPayment(paymentId, hostAccessToken) {
    if (!hostAccessToken) {
      throw new Error(
        'hostAccessToken is required to refund a MercadoPago payment'
      );
    }
    const hostClient = new MercadoPagoConfig({ accessToken: hostAccessToken });
    const refundClient = new PaymentRefund(hostClient);
    return refundClient.total({ payment_id: paymentId });
  }

  /**
   * Validates x-signature from Mercado Pago (optional; set MERCADOPAGO_WEBHOOK_SECRET)
   */
  validateWebhookSignature(req) {
    const secret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
    if (!secret) return true;
    console.log(
      `MP webhook: validating with secret len=${secret.length} prefix=${secret.slice(0, 7)}... ` +
        `raw x-signature="${req.headers['x-signature']}" raw x-request-id="${req.headers['x-request-id']}" ` +
        `raw data.id (query)="${req.query['data.id']}" raw data.id (body)="${req.body?.data?.id}"`
    );

    try {
      WebhookSignatureValidator.validate({
        xSignature: req.headers['x-signature'],
        xRequestId: req.headers['x-request-id'],
        dataId: req.query['data.id'],
        secret,
      });
      return true;
    } catch (err) {
      if (err instanceof InvalidWebhookSignatureError) {
        console.warn(
          `MP webhook signature invalid: reason=${err.reason} requestId=${err.requestId} ts=${err.timestamp}`
        );
        return false;
      }
      throw err;
    }
  }

  /**
   * Handles webhook request: validates, fetches payment from MP, updates our Payment.
   * Always responds with 200 so MP stops retrying (doc requires 200 within 22s).
   */
  async processWebhookRequest(req, res) {
    try {
      if (!this.validateWebhookSignature(req)) {
        return res.status(401).json({ error: 'Invalid signature' });
      }

      const type = req.body?.type ?? req.query?.type;
      const dataId = req.body?.data?.id ?? req.query?.['data.id'];
      // MercadoPago includes the seller's own user_id in every marketplace
      // webhook body - that's how we know which host's token to fetch the
      // payment with, before we even know the booking/external_reference.
      const mpUserId = req.body?.user_id ?? req.query?.user_id;

      if (type !== 'payment' || !dataId) {
        return res.status(200).json({ ok: true });
      }

      await this.processPaymentWebhook(dataId, mpUserId, res);
    } catch (err) {
      console.error('Webhook error:', err);
      res.status(200).json({ ok: true });
    }
  }

  /**
   * Looks up the connected host that owns `mpUserId` and returns a valid
   * (refreshed if needed) access token for them, or null if there is none.
   * @param {string|number} mpUserId
   * @returns {Promise<string|null>}
   */
  async resolveHostAccessTokenByMpUserId(mpUserId) {
    if (!mpUserId) return null;
    const user = await this.prisma.user.findUnique({
      where: { mpUserId: String(mpUserId) },
    });
    if (!user?.mpAccessToken) return null;
    return this.refreshAccessToken(user);
  }

  /**
   * Fetches payment from MP by id, maps status, updates our Payment by external_reference.
   * Fetches using the HOST's own token (resolved from the webhook's `user_id`),
   * since the payment lives in the host's MercadoPago account, not ours.
   */
  async processPaymentWebhook(mpPaymentId, mpUserId, res) {
    const hostAccessToken =
      await this.resolveHostAccessTokenByMpUserId(mpUserId);
    if (!hostAccessToken) {
      console.warn(
        `MP webhook: could not resolve a connected host for mpUserId=${mpUserId} (paymentId=${mpPaymentId})`
      );
      return res.status(200).json({ ok: true });
    }

    const hostClient = new MercadoPagoConfig({ accessToken: hostAccessToken });
    const paymentClient = new Payment(hostClient);
    const raw = await paymentClient.get({ id: mpPaymentId }).catch(() => null);
    const mpPayment = raw?.body ?? raw;
    if (!mpPayment || !mpPayment.external_reference) {
      return res.status(200).json({ ok: true });
    }

    const dbPaymentId = mpPayment.external_reference;
    const statusMap = {
      approved: 'APPROVED',
      rejected: 'REJECTED',
      refunded: 'REFUNDED',
      cancelled: 'REJECTED',
    };
    const status = statusMap[mpPayment.status] ?? 'PENDING';

    const updated = await this.prisma.payment.update({
      where: { id: dbPaymentId },
      data: {
        status,
        paymentId: String(mpPayment.id),
      },
      select: { bookingId: true },
    });

    if (updated?.bookingId) {
      if (status === 'APPROVED') {
        // Conditional update: if the 24h auto-cancel job already cancelled
        // this booking before this (possibly late) webhook arrived, don't
        // resurrect it - flag it instead, since the guest was likely charged
        // for a booking we already gave up as expired.
        const result = await this.prisma.booking.updateMany({
          where: { id: updated.bookingId, status: { not: 'CANCELLED' } },
          data: { status: 'CONFIRMED' },
        });
        if (result.count === 0) {
          console.warn(
            `Payment ${dbPaymentId} approved for booking ${updated.bookingId} but it was already CANCELLED — may need manual refund.`
          );
        } else {
          const confirmedBooking = await this.prisma.booking.findUnique({
            where: { id: updated.bookingId },
            select: {
              startDate: true,
              endDate: true,
              totalPrice: true,
              user: { select: { email: true } },
              listing: { select: { title: true } },
            },
          });
          if (confirmedBooking) {
            await this.mailService.sendPaymentConfirmedEmail(
              confirmedBooking.user.email,
              {
                listingTitle: confirmedBooking.listing.title,
                startDate: confirmedBooking.startDate,
                endDate: confirmedBooking.endDate,
                totalPrice: confirmedBooking.totalPrice,
              }
            );
          }
        }
      } else if (status === 'REJECTED') {
        await this.prisma.booking.update({
          where: { id: updated.bookingId },
          data: { status: 'CANCELLED' },
        });
      }
    }

    return res.status(200).json({ ok: true });
  }
}
