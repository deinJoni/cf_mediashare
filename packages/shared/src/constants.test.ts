import { describe, expect, it } from 'vitest'
import {
  ALLOWED_IMAGE_TYPES,
  ALLOWED_ORIGINAL_TYPES,
  ALLOWED_VIDEO_TYPES,
  ARCHIVE_PLAN_TTL_SECONDS,
  DISPLAY_MAX_PX,
  groupArchiveUrl,
  THUMB_MAX_PX,
  uploadProxyUrl,
} from './constants.js'

describe('allowed original types', () => {
  it('is exactly the image and video allowlists, with no wildcard entries', () => {
    expect(ALLOWED_ORIGINAL_TYPES).toEqual([...ALLOWED_IMAGE_TYPES, ...ALLOWED_VIDEO_TYPES])
    expect(ALLOWED_ORIGINAL_TYPES.every((type) => !type.includes('*'))).toBe(true)
  })
})

describe('derivative size constants', () => {
  it('pins the fixed v1 tier dimensions documented for the product', () => {
    expect(THUMB_MAX_PX).toBe(320)
    expect(DISPLAY_MAX_PX).toBe(1600)
  })
})

describe('uploadProxyUrl', () => {
  it('percent-encodes arbitrary group ids inside the path', () => {
    expect(uploadProxyUrl('family/2024 photos?#%', 'media-id', 'original.jpg')).toBe(
      '/api/upload-proxy/family%2F2024%20photos%3F%23%25/media-id/original.jpg',
    )
  })

  it('round-trips an encoded group id to the original string', () => {
    const groupId = 'a/b%c?d#e f'
    const encodedSegment = uploadProxyUrl(groupId, 'media-id', 'thumb.jpg').split('/')[3]
    expect(decodeURIComponent(encodedSegment ?? '')).toBe(groupId)
  })
})

describe('archive plan constants', () => {
  it('pins the documented one-day snapshot plan lifetime', () => {
    expect(ARCHIVE_PLAN_TTL_SECONDS).toBe(24 * 60 * 60)
  })
})

describe('groupArchiveUrl', () => {
  it('carries the opaque snapshot plan token as an encoded query parameter', () => {
    expect(groupArchiveUrl('family group', 'plan/with?reserved#chars', 3)).toBe(
      '/api/groups/family%20group/archive?plan=plan%2Fwith%3Freserved%23chars&part=3',
    )
  })
})
