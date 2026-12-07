process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.BACKEND_URL = 'http://localhost:3000';
process.env.MERCADOPAGO_ACCESS_TOKEN = 'TEST-access-token';
process.env.MERCADOPAGO_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.MERCADOPAGO_CLIENT_ID = 'TEST-client-id';
process.env.MERCADOPAGO_CLIENT_SECRET = 'TEST-client-secret';
process.env.MERCADOPAGO_OAUTH_REDIRECT_URI =
  'http://localhost:3000/api/mercadopago/callback';
process.env.MP_TOKEN_ENCRYPTION_KEY =
  'DDAVp96uoiDV0/lOa79XZ4BCL2Dh19uW1U6fLggq2Kc='; // base64, decodes to 32 bytes
process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
process.env.CLOUDINARY_API_KEY = 'test-api-key';
process.env.CLOUDINARY_API_SECRET = 'test-api-secret';
process.env.GOOGLE_APP_USER = 'test@example.com';
process.env.GOOGLE_APP_PASSWORD = 'test-app-password';
process.env.EMAIL_FROM = 'test@example.com';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5432/bookings_test?schema=public';
