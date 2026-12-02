/** Small AbortSignal utilities shared by the upload pipeline. */

/** Consistent cancellation error matching what fetch() rejects with. */
export function createAbortError(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError')
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createAbortError()
}

/**
 * Race a browser API promise with cancellation. Some browser APIs (notably
 * createImageBitmap) cannot stop their underlying decode work, so this cannot
 * reclaim that CPU — but it settles the pipeline immediately and suppresses the
 * trailing result/rejection instead of leaving an unhandled promise behind.
 */
export function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(createAbortError())

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    function onAbort() {
      cleanup()
      reject(createAbortError())
    }

    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        if (signal.aborted) reject(createAbortError())
        else resolve(value)
      },
      (err: unknown) => {
        cleanup()
        if (signal.aborted) reject(createAbortError())
        else reject(err)
      },
    )
  })
}
