declare namespace Cloudflare {
  interface Env {
    DB: D1Database
    MEDIA_BUCKET: R2Bucket
    TEST_MIGRATIONS: import('cloudflare:test').D1Migration[]
  }

  interface GlobalProps {
    mainModule: typeof import('../src/index.js')
    durableNamespaces: never
  }
}
