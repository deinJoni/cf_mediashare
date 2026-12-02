/**
 * Client-side derivative generation (F3): before anything is uploaded, the
 * browser produces the `thumb` and `display` JPEGs (for videos: poster frames)
 * and measures dimensions/duration. The Worker never touches pixels.
 */
import {
  ALLOWED_IMAGE_TYPES,
  DERIVED_JPEG_QUALITY,
  DISPLAY_MAX_PX,
  isAllowedOriginalType,
  THUMB_MAX_PX,
  type MediaKind,
  type OriginalContentType,
} from '@cf-mediashare/shared'
import { createAbortError, throwIfAborted, withAbort } from './abort.js'

export interface Derived {
  kind: MediaKind
  /** Narrowed by the same allowlist the upload contract validates. */
  originalContentType: OriginalContentType
  width: number | null
  height: number | null
  /** Seconds, videos only. */
  duration: number | null
  /** Lowercase original extension, e.g. "jpg". */
  ext: string
  thumb: Blob
  display: Blob
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
}

/**
 * Bound each wait for a video metadata/seek event. Corrupt or half-supported
 * files can otherwise stall forever without firing either `loadedmetadata` or
 * `seeked` (or even `error`) on some browser/codec combinations.
 */
const VIDEO_EVENT_TIMEOUT_MS = 10_000

/** Extension from the file name when sane, otherwise mapped from the MIME type. */
function extForFile(file: File): string {
  const fromName = /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toLowerCase()
  return fromName ?? EXT_BY_MIME[file.type] ?? 'bin'
}

/** Draw `source` scaled down to fit `maxEdge` (never upscaled) as a JPEG blob. */
function rasterToJpeg(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  maxEdge: number,
): Promise<Blob> {
  const scale = Math.min(1, maxEdge / Math.max(srcWidth, srcHeight))
  const width = Math.max(1, Math.round(srcWidth * scale))
  const height = Math.max(1, Math.round(srcHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.reject(new Error('Canvas 2D is not available'))
  // JPEG has no alpha — flatten transparent PNGs onto a dark matte that
  // matches the gallery background instead of the default black.
  ctx.fillStyle = '#15181c'
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(source, 0, 0, width, height)
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('JPEG encoding failed'))),
      'image/jpeg',
      DERIVED_JPEG_QUALITY,
    )
  })
}

async function derivePhoto(
  file: File,
  originalContentType: OriginalContentType,
  signal: AbortSignal | undefined,
): Promise<Derived> {
  throwIfAborted(signal)

  let bitmapPromise: Promise<ImageBitmap>
  try {
    // createImageBitmap applies EXIF orientation by default.
    bitmapPromise = createImageBitmap(file)
  } catch (err) {
    throw new Error(`This browser can't decode "${file.name}" (${file.type || 'unknown type'})`, {
      cause: err,
    })
  }

  // Browsers do not expose a way to abort createImageBitmap's decode work. If
  // cancellation wins the race, close the bitmap whenever the background decode
  // eventually finishes rather than leaking it; withAbort settles this pipeline
  // promptly either way.
  if (signal) {
    void bitmapPromise.then(
      (bitmap) => {
        if (signal.aborted) bitmap.close()
      },
      () => {},
    )
  }

  let bitmap: ImageBitmap
  try {
    bitmap = await withAbort(bitmapPromise, signal)
  } catch (err) {
    if (signal?.aborted) throw err
    throw new Error(`This browser can't decode "${file.name}" (${file.type || 'unknown type'})`, {
      cause: err,
    })
  }

  try {
    throwIfAborted(signal)
    const rendering = Promise.all([
      rasterToJpeg(bitmap, bitmap.width, bitmap.height, DISPLAY_MAX_PX),
      rasterToJpeg(bitmap, bitmap.width, bitmap.height, THUMB_MAX_PX),
    ])
    const [display, thumb] = await withAbort(rendering, signal)
    throwIfAborted(signal)
    return {
      kind: 'photo',
      originalContentType,
      width: bitmap.width,
      height: bitmap.height,
      duration: null,
      ext: extForFile(file),
      thumb,
      display,
    }
  } finally {
    bitmap.close()
  }
}

