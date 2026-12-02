/**
 * Shared constants — size tiers, allowlists, limits, and URL helpers.
 * Single source of truth for both client-side derivative generation and
 * worker-side validation.
 */
import type { SizeTier } from './types.js'

/** Fixed max edge (px) of the grid thumbnail derivative (v1 is not operator-configurable). */
export const THUMB_MAX_PX = 320
/** Fixed max edge (px) of the lightbox display derivative / video poster. */
export const DISPLAY_MAX_PX = 1600
/** All derived sizes are encoded as JPEG. */
export const DERIVED_CONTENT_TYPE = 'image/jpeg'
export const DERIVED_JPEG_QUALITY = 0.85

/**
 * MIME allowlists for originals. v1 accepts what mainstream browsers can both
 * decode (for client-side derivative generation) and play back.
 */
export const ALLOWED_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
] as const
export const ALLOWED_VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'] as const
/** Exact original MIME types accepted by the upload contract (no wildcards). */
export const ALLOWED_ORIGINAL_TYPES = [...ALLOWED_IMAGE_TYPES, ...ALLOWED_VIDEO_TYPES] as const
export type OriginalContentType = (typeof ALLOWED_ORIGINAL_TYPES)[number]

/** Type-narrowing form of the exact original-MIME allowlist. */
export function isAllowedOriginalType(contentType: string): contentType is OriginalContentType {
  return (ALLOWED_ORIGINAL_TYPES as readonly string[]).includes(contentType)
}

export const MAX_CAPTION_LENGTH = 1000
export const MAX_FILE_NAME_LENGTH = 255
/** Group display name (admin UI, F2). */
export const MAX_GROUP_NAME_LENGTH = 100

/** Gallery pagination (F4). */
export const LIST_DEFAULT_LIMIT = 50
export const LIST_MAX_LIMIT = 100

/** Presigned PUT URLs expire after this many seconds. */
export const PRESIGN_EXPIRY_SECONDS = 3600

/**
 * Bulk-archive bounding (F6): "download all" is split into parts a client can
 * resume individually. ~3.75 GiB keeps a normal part under the u32 wire limits
 * (ZIP64 only engages for an oversized single item), and caps the Worker's
 * per-request CRC32 CPU time.
 */
export const ARCHIVE_PART_MAX_BYTES = 0xf0000000
export const ARCHIVE_PART_MAX_ITEMS = 500
/**
 * Materialized whole-group archive plans remain usable for this long. A day
 * covers slow multi-part downloads without letting snapshots (or their small R2
 * metadata objects) remain meaningful indefinitely.
 */
export const ARCHIVE_PLAN_TTL_SECONDS = 24 * 60 * 60
/**
 * Selection downloads carry ids in the URL — capped under URL length limits and
 * D1's 100-bound-parameter-per-query limit (the group id takes one slot).
 * They must additionally fit within one archive part's byte-partition budget;
 * the indivisible-single-item exception is the same one partitionArchive uses.
 */
export const ARCHIVE_MAX_SELECTION_IDS = 99

/**
 * Same-origin proxy-upload target (`PUT /api/upload-proxy/:groupId/:mediaId/:fileName`).
 * Every path parameter is percent-encoded: group ids are contractually arbitrary
 * strings, while media ids/file names are worker-generated but encoded here too so
 * this helper remains total for all inputs.
 */
export function uploadProxyUrl(groupId: string, mediaId: string, fileName: string): string {
  return `/api/upload-proxy/${encodeURIComponent(groupId)}/${encodeURIComponent(mediaId)}/${encodeURIComponent(fileName)}`
}

/** Serve URL for a media item at a given tier (`GET /api/media/:id/:tier`). */
export function mediaUrl(id: string, tier: SizeTier): string {
  return `/api/media/${encodeURIComponent(id)}/${tier}`
}

/** Download URL for the original with Content-Disposition: attachment. */
export function mediaDownloadUrl(id: string): string {
  return `/api/media/${encodeURIComponent(id)}/download`
}

/** Archive plan URL (`GET /api/groups/:groupId/archive/info`). */
export function groupArchiveInfoUrl(groupId: string): string {
  return `/api/groups/${encodeURIComponent(groupId)}/archive/info`
}

/**
 * Whole-group archive part URL
 * (`GET /api/groups/:groupId/archive?plan=<opaque>&part=N`). `planId` is the
 * opaque snapshot token returned by archive info and must be passed verbatim.
 */
export function groupArchiveUrl(groupId: string, planId: string, part: number): string {
  return `/api/groups/${encodeURIComponent(groupId)}/archive?plan=${encodeURIComponent(planId)}&part=${part}`
}

/** Selected-items archive URL (`GET /api/groups/:groupId/archive?ids=a,b,c`). */
export function groupArchiveSelectionUrl(groupId: string, ids: string[]): string {
  return `/api/groups/${encodeURIComponent(groupId)}/archive?ids=${ids
    .map(encodeURIComponent)
    .join(',')}`
}
