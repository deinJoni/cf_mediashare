/**
 * Light contract-schema edge cases — the contracts are the seam between web
 * and worker, so pin the wire-shape decisions that are easy to break
 * accidentally (especially across the zod 4 migration).
 */
import { describe, expect, it } from 'vitest'
import {
  ARCHIVE_PLAN_EXPIRED_ERROR,
  ARCHIVE_PLAN_NOT_FOUND_ERROR,
  ARCHIVE_SELECTION_BYTE_LIMIT_ERROR,
  ARCHIVE_SELECTION_COUNT_LIMIT_ERROR,
  ArchiveInfoResponseSchema,
  CreateMediaRequestSchema,
  CreateUserRequestSchema,
  HealthResponseSchema,
  ReconcileReportSchema,
} from './contracts.js'

describe('HealthResponseSchema', () => {
  it('requires the deployment stamp fields used by smoke verification', () => {
    expect(
      HealthResponseSchema.safeParse({
        ok: true,
        service: 'cf-mediashare',
        version: '0.0.0+94b891a',
        commit: '94b891ae7e73b75f7e3d7f9ed1189e3f0f62f167',
      }).success,
    ).toBe(true)
    expect(HealthResponseSchema.safeParse({ ok: true, service: 'cf-mediashare' }).success).toBe(
      false,
    )
    expect(
      HealthResponseSchema.safeParse({
        ok: true,
        service: 'cf-mediashare',
        version: '',
        commit: '',
      }).success,
    ).toBe(false)
  })
})

describe('CreateMediaRequestSchema', () => {
  const valid = {
    mediaId: 'a1b2c3d4-e5f6-4a7b-8c9d-000102030405',
    groupId: 'family',
    kind: 'photo',
    originalExt: 'jpg',
    originalContentType: 'image/jpeg',
    fileName: 'photo.jpg',
    width: 4000,
    height: 3000,
    duration: null,
  }

  it('accepts a representative valid input', () => {
    const result = CreateMediaRequestSchema.safeParse(valid)
    expect(result.success).toBe(true)
  })

  it('accepts nullable dimensions/duration and an optional caption', () => {
    expect(
      CreateMediaRequestSchema.safeParse({ ...valid, width: null, height: null, caption: 'hi' })
        .success,
    ).toBe(true)
  })

  it('accepts the permissive uuid shape (zod 4 z.guid, matching v3 wire semantics)', () => {
    // ids are always worker-generated crypto.randomUUID()s; the validator is
    // deliberately shape-permissive rather than RFC-strict. This string has
    // invalid version/variant nibbles for a strict RFC 9562 uuid but matches
    // the permissive guid shape zod 3's .uuid() also accepted.
    expect(
      CreateMediaRequestSchema.safeParse({
        ...valid,
        mediaId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      }).success,
    ).toBe(true)
  })

  it('rejects a non-uuid mediaId', () => {
    expect(CreateMediaRequestSchema.safeParse({ ...valid, mediaId: 'not-an-id' }).success).toBe(
      false,
    )
  })

  it('rejects unknown kinds', () => {
    expect(CreateMediaRequestSchema.safeParse({ ...valid, kind: 'audio' }).success).toBe(false)
  })

  it('rejects malformed extensions', () => {
    expect(CreateMediaRequestSchema.safeParse({ ...valid, originalExt: 'JPG' }).success).toBe(false)
    expect(CreateMediaRequestSchema.safeParse({ ...valid, originalExt: '.jpg' }).success).toBe(
      false,
    )
    expect(
      CreateMediaRequestSchema.safeParse({ ...valid, originalExt: 'jpegextended' }).success,
    ).toBe(false)
  })

  it('rejects disallowed or wildcard content types', () => {
    expect(
      CreateMediaRequestSchema.safeParse({ ...valid, originalContentType: 'image/tiff' }).success,
    ).toBe(false)
    expect(
      CreateMediaRequestSchema.safeParse({ ...valid, originalContentType: 'image/*' }).success,
    ).toBe(false)
    expect(
      CreateMediaRequestSchema.safeParse({ ...valid, originalContentType: 'video/*' }).success,
    ).toBe(false)
  })

  it('rejects empty group ids, names, and non-positive dimensions', () => {
    expect(CreateMediaRequestSchema.safeParse({ ...valid, groupId: '' }).success).toBe(false)
    expect(CreateMediaRequestSchema.safeParse({ ...valid, fileName: '' }).success).toBe(false)
    expect(CreateMediaRequestSchema.safeParse({ ...valid, width: 0 }).success).toBe(false)
    expect(CreateMediaRequestSchema.safeParse({ ...valid, width: 1.5 }).success).toBe(false)
  })

  it('rejects captions beyond the documented maximum', () => {
    expect(
      CreateMediaRequestSchema.safeParse({ ...valid, caption: 'x'.repeat(1001) }).success,
    ).toBe(false)
    expect(
      CreateMediaRequestSchema.safeParse({ ...valid, caption: 'x'.repeat(1000) }).success,
    ).toBe(true)
  })
})

