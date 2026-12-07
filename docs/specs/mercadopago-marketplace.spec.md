# Spec: MercadoPago Marketplace (Split Payments)

## Objective

Hoy toda reserva paga a la cuenta de MercadoPago del dueño de la plataforma
(`MERCADOPAGO_ACCESS_TOKEN` fijo en `.env`), sin importar qué `User` publicó el `Listing`.
Como cualquier `User` puede ser host, esto es incorrecto: **cada host debe cobrar en su
propia cuenta de MercadoPago**, y la plataforma se queda con una comisión fija del 10%
sobre cada reserva.

**Usuario:** cualquier `User` que publica un `Listing` (host).

**Éxito se ve así:**
- Un host puede conectar su cuenta de MercadoPago desde el perfil (OAuth) antes de poder
  publicar un listing.
- Cuando un guest reserva, la `Preference` se crea con el `access_token` del host (no el
  global), y con `marketplace_fee` = 10% del `totalPrice`.
- Al pagar, MercadoPago hace el split automáticamente: 90% queda en la cuenta del host,
  10% en la cuenta de la plataforma (cuenta "Integrador" en test).
- Refunds (cancelación de booking confirmado) también se hacen contra la cuenta del host,
  no la global.
- Un host no puede desconectar su cuenta de MercadoPago mientras tenga bookings
  `CONFIRMED` dentro de la ventana de cancelación (para no bloquear un refund futuro).

## Decisiones ya tomadas (no re-discutir en Plan/Tasks)

| Pregunta | Decisión |
|---|---|
| Cálculo de comisión | Porcentaje fijo hardcodeado: **10%** |
| Momento de exigir MP conectado | **Al publicar el listing** (`createListing`), no al reservar |
| Refund con host desconectado | Se **bloquea el `disconnect`** si hay bookings `CONFIRMED` activos/dentro de ventana de cancelación |
| Compatibilidad con flujo viejo | **Reemplazo directo**, sin feature flag (no hay datos de producción reales aún) |
| Alcance | Solo `dsw-backend`; el frontend consume el nuevo contrato pero no se toca acá |
| País | Solo Argentina (`MLA`) |
| Refresh de token OAuth | On-demand (al crear preferencia/refund), no cron |
| Cifrado de tokens | `crypto` nativo de Node con `MP_TOKEN_ENCRYPTION_KEY`, sin librería nueva |

## Tech Stack

- Node.js, Express 5, ES modules (`"type": "module"`)
- Prisma 6 + PostgreSQL
- Zod 4 para validación de schemas
- SDK oficial `mercadopago` v3 (ya en uso)
- Jest 30 + Supertest para tests

## Commands

```bash
npm run dev              # servidor con nodemon
npm test                 # jest
npm run test-coverage    # jest --coverage (piso: 80% branches / 90% funciones / 95% líneas)
npm run lint             # eslint .
npm run lint-fix         # eslint . --fix
npm run format           # prettier --write
npm run migrate:new -- add_mercadopago_oauth_fields   # nueva migración de este feature
npm run migrate:up
```

## Project Structure (archivos que toca este feature)

```
prisma/schema.prisma                        → nuevos campos mp* en User
src/routes/mercadopago.route.js             → +connect, +callback, +disconnect, +status
src/controllers/mercadopago.controller.js   → NUEVO: handlers OAuth (hoy la ruta llama
                                               directo al service; se separa para poder
                                               testear con Prisma mockeado como el resto)
src/services/mercadopago.service.js         → createPreference/refundPayment toman
                                               accessToken por parámetro; +exchangeCodeForToken,
                                               +refreshAccessToken
src/services/mp-token-crypto.service.js     → NUEVO: encrypt/decrypt de tokens OAuth
src/controllers/listings.controller.js      → createListing valida host conectado
src/controllers/bookings.controller.js      → createBooking resuelve host + su token,
                                               calcula marketplace_fee
src/schemas/mercadopago.schema.js           → NUEVO: valida query params de /callback
src/__tests__/unit/...                      → tests unitarios de todo lo anterior
src/__tests__/integration/...               → test de flujo completo connect→booking→webhook
docs/mercadopago-marketplace-plan.md        → plan de arquitectura ya existente (contexto)
docs/specs/mercadopago-marketplace.spec.md  → este archivo
```

