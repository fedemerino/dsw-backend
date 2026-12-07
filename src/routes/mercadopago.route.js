import { Router } from 'express';
import { MercadoPagoService } from '../services/mercadopago.service.js';
import { authenticateToken } from '../middlewares/auth.middleware.js';
import {
  connectMercadoPago,
  mercadoPagoCallback,
  getMercadoPagoStatus,
  disconnectMercadoPago,
} from '../controllers/mercadopago.controller.js';

const router = Router();
const mercadoPagoService = new MercadoPagoService();

router.post('/webhook', async (req, res) => {
  await mercadoPagoService.processWebhookRequest(req, res);
});

router.get('/connect', authenticateToken, connectMercadoPago);
router.get('/callback', mercadoPagoCallback);
router.get('/status', authenticateToken, getMercadoPagoStatus);
router.delete('/disconnect', authenticateToken, disconnectMercadoPago);

export default router;
