# Plan: Migración a MercadoPago Marketplace (Split Payments)

## Contexto

Hoy `MercadoPagoService` usa un único `MERCADOPAGO_ACCESS_TOKEN` (tu cuenta) para crear
todas las preferencias de pago. Eso significa que **todo el dinero de todas las reservas
entra a tu cuenta**, sin importar quién sea el host del `Listing`. Como cualquier usuario
puede publicar un `Listing` (ser host), esto es incorrecto: cada host debe cobrar en su
propia cuenta de MercadoPago, y la plataforma debe quedarse solo con una comisión.

La solución es el modelo **Marketplace** de MercadoPago: cada host conecta su cuenta vía
OAuth, y las preferencias de pago se crean con el `access_token` del host + un
`marketplace_fee` (tu comisión), que MercadoPago reparte automáticamente ("split" del pago).

## 0. Cuentas y aplicación en MercadoPago (cómo se prueba)

1. Desde tu cuenta real (main) en [Tus integraciones](https://www.mercadopago.com/developers/panel/app),
   creás **una aplicación nueva** eligiendo el tipo de integración **Marketplace** (esto
   habilita el flujo OAuth y te pide un `redirect_uri`). Ahí obtenés `Client ID` y
   `Client Secret`.
2. Dentro de esa misma aplicación, en la sección **Cuentas de prueba**, generás hasta 3
   cuentas de prueba con roles distintos:
   - **Vendedor** → simula a un host conectando su cuenta.
   - **Comprador** → simula al guest pagando la reserva.
   - **Integrador** → representa al marketplace (vos) y es quien recibe el `marketplace_fee`.
3. Flujo de prueba: te logueás como **Vendedor** para autorizar la app (OAuth) → creás una
   reserva y pagás logueado como **Comprador**, usando [tarjetas de prueba](https://www.mercadopago.com/developers/es/docs/your-integrations/test/cards)
   → verificás que la comisión quede acreditada en la cuenta **Integrador** y el resto en
   la cuenta **Vendedor**.
4. Las credenciales de test de tu aplicación (`MERCADOPAGO_ACCESS_TOKEN` de test, `Client ID`/`Client Secret` de test) son las que van en tu `.env` de desarrollo. En producción, la misma aplicación tiene credenciales de producción separadas (no hace falta crear otra app).

## 1. Estado actual vs. objetivo

| | Actual | Objetivo |
|---|---|---|
| Access token usado | Uno solo, tuyo, en `.env` | El del host (`User` dueño del `Listing`), guardado en DB |
| Quién cobra | Vos (siempre) | El host, menos tu comisión |
| Requisito para publicar un `Listing` | Ninguno | Host debe tener MercadoPago conectado |
| Nuevo flujo | — | Botón "Conectar con MercadoPago" (OAuth) |

## 2. Cambios en el modelo de datos (`prisma/schema.prisma`)

Agregar al modelo `User` los campos de la conexión OAuth del host:

```prisma
model User {
  // ...campos existentes...
  mpUserId          String?   @unique   // user_id de MercadoPago del host
  mpAccessToken     String?             // access_token OAuth (cifrado en DB, ver §9)
  mpRefreshToken    String?             // refresh_token OAuth
  mpTokenExpiresAt  DateTime?
  mpConnectedAt     DateTime?
}
```

No hace falta un modelo nuevo: alcanza con estos campos en `User`, ya que `Listing.userEmail`
ya apunta al host.

Migración: `npm run migrate:new -- add_mercadopago_oauth_fields`.

## 3. Flujo de conexión OAuth del host

Nuevas rutas en `src/routes/mercadopago.routes.js` (protegidas con `authenticateToken`):

- `GET /api/mercadopago/connect`
  Redirige (o devuelve la URL) a:
  `https://auth.mercadopago.com/authorization?client_id=...&response_type=code&platform_id=mp&redirect_uri=...&state=<jwt o csrf token con el email del host>`

- `GET /api/mercadopago/callback`
  MercadoPago redirige acá con `?code=...&state=...`. El backend:
  1. Valida `state` (evita CSRF, identifica qué host está conectando).
  2. Intercambia el `code` por tokens (`POST https://api.mercadopago.com/oauth/token`,
     `grant_type=authorization_code`).
  3. Guarda `mpUserId`, `mpAccessToken`, `mpRefreshToken`, `mpTokenExpiresAt` en el `User`.
  4. Redirige al frontend (`FRONTEND_URL/profile?mp=connected`).

- `DELETE /api/mercadopago/disconnect`
  Borra los campos `mp*` del `User` (el host deja de poder recibir pagos hasta reconectar).

- `GET /api/mercadopago/status` (opcional, para que el frontend sepa si mostrar el botón
  "Conectar" o "Conectado ✓").

## 4. Cambios en `src/services/mercadopago.service.js`

- **`createPreference`** pasa a requerir el `access_token` del host (no el global), y a
  incluir `marketplace_fee`:

  ```js
  async createPreference({ items, paymentId, hostAccessToken, marketplaceFeeAmount, payerEmail, ... }) {
    const hostClient = new MercadoPagoConfig({ accessToken: hostAccessToken });
    const preference = new Preference(hostClient);
    const response = await preference.create({
      body: {
        items,
        marketplace_fee: marketplaceFeeAmount, // tu comisión, en la moneda del pago
        external_reference: paymentId,
        // ...resto igual...
      },
    });
    return response;
  }
  ```

  El `MercadoPagoConfig` deja de construirse una sola vez en el constructor con el token
  global; se construye por-request con el token del host.

- **Refresh de tokens**: agregar `refreshHostToken(user)` que llama a
  `POST /oauth/token` con `grant_type=refresh_token` cuando `mpTokenExpiresAt` está vencido
  o por vencer, y actualiza el `User`. Se invoca antes de `createPreference` (y opcionalmente
  antes de refunds, que también deben hacerse con el token del host).

- **`refundPayment`** debe usar el `access_token` del host dueño del booking, no el global.

- **El webhook sí necesita un cambio de fondo** (corregido durante la implementación —
  esto originalmente decía "no necesita cambios"): no se puede resolver el host a partir de
  `external_reference`, porque ese dato recién se conoce *después* de consultar el pago en
  MercadoPago, y consultarlo ya requiere el token del host — es un problema de huevo y
  gallina. La solución real: MercadoPago incluye un campo `user_id` (el user id de
  MercadoPago del vendedor) directamente en el **body** de cada notificación de webhook,
  *antes* de cualquier llamada a la API. `processPaymentWebhook` ahora resuelve el host por
  `user_id` → `User.mpUserId` (nuevo método `resolveHostAccessTokenByMpUserId`) y recién con
  ese token llama a `paymentClient.get`. Si no encuentra un host conectado con ese
  `mpUserId`, acknowledgea (`200`) sin procesar nada.

## 5. Cambios en el flujo de creación de booking (`bookings.controller.js` o similar)

Antes de crear la `Preference`:

1. Buscar el `Listing` → su `User` (host) → validar que tenga `mpAccessToken` (host conectado).
   Si no, responder 409/422 ("Este host todavía no configuró sus cobros").
2. Refrescar el token del host si está vencido (§4).
3. Calcular `marketplaceFeeAmount` (tu comisión — ver §9, definir % o monto fijo).
4. Llamar a `createPreference` pasando `hostAccessToken` y `marketplaceFeeAmount`.

## 6. Endpoints nuevos/modificados (resumen)

| Método | Ruta | Cambio |
|---|---|---|
| GET | `/api/mercadopago/connect` | **Nuevo** — inicia OAuth |
| GET | `/api/mercadopago/callback` | **Nuevo** — recibe `code`, guarda tokens |
| DELETE | `/api/mercadopago/disconnect` | **Nuevo** |
| GET | `/api/mercadopago/status` | **Nuevo** (opcional) |
| POST | `/api/bookings` | Modificado — valida host conectado, usa su token |
| POST | `/api/mercadopago/webhook` | Sin cambios de contrato, sí de implementación interna |

## 7. Variables de entorno nuevas

```
MERCADOPAGO_CLIENT_ID=...
MERCADOPAGO_CLIENT_SECRET=...
MERCADOPAGO_OAUTH_REDIRECT_URI=${BACKEND_URL}/api/mercadopago/callback
MERCADOPAGO_MARKETPLACE_FEE_PERCENT=... # o un monto fijo, a definir
```

`MERCADOPAGO_ACCESS_TOKEN` (el actual) puede quedar para casos donde la propia plataforma
necesite operar sin un host (ej. refunds administrativos) o eliminarse si no se usa más.

## 8. Consideraciones / edge cases

- **Tokens en DB**: `mpAccessToken`/`mpRefreshToken` son secretos — cifrarlos en reposo
  (ej. `crypto` con una `MP_TOKEN_ENCRYPTION_KEY`) en vez de guardarlos en texto plano.
- **Expiración**: los `access_token` de OAuth de MP expiran (normalmente 180 días) y hay que
  refrescarlos con el `refresh_token` antes de usarlos.
- **Host desconecta su cuenta**: bookings ya `CONFIRMED`/pagados no se ven afectados, pero
  no debería poder generarse un nuevo `Payment` para sus listings hasta reconectar.
- **Reservas ya creadas con el modelo viejo**: al migrar, definir si los pagos "en vuelo"
  (PENDING) se dejan completar con el token global o se cancelan.
- **Comisión**: decidir si es un % fijo, variable por host, o configurable — esto define el
  cálculo de `marketplaceFeeAmount` en el booking controller.
- **Webhook**: la app registrada para el webhook (`notification_url`) sigue siendo la tuya;
  MP notifica igual sin importar de qué cuenta sea el pago, mientras la preferencia se haya
  creado con `notification_url` apuntando a tu backend.

## 9. Fases de implementación sugeridas

1. Migración de schema (`User.mp*` fields) + cifrado de tokens.
2. Endpoints OAuth (`connect`/`callback`/`disconnect`/`status`) + tests.
3. Refactor de `MercadoPagoService` para tomar `access_token` por parámetro + refresh logic.
4. Refactor de `bookings.controller.js` para exigir host conectado y calcular `marketplace_fee`.
5. Ajustar tests existentes (unit: mock de tokens de host; integration: usar cuentas de
   prueba Vendedor/Comprador/Integrador reales contra el sandbox de MP).
6. Frontend: botón "Conectar con MercadoPago" en el perfil del host, bloqueo de publicación/
   reserva si no está conectado.
7. Probar end-to-end con las 3 cuentas de prueba (§0) antes de pasar a producción.

## 10. Decisiones (ya resueltas e implementadas)

Ver el spec completo en `docs/specs/mercadopago-marketplace.spec.md` para el detalle — acá
solo el resumen de qué se decidió:

- **Comisión**: 10% fijo, hardcodeado (no configurable por admin, no es un monto fijo).
- **Momento de exigencia**: al publicar el listing (`POST /api/listings`), no al reservar.
  `createBooking` igual valida de nuevo de forma defensiva.
- **Refund con host desconectado**: se bloquea el `disconnect` (`409`) mientras el host
  tenga una `Booking` `CONFIRMED` con `startDate` todavía futura.
- **Compatibilidad**: reemplazo directo de `POST /api/bookings`, sin feature flag (no había
  datos de producción reales todavía).

Estado de la implementación: backend (Fases 1-3 del plan) y frontend (Fase 4) completos y
con tests pasando. Pendiente únicamente el setup manual de la aplicación MercadoPago real
(§0 de este documento) para poder probar el flujo end-to-end contra el sandbox.