## Code Style

Un controller nuevo sigue el patrón exacto de los existentes (Prisma instanciado a nivel de
módulo, try/catch con `console.error` + respuesta JSON, sin capas extra):

```js
// src/controllers/mercadopago.controller.js
import { PrismaClient } from '@prisma/client';
import { MercadoPagoService } from '../services/mercadopago.service.js';

const prisma = new PrismaClient();
const mercadoPagoService = new MercadoPagoService();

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
```

Convenciones a respetar (ya vigentes en el repo):
- Nombrado `camelCase` para funciones/variables, `PascalCase` para clases/servicios.
- Cada handler exportado de forma nombrada (no `export default`), un archivo por recurso.
- Nunca loguear tokens/secrets completos (ver `mercadopago.service.js:96-99` — ya loguea
  parcialmente el webhook secret; el mismo criterio aplica a los tokens OAuth: solo
  longitud/prefijo si hace falta debug).
- Errores de MercadoPago logueados con `status`/`error`/`causes` como ya hace
  `bookings.controller.js:632-636`.

## Testing Strategy

- Framework: Jest + `babel-jest`, igual que el resto del repo.
- **Unit** (`src/__tests__/unit/`): mockear `PrismaClient` con el patrón
  `PrismaClient.mock.results[0].value` ya usado en el repo; mockear el SDK `mercadopago`
  (`OAuth`/`Preference`/`PaymentRefund`) y `mp-token-crypto.service.js`.
  Casos mínimos:
  - `buildAuthorizationUrl` genera la URL con `client_id`/`redirect_uri`/`state` correctos.
  - `exchangeCodeForToken` guarda `mpUserId`/`mpAccessToken` (cifrado)/`mpRefreshToken`/`mpTokenExpiresAt`.
  - `refreshAccessToken` se dispara solo cuando el token está vencido/por vencer, y no
    cuando sigue vigente.
  - `createListing` responde 403 si el host no tiene `mpAccessToken`.
  - `createBooking` calcula `marketplace_fee` = 10% de `totalPrice` y lo manda a
    `createPreference`; usa el `access_token` del host, no el global.
  - `disconnectMercadoPago` responde 409 si hay bookings `CONFIRMED` activos del host.
  - `refundPayment` usa el token del host dueño del booking.
- **Integration** (`src/__tests__/integration/`, Postgres real `bookings_test`): flujo
  connect (mock del intercambio OAuth con MP) → `createListing` → `createBooking` →
  webhook de pago aprobado → verificar `Payment.status = APPROVED` y `Booking.status =
  CONFIRMED`. Solo la llamada de red a MercadoPago se mockea, como ya se hace hoy.
- Coverage: mantener el piso existente en `jest.config.js` (80/90/95). Si el nuevo código
  baja el número, agregar tests hasta volver a cumplirlo — no bajar el umbral.

## Boundaries

- **Always do:**
  - Correr `npm test` y `npm run lint` antes de dar una tarea por terminada.
  - Cifrar `mpAccessToken`/`mpRefreshToken` en DB (nunca texto plano).
  - Usar el `access_token` del host (nunca el global) para crear preferencias y refunds
    una vez migrado.
  - Validar `state` en `/callback` para evitar CSRF y confirmar a qué host pertenece.
- **Ask first:**
  - Cualquier cambio al schema de Prisma más allá de los campos `mp*` ya acordados.
  - Agregar una dependencia nueva (ej. una lib de cifrado en vez de `crypto` nativo).
  - Cambiar el contrato de `POST /api/bookings` de forma incompatible con lo que ya
    consume el frontend actual (fuera de lo descrito acá).
