describe('mp-token-crypto.service', () => {
  const originalKey = process.env.MP_TOKEN_ENCRYPTION_KEY;

  afterEach(() => {
    process.env.MP_TOKEN_ENCRYPTION_KEY = originalKey;
    jest.resetModules();
  });

  it('round-trips a plaintext string', async () => {
    const { encrypt, decrypt } = await import(
      '../../services/mp-token-crypto.service.js'
    );

    const ciphertext = encrypt('APP_USR-secret-token-value');

    expect(ciphertext).not.toBe('APP_USR-secret-token-value');
    expect(decrypt(ciphertext)).toBe('APP_USR-secret-token-value');
  });

  it('produces a different ciphertext each time (random IV)', async () => {
    const { encrypt } = await import(
      '../../services/mp-token-crypto.service.js'
    );

    expect(encrypt('same-value')).not.toBe(encrypt('same-value'));
  });

  it('throws at import time when MP_TOKEN_ENCRYPTION_KEY is missing', async () => {
    jest.resetModules();
    delete process.env.MP_TOKEN_ENCRYPTION_KEY;

    await expect(
      import('../../services/mp-token-crypto.service.js')
    ).rejects.toThrow('MP_TOKEN_ENCRYPTION_KEY is not set');
  });

  it('throws at import time when MP_TOKEN_ENCRYPTION_KEY is the wrong length', async () => {
    jest.resetModules();
    process.env.MP_TOKEN_ENCRYPTION_KEY =
      Buffer.from('too-short').toString('base64');

    await expect(
      import('../../services/mp-token-crypto.service.js')
    ).rejects.toThrow('must decode to 32 bytes');
  });
});
