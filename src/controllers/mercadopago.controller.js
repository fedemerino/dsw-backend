import { PrismaClient } from '@prisma/client';
import { MercadoPagoService } from '../services/mercadopago.service.js';
import { encrypt } from '../services/mp-token-crypto.service.js';
import { mercadoPagoCallbackQuerySchema } from '../schemas/mercadopago.schema.js';

const prisma = new PrismaClient();
const mercadoPagoService = new MercadoPagoService();

/**
 * Returns the MercadoPago authorization URL the host should be redirected to
 * in order to connect their account.
 * @param {Object} req - The request object
 * @param {Object} res - The response object
 */
export const connectMercadoPago = async (req, res) => {
  try {
    const { email } = req.user;
    const url = mercadoPagoService.buildAuthorizationUrl(email);
    res.status(200).json({ url });
  } catch (error) {
    console.error('Error building MercadoPago authorization URL:', error);
    res.status(500).json({ message: 'Error connecting MercadoPago' });
  }
};

/**
 * OAuth redirect target - MercadoPago sends the host's browser here with
 * `code`/`state` after they approve or deny the connection. Not behind
 * `authenticateToken`: the host identity travels in the signed `state`, not
 * a bearer token, since this is a full-page browser redirect, not an API call.
 * @param {Object} req - The request object
 * @param {Object} res - The response object
 */
export const mercadoPagoCallback = async (req, res) => {
  const frontendUrl = process.env.FRONTEND_URL;
  try {
    const parsed = mercadoPagoCallbackQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      console.warn(
        `MercadoPago OAuth callback rejected: invalid query params (error=${req.query?.error ?? 'none'})`
      );
      return res.redirect(302, `${frontendUrl}/profile?mp=error`);
    }

    const { code, state } = parsed.data;
    const email = mercadoPagoService.verifyOAuthState(state);
    const { mpUserId, accessToken, refreshToken, expiresIn } =
      await mercadoPagoService.exchangeCodeForToken(code);

    await prisma.user.update({
      where: { email },
      data: {
        mpUserId,
        mpAccessToken: encrypt(accessToken),
        mpRefreshToken: encrypt(refreshToken),
        mpTokenExpiresAt: new Date(Date.now() + expiresIn * 1000),
        mpConnectedAt: new Date(),
      },
    });

    res.redirect(302, `${frontendUrl}/profile?mp=connected`);
  } catch (error) {
    console.error('MercadoPago OAuth callback error:', error?.message ?? error);
    res.redirect(302, `${frontendUrl}/profile?mp=error`);
  }
};

/**
 * Whether the authenticated user currently has a MercadoPago account connected.
 * @param {Object} req - The request object
 * @param {Object} res - The response object
 */
export const getMercadoPagoStatus = async (req, res) => {
  try {
    const { email } = req.user;
    const user = await prisma.user.findUnique({
      where: { email },
      select: { mpAccessToken: true },
    });
    res.status(200).json({ connected: Boolean(user?.mpAccessToken) });
  } catch (error) {
    console.error('Error getting MercadoPago status:', error);
    res.status(500).json({ message: 'Error getting MercadoPago status' });
  }
};

/**
 * Disconnects the authenticated user's MercadoPago account, unless they have
 * a CONFIRMED booking that hasn't started yet - cancelling one of those
 * refunds through MercadoPago using the host's token, so disconnecting first
 * would strand that refund with no way to process it.
 * @param {Object} req - The request object
 * @param {Object} res - The response object
 */
export const disconnectMercadoPago = async (req, res) => {
  try {
    const { email } = req.user;

    const blockingBooking = await prisma.booking.findFirst({
      where: {
        listing: { userEmail: email },
        status: 'CONFIRMED',
        startDate: { gte: new Date() },
      },
    });
    if (blockingBooking) {
      return res.status(409).json({
        message:
          'No podés desconectar MercadoPago mientras tengas reservas confirmadas pendientes de realizarse.',
      });
    }

    await prisma.user.update({
      where: { email },
      data: {
        mpUserId: null,
        mpAccessToken: null,
        mpRefreshToken: null,
        mpTokenExpiresAt: null,
        mpConnectedAt: null,
      },
    });

    res.status(200).json({ message: 'MercadoPago desconectado correctamente' });
  } catch (error) {
    console.error('Error disconnecting MercadoPago:', error);
    res.status(500).json({ message: 'Error disconnecting MercadoPago' });
  }
};