- **Never do:**
  - Loguear `mpAccessToken`/`mpRefreshToken`/`client_secret` completos en texto plano.
  - Commitear `MERCADOPAGO_CLIENT_SECRET` o `MP_TOKEN_ENCRYPTION_KEY` reales al repo.
  - Bajar el piso de cobertura en `jest.config.js` para que pase CI.

## Success Criteria

1. `npm run migrate:up` aplica la migración con los campos `mp*` en `User` sin romper
   datos existentes (todos nullable).
2. Un host sin MercadoPago conectado recibe 403 al intentar `POST /api/listings`
   (`createListing`), con un mensaje claro indicando que debe conectar MercadoPago.
3. `GET /api/mercadopago/connect` devuelve una URL de autorización válida de MercadoPago
   con `client_id`, `redirect_uri` y `state` (`state` atado al `email` del usuario logueado).
4. `GET /api/mercadopago/callback` intercambia el `code` por tokens y los persiste
   cifrados en el `User` correspondiente; redirige al frontend.
5. `POST /api/bookings` sobre un listing de un host conectado crea una `Preference` usando
   el `access_token` del host y `marketplace_fee` = 10% de `totalPrice` (verificable en el
   payload enviado al SDK de MercadoPago, mockeado en tests).
6. Un refund (`cancelBooking` sobre un booking `CONFIRMED`/`APPROVED`) se ejecuta con el
   `access_token` del host dueño del listing, no el token global.
7. `DELETE /api/mercadopago/disconnect` responde 409 si el host tiene bookings
   `CONFIRMED` dentro de la ventana de cancelación, y 200 si no.
8. `npm test` pasa completo y `npm run test-coverage` no baja del piso configurado en
   `jest.config.js`.
9. Probado manualmente end-to-end contra el sandbox de MercadoPago con las 3 cuentas de
   prueba (Vendedor/Comprador/Integrador) descriptas en
   `docs/mercadopago-marketplace-plan.md` §0: el split del pago aparece correctamente
   repartido entre Vendedor (90%) e Integrador (10%).

## API Contract (consumido por `dsw-frontend`)

El frontend (`../dsw-frontend`, spec propia en `docs/specs/mercadopago-marketplace.spec.md`
de ese repo) consume estos endpoints. Las respuestas de error usan siempre la clave
`message` (no `error`) para que `error.response?.data?.message` — el patrón que ya usa
`src/lib/api.js` del frontend para mostrar toasts — funcione sin cambios:

| Endpoint | Response 200 | Error relevante |
|---|---|---|
| `GET /api/mercadopago/connect` | `{ url: string }` | — |
| `GET /api/mercadopago/callback` | Redirect 302 a `${FRONTEND_URL}/profile?mp=connected` | Redirect 302 a `${FRONTEND_URL}/profile?mp=error` si falla el intercambio |
| `GET /api/mercadopago/status` | `{ connected: boolean }` | — |
| `DELETE /api/mercadopago/disconnect` | `{ message: string }` (200) | 409 `{ message: string }` si hay bookings `CONFIRMED` activos |
| `POST /api/listings` (`createListing`) | (sin cambios) | 403 `{ message: string }` si el host no tiene MercadoPago conectado |

## Open Questions

Ninguna bloqueante para arrancar el Plan — quedan como detalles de implementación a
resolver en esa fase:
- Nombre exacto y forma de la tabla/campo de "ventana de cancelación" que determina si un
  booking `CONFIRMED` bloquea el `disconnect` (¿mismo criterio que ya usa `cancelBooking`
  para permitir cancelar, o uno nuevo?).
- Mensaje de error exacto en el frontend cuando `createListing` devuelve 403 por falta de
  conexión MP (copy, no arquitectura).
