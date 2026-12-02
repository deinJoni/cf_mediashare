import path from 'node:path'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.resolve(import.meta.dirname, '../../migrations'))

  return {
    plugins: [
      cloudflareTest({
        main: './src/index.ts',
        remoteBindings: false,
        // Hermetic by construction: do not load the operator's gitignored
        // wrangler.jsonc overlay or .dev.vars. Every value the API reads is a
        // fixed local test binding, so CI needs no Cloudflare credentials.
        miniflare: {
          compatibilityDate: '2025-05-01',
          compatibilityFlags: ['nodejs_compat'],
          cacheAPI: true,
          bindings: {
            ACCESS_TEAM_DOMAIN: 'access.test',
            ACCESS_AUD: 'test-access-audience',
            // Small enough that over-limit validation is practical in tests.
            MAX_UPLOAD_BYTES: '1024',
            ALLOWED_MIME_PREFIXES: 'image/,video/',
            CF_ACCOUNT_ID: 'test-account-id',
            R2_BUCKET_NAME: 'test-media',
            DEV_STUB_ACCESS: 'true',
            DEV_STUB_EMAIL: 'alice@example.com',
            TEST_MIGRATIONS: migrations,
          },
          d1Databases: { DB: 'test-d1' },
          r2Buckets: { MEDIA_BUCKET: 'test-media' },
        },
      }),
    ],
    test: {
      // test/ is the miniflare integration harness; src/**/*.test.ts are the
      // pure-logic and middleware-level unit tests (they run in the same
      // workerd pool but need no bindings of their own).
      include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
      testTimeout: 10_000,
    },
  }
})