describe('ArchiveInfoResponseSchema', () => {
  const validPlan = {
    planId: '0001796300067400-728b47e0-6660-49ba-8b99-b052b07ff717',
    expiresAt: '2026-12-03T12:00:00.000Z',
    itemCount: 2,
    totalBytes: 20,
    parts: [{ part: 1, itemCount: 2, bytes: 20, zipBytes: 200 }],
  }

  it('requires the opaque plan token and expiry that part downloads depend on', () => {
    expect(ArchiveInfoResponseSchema.safeParse(validPlan).success).toBe(true)
    expect(ArchiveInfoResponseSchema.safeParse({ ...validPlan, planId: '' }).success).toBe(false)
    expect(ArchiveInfoResponseSchema.safeParse({ ...validPlan, expiresAt: '' }).success).toBe(false)
    const { planId: _planId, ...withoutPlanId } = validPlan
    expect(ArchiveInfoResponseSchema.safeParse(withoutPlanId).success).toBe(false)
  })

  it('pins the machine-readable archive limit and plan error codes', () => {
    expect(ARCHIVE_SELECTION_COUNT_LIMIT_ERROR).toBe('archive_selection_count_limit_exceeded')
    expect(ARCHIVE_SELECTION_BYTE_LIMIT_ERROR).toBe('archive_selection_byte_limit_exceeded')
    expect(ARCHIVE_PLAN_NOT_FOUND_ERROR).toBe('archive_plan_not_found')
    expect(ARCHIVE_PLAN_EXPIRED_ERROR).toBe('archive_plan_expired')
  })
})

describe('CreateUserRequestSchema', () => {
  it('canonicalizes email case and whitespace before validating', () => {
    const result = CreateUserRequestSchema.safeParse({ email: '  Alice@Example.COM ' })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.email).toBe('alice@example.com')
  })

  it('rejects malformed emails', () => {
    expect(CreateUserRequestSchema.safeParse({ email: 'not-an-email' }).success).toBe(false)
  })
})

describe('ReconcileReportSchema', () => {
  it('accepts the storage reconciliation work report', () => {
    const result = ReconcileReportSchema.safeParse({
      startedAt: new Date(0).toISOString(),
      expiredUploadSessionsFound: 2,
      expiredUploadSessionsReaped: 2,
      purgeTasksAttempted: 6,
      purgeTasksPurged: 6,
      purgeTasksFailed: 0,
      purgeTasksRemaining: 0,
      orphanObjectsScanned: 10,
      orphanObjectsQueued: 1,
    })

    expect(result.success).toBe(true)
  })

  it('rejects negative work counters', () => {
    const result = ReconcileReportSchema.safeParse({
      startedAt: new Date(0).toISOString(),
      expiredUploadSessionsFound: -1,
      expiredUploadSessionsReaped: 0,
      purgeTasksAttempted: 0,
      purgeTasksPurged: 0,
      purgeTasksFailed: 0,
      purgeTasksRemaining: 0,
      orphanObjectsScanned: 0,
      orphanObjectsQueued: 0,
    })

    expect(result.success).toBe(false)
  })
})