/** A neutral placeholder poster for videos whose frames can't be captured. */
function placeholderJpeg(maxEdge: number): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = maxEdge
  canvas.height = Math.round((maxEdge * 9) / 16)
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.reject(new Error('Canvas 2D is not available'))
  ctx.fillStyle = '#15181c'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#9aa0a6'
  ctx.font = `${Math.round(maxEdge / 10)}px system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('▶', canvas.width / 2, canvas.height / 2)
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('JPEG encoding failed'))),
      'image/jpeg',
      DERIVED_JPEG_QUALITY,
    )
  })
}

function deriveVideo(
  file: File,
  originalContentType: OriginalContentType,
  signal: AbortSignal | undefined,
): Promise<Derived> {
  throwIfAborted(signal)

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'metadata'

    let settled = false
    let fallbackStarted = false
    let eventTimeout: number | undefined
    let width: number | null = null
    let height: number | null = null
    let duration: number | null = null

    function clearEventTimeout() {
      if (eventTimeout !== undefined) window.clearTimeout(eventTimeout)
      eventTimeout = undefined
    }

    function cleanup() {
      clearEventTimeout()
      signal?.removeEventListener('abort', onAbort)
      video.removeEventListener('error', onError)
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('seeked', onSeeked)
      URL.revokeObjectURL(url)
      video.removeAttribute('src')
      video.load()
    }

    function finish(result: Derived) {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    function fail(err: Error) {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    function onAbort() {
      fail(createAbortError())
    }

    /**
     * Keep the upload alive with a neutral poster when the browser can't decode
     * or capture frames. The wait timeout intentionally ends here: the timeout
     * bounds stuck metadata/seek events, not the short canvas encode itself.
     */
    async function fallback() {
      if (settled || fallbackStarted) return
      fallbackStarted = true
      clearEventTimeout()
      try {
        const [display, thumb] = await withAbort(
          Promise.all([placeholderJpeg(DISPLAY_MAX_PX), placeholderJpeg(THUMB_MAX_PX)]),
          signal,
        )
        finish({
          kind: 'video',
          originalContentType,
          width,
          height,
          duration,
          ext: extForFile(file),
          thumb,
          display,
        })
      } catch (err) {
        fail(err instanceof Error ? err : new Error('Poster generation failed'))
      }
    }

    function armEventTimeout() {
      clearEventTimeout()
      eventTimeout = window.setTimeout(() => {
        void fallback()
      }, VIDEO_EVENT_TIMEOUT_MS)
    }

    async function capturePoster(videoWidth: number, videoHeight: number) {
      clearEventTimeout()
      try {
        const [display, thumb] = await withAbort(
          Promise.all([
            rasterToJpeg(video, videoWidth, videoHeight, DISPLAY_MAX_PX),
            rasterToJpeg(video, videoWidth, videoHeight, THUMB_MAX_PX),
          ]),
          signal,
        )
        finish({
          kind: 'video',
          originalContentType,
          width: videoWidth,
          height: videoHeight,
          duration,
          ext: extForFile(file),
          thumb,
          display,
        })
      } catch (err) {
        if (signal?.aborted) {
          fail(err instanceof Error ? err : createAbortError())
        } else {
          // Codec quirks (e.g. some .mov) can poison drawImage — keep the upload alive.
          await fallback()
        }
      }
    }

    function onError() {
      void fallback()
    }

    function onLoadedMetadata() {
      if (settled || fallbackStarted) return
      width = video.videoWidth > 0 ? video.videoWidth : null
      height = video.videoHeight > 0 ? video.videoHeight : null
      duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
      if (width === null || height === null) {
        void fallback()
        return
      }

      // Seek a beat in so the poster isn't a black first frame. Restart the
      // bounded wait: a stalled seek is just as fatal to the event pipeline as
      // stalled metadata, but gets its own full timeout window.
      armEventTimeout()
      try {
        video.currentTime = Math.min(0.5, (duration ?? 1) / 10)
      } catch {
        void fallback()
      }
    }

    function onSeeked() {
      if (settled || fallbackStarted || width === null || height === null) return
      void capturePoster(width, height)
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    video.addEventListener('error', onError)
    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('seeked', onSeeked)

    armEventTimeout()
    video.src = url
  })
}

/** Derive everything needed to upload `file`. Throws for unsupported types. */
export function deriveForFile(file: File, signal?: AbortSignal): Promise<Derived> {
  throwIfAborted(signal)
  const originalContentType = file.type
  if (!isAllowedOriginalType(originalContentType)) {
    throw new Error(
      `"${file.name}" isn't a supported type${file.type ? ` (${file.type})` : ''}. ` +
        'Photos: JPEG/PNG/WebP/GIF/AVIF. Videos: MP4/MOV/WebM.',
    )
  }
  const kind: MediaKind = (ALLOWED_IMAGE_TYPES as readonly string[]).includes(originalContentType)
    ? 'photo'
    : 'video'
  return kind === 'photo'
    ? derivePhoto(file, originalContentType, signal)
    : deriveVideo(file, originalContentType, signal)
}
