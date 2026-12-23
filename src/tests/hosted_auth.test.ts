import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capture = vi.hoisted(() => vi.fn());
vi.mock('next-auth', () => ({ default: capture }));
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }));
vi.mock('../lib/prisma', () => ({ default: {} }));

describe('Netlify server authentication', () => {
  beforeEach(() => {
    vi.resetModules();
    capture.mockReset().mockReturnValue({ auth: vi.fn() });
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VERCEL_ENV', undefined);
    vi.stubEnv('NETLIFY', 'true');
    vi.stubEnv('AUTH_SECRET', 'unit-test-session-secret');
    vi.stubEnv('NEXTAUTH_SECRET', undefined);
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test.apps.googleusercontent.com');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'unit-test-google-secret');
    vi.stubEnv('ENABLE_TEST_AUTH', 'true');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['production', 'deploy-preview'])('exposes only Google in %s', async context => {
    vi.stubEnv('CONTEXT', context);
    await import('../lib/auth');
    const config = capture.mock.calls[0][0];
    expect(config.providers).toEqual([expect.objectContaining({ id: 'google' })]);
    expect(config.cookies.sessionToken.options).toMatchObject({ httpOnly: true, secure: true });
  });

  it.each(['AUTH_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])(
    'refuses to start without %s', async key => {
      vi.stubEnv(key, undefined);
      await expect(import('../lib/auth')).rejects.toThrow('CRITICAL_AUTH_CONFIG_MISSING');
      expect(capture).not.toHaveBeenCalled();
    }
  );
});
