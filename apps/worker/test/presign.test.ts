import { describe, expect, it } from 'vitest'
import { presignPut } from '../src/lib/presign.js'

const CREDS = {
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
  accountId: '0123456789abcdef0123456789abcdef',
  bucketName: 'test-media',
}

describe('presignPut', () => {
  it('percent-encodes object-key characters without treating them as URL structure', async () => {
    const target = await presignPut(
      CREDS,
      'family/2024 photos?#%/media-id/original.jpg',
      'image/jpeg',
    )

    const url = new URL(target.url)
    expect(url.pathname).toBe('/test-media/family/2024%20photos%3F%23%25/media-id/original.jpg')
    expect(target.method).toBe('PUT')
    expect(target.headers).toEqual({ 'Content-Type': 'image/jpeg' })
  })
})
