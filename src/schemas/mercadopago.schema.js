import { z } from 'zod';

// Query params MercadoPago sends back to /api/mercadopago/callback. On a
// successful authorization both `code` and `state` are present; if the host
// denies access MercadoPago sends `error` (e.g. `access_denied`) instead of
// `code`, which this schema rejects so we never call the token exchange.
export const mercadoPagoCallbackQuerySchema = z.object({
  code: z.string().min(1),
  state: z.string().min(1),
});
