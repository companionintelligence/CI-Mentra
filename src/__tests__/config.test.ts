describe('config', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('normalizes provider base URLs and supports OpenAI base URL override', async () => {
    process.env.OLLAMA_BASE_URL = 'ollama.local:11434/';
    process.env.VLLM_BASE_URL = 'vllm.internal:8000/';
    process.env.OPENAI_BASE_URL = 'https://openai-proxy.internal/';

    const { config } = await import('../config.ts');

    expect(config.providers.ollama.baseUrl).toBe('http://ollama.local:11434');
    expect(config.providers.vllm.baseUrl).toBe('http://vllm.internal:8000');
    expect(config.providers.openai.baseUrl).toBe('https://openai-proxy.internal');
  });

  it('standardizes Ollama on the Hub convention (OLLAMA_HOST alias, bearer key, default model)', async () => {
    for (const key of ['OLLAMA_BASE_URL', 'OLLAMA_HOST', 'LLM_API_BASE', 'OLLAMA_API_KEY', 'LLM_API_KEY', 'LLM_DEFAULT_CHAT_MODEL', 'OLLAMA_DEFAULT_MODEL']) {
      delete process.env[key];
    }

    // OLLAMA_HOST (Hub/CI-Server convention) is honored when OLLAMA_BASE_URL is unset.
    process.env.OLLAMA_HOST = 'http://host.docker.internal:11434';
    process.env.LLM_DEFAULT_CHAT_MODEL = 'gemma4:latest';

    const { config } = await import('../config.ts');

    expect(config.providers.ollama.baseUrl).toBe('http://host.docker.internal:11434');
    expect(config.providers.ollama.apiKey).toBe('ollama'); // dummy bearer default
    expect(config.providers.ollama.defaultModel).toBe('gemma4:latest');
  });

  it('strips a trailing /v1 from LLM_API_BASE and hermes backend URLs', async () => {
    for (const key of ['OLLAMA_BASE_URL', 'OLLAMA_HOST', 'LLM_API_BASE', 'HERMES_OPENAI_BASE_URL', 'OPENAI_API_BASE', 'HUB_LLM_BASE_URL']) {
      delete process.env[key];
    }
    process.env.LLM_API_BASE = 'http://host.docker.internal:11434/v1';
    process.env.HERMES_OPENAI_BASE_URL = 'http://hermes-gateway:8642/v1';

    const { config } = await import('../config.ts');

    // Providers append /v1 themselves, so config must not double it.
    expect(config.providers.ollama.baseUrl).toBe('http://host.docker.internal:11434');
    expect(config.providers.hermes.baseUrl).toBe('http://hermes-gateway:8642');
  });

  it('points the hermes provider at the Hub-injected LLM_* vars of a marketplace install', async () => {
    for (const key of ['HERMES_OPENAI_BASE_URL', 'OPENAI_API_BASE', 'HUB_LLM_BASE_URL', 'HERMES_OPENAI_API_KEY', 'HUB_LLM_API_KEY', 'HERMES_DEFAULT_MODEL', 'HUB_LLM_MODEL']) {
      delete process.env[key];
    }
    process.env.LLM_API_BASE = 'http://vllm:8000/v1';
    process.env.LLM_API_KEY = 'hub-key';
    process.env.LLM_DEFAULT_CHAT_MODEL = 'qwen3:8b';

    const { config } = await import('../config.ts');

    expect(config.providers.hermes.baseUrl).toBe('http://vllm:8000');
    expect(config.providers.hermes.apiKey).toBe('hub-key');
    expect(config.providers.hermes.defaultModel).toBe('qwen3:8b');
  });

  it('parses Portal OIDC config and defaults hub settings', async () => {
    delete process.env.PORTAL_OIDC_ENABLED;
    process.env.PORTAL_OIDC_AUDIENCE = 'ci-mentra, ci-server ,, ci-hub';

    const { config } = await import('../config.ts');

    expect(config.auth.portal.enabled).toBe(false);
    // iss is the bare origin (no /api/auth suffix) — see live discovery doc.
    expect(config.auth.portal.issuer).toBe('https://hub.ci.computer');
    expect(config.auth.portal.jwksUri).toBe('https://hub.ci.computer/api/auth/jwks');
    expect(config.auth.portal.audience).toEqual(['ci-mentra', 'ci-server', 'ci-hub']);
    expect(config.hub.appSlug).toBe('ci-mentra');
    expect(config.hub.url).toBe('http://ci-hub:5002');
  });

  it('derives browser discovery and JWKS from the configured Portal issuer', async () => {
    process.env.PORTAL_OIDC_ISSUER = 'https://hub.example.net/';
    delete process.env.PORTAL_OIDC_JWKS_URI;
    delete process.env.MENTRA_OIDC_ISSUER;

    const { config } = await import('../config.ts');

    expect(config.auth.portal.issuer).toBe('https://hub.example.net');
    expect(config.auth.portal.jwksUri).toBe('https://hub.example.net/api/auth/jwks');
    expect(config.auth.oidc.issuer).toBe('https://hub.example.net/api/auth');
  });

  it('honors explicit browser discovery and JWKS overrides', async () => {
    process.env.PORTAL_OIDC_ISSUER = 'https://hub.example.net';
    process.env.PORTAL_OIDC_JWKS_URI = 'https://keys.example.net/jwks';
    process.env.MENTRA_OIDC_ISSUER = 'https://login.example.net/api/auth';

    const { config } = await import('../config.ts');

    expect(config.auth.portal.jwksUri).toBe('https://keys.example.net/jwks');
    expect(config.auth.oidc.issuer).toBe('https://login.example.net/api/auth');
  });

  it('accepts only ci-mentra tokens when PORTAL_OIDC_AUDIENCE is unset', async () => {
    delete process.env.PORTAL_OIDC_AUDIENCE;
    const { config } = await import('../config.ts');
    expect(config.auth.portal.audience).toEqual(['ci-mentra']);
  });

  it.each(['', '   ', ',', ' , ,'])(
    'treats PORTAL_OIDC_AUDIENCE=%j as unset, never as an empty list that skips the audience check',
    async (raw) => {
      process.env.PORTAL_OIDC_AUDIENCE = raw;
      const { config } = await import('../config.ts');
      expect(config.auth.portal.audience).toEqual(['ci-mentra']);
    }
  );

  it.each([
    [undefined, true],
    ['', true],
    ['false', true],
    [' OFF ', false],
  ])('PORTAL_ML_DSA_REQUIRED=%j requires ML-DSA-65: %s', async (raw, required) => {
    if (raw === undefined) delete process.env.PORTAL_ML_DSA_REQUIRED;
    else process.env.PORTAL_ML_DSA_REQUIRED = raw;
    const { config } = await import('../config.ts');
    expect(config.auth.portal.mlDsaRequired).toBe(required);
    expect(config.auth.oidc.mlDsaRequired).toBe(required);
  });

  it('enables Portal OIDC when PORTAL_OIDC_ENABLED is truthy', async () => {
    process.env.PORTAL_OIDC_ENABLED = 'true';
    const { config } = await import('../config.ts');
    expect(config.auth.portal.enabled).toBe(true);
  });

  it('defaults the interactive OIDC login (CI-Import-Tools style) config', async () => {
    for (const key of ['MENTRA_OIDC_ENABLED', 'MENTRA_OIDC_ISSUER', 'MENTRA_OIDC_CLIENT_ID', 'MENTRA_OIDC_SCOPES']) {
      delete process.env[key];
    }
    const { config } = await import('../config.ts');

    expect(config.auth.oidc.enabled).toBe(false);
    // Discovery base URL includes /api/auth (discovery appends /.well-known/...).
    expect(config.auth.oidc.issuer).toBe('https://hub.ci.computer/api/auth');
    expect(config.auth.oidc.clientId).toBe('ci-mentra');
    expect(config.auth.oidc.scopes).toBe('openid profile email offline_access');
  });

  it('supports overriding the OIDC login client id', async () => {
    process.env.MENTRA_OIDC_ENABLED = 'true';
    process.env.MENTRA_OIDC_CLIENT_ID = 'ci-mentra-staging';
    const { config } = await import('../config.ts');
    expect(config.auth.oidc.enabled).toBe(true);
    expect(config.auth.oidc.clientId).toBe('ci-mentra-staging');
  });

  describe('owner allowlist (MENTRA_ALLOWED_USERS)', () => {
    it('defaults to an empty list (single-user appliance)', async () => {
      delete process.env.MENTRA_ALLOWED_USERS;
      const { config } = await import('../config.ts');
      expect(config.auth.owners).toEqual([]);
    });

    it('parses a comma-separated list, trimming and lowercasing entries', async () => {
      process.env.MENTRA_ALLOWED_USERS = ' Liam@Example.com , wearer@example.com ';
      const { config } = await import('../config.ts');
      expect(config.auth.owners).toEqual(['liam@example.com', 'wearer@example.com']);
    });

    it('drops empty entries so a stray comma can never mean "allow everyone"', async () => {
      process.env.MENTRA_ALLOWED_USERS = 'liam@example.com,,   ,';
      const { config } = await import('../config.ts');
      expect(config.auth.owners).toEqual(['liam@example.com']);
    });

    it('accepts an OIDC subject as well as an email', async () => {
      process.env.MENTRA_ALLOWED_USERS = 'user_01HXYZ';
      const { config } = await import('../config.ts');
      expect(config.auth.owners).toEqual(['user_01hxyz']);
    });
  });

  describe('Companion Memory path prefix (CI_SERVER_MEMORY_PATH_PREFIX)', () => {
    it('defaults to /api (the gateway/Hub-fronted topology)', async () => {
      delete process.env.CI_SERVER_MEMORY_PATH_PREFIX;
      const { config } = await import('../config.ts');
      expect(config.memory.pathPrefix).toBe('/api');
    });

    it('supports an empty prefix for a direct-to-API topology', async () => {
      process.env.CI_SERVER_MEMORY_PATH_PREFIX = '';
      const { config } = await import('../config.ts');
      expect(config.memory.pathPrefix).toBe('');
    });
  });
});
