import { randomBytes } from 'crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * The module reads the environment as it is imported, so each case sets the
 * variables first and imports a fresh copy.
 */
const load = async () => {
    vi.resetModules();
    return import('./jwtSecrets');
};

// Generated, so no literal here looks like a credential to a secret scanner.
const STRONG_ACCESS = randomBytes(32).toString('hex');
const STRONG_REFRESH = randomBytes(32).toString('hex');

/** Values this repository has published, in an example file or a guide. */
const PUBLISHED = [
    'change-me-32-plus-chars-of-random',
    'your-secret-key-change-in-production',
    'your-refresh-secret-key-change-in-production',
    'your-super-secret-jwt-key-change-this-in-production',
    'dev-only-access-secret-not-for-production',
    'dev-only-refresh-secret-not-for-production',
    'change_this_to_a_random_32_char_string_minimum',
    'change_this_to_another_random_32_char_string',
    'ci-only-access-secret-not-used-anywhere-else',
];

describe('JWT secrets', () => {
    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.stubEnv('JWT_SECRET', STRONG_ACCESS);
        vi.stubEnv('JWT_REFRESH_SECRET', STRONG_REFRESH);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    describe('in production', () => {
        beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));

        it('starts with random secrets', async () => {
            const secrets = await load();
            expect(secrets.SECRET_KEY).toBe(STRONG_ACCESS);
            expect(secrets.REFRESH_SECRET_KEY).toBe(STRONG_REFRESH);
        });

        it.each(PUBLISHED)('refuses the published value %s as JWT_SECRET', async (value) => {
            vi.stubEnv('JWT_SECRET', value);
            await expect(load()).rejects.toThrow(/JWT_SECRET is a sample value/);
        });

        it.each(PUBLISHED)('refuses the published value %s as JWT_REFRESH_SECRET', async (value) => {
            vi.stubEnv('JWT_REFRESH_SECRET', value);
            await expect(load()).rejects.toThrow(/JWT_REFRESH_SECRET is a sample value/);
        });

        it('refuses a missing secret', async () => {
            vi.stubEnv('JWT_SECRET', '');
            await expect(load()).rejects.toThrow(/JWT_SECRET is not set/);
        });

        it('refuses a short secret', async () => {
            vi.stubEnv('JWT_SECRET', 'short');
            await expect(load()).rejects.toThrow(/at least 32 characters/);
        });
    });

    describe('in development', () => {
        beforeEach(() => vi.stubEnv('NODE_ENV', 'development'));

        it('starts on a published value, and says so', async () => {
            vi.stubEnv('JWT_SECRET', PUBLISHED[1]);
            const secrets = await load();

            expect(secrets.SECRET_KEY).toBe(PUBLISHED[1]);
            expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('sample value'));
        });

        it('falls back when unset', async () => {
            vi.stubEnv('JWT_SECRET', '');
            const secrets = await load();
            expect(secrets.SECRET_KEY).toMatch(/^dev-only-/);
        });

        it('says nothing about random secrets', async () => {
            await load();
            expect(console.warn).not.toHaveBeenCalled();
        });
    });
});
