import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ALLOWED_ORIGINAL_TYPES,
  ARCHIVE_MAX_SELECTION_IDS,
  ARCHIVE_PART_MAX_BYTES,
  groupArchiveSelectionUrl,
  groupArchiveUrl,
  partitionArchive,
  type ArchiveInfoResponse,
  type Media,
  type MeResponse,
} from '@cf-mediashare/shared'
import {
  ApiClientError,
  deleteMedia,
  getArchiveInfo,
  getMe,
  listMedia,
  updateMedia,
} from './api/client.js'
import { AdminPanel } from './components/AdminPanel.js'
import { Gallery } from './components/Gallery.js'
import { Lightbox } from './components/Lightbox.js'
import { ToastShelf, useToasts } from './components/Toasts.js'
import { UploadPanel } from './components/UploadPanel.js'
import { canClientZip, downloadClientZip, isPickerAbort } from './lib/archive.js'
import { formatBytes, formatDate } from './lib/format.js'
import { useUploader } from './lib/uploader.js'

/** Hand a same-origin URL to the browser's download manager (mobile worker-zip path). */
function triggerBrowserDownload(url: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = ''
  document.body.appendChild(a)
  a.click()
  a.remove()
}

type Session =
  | { state: 'loading' }
  | { state: 'denied'; message: string }
  | { state: 'error'; message: string }
  | { state: 'ready'; me: MeResponse }

interface GalleryState {
  items: Media[]
  nextCursor: string | null
  /** idle = never fetched; ready = at least one page loaded. */
  status: 'idle' | 'loading' | 'ready' | 'error'
}

const EMPTY_GALLERY: GalleryState = { items: [], nextCursor: null, status: 'idle' }
const GROUP_STORAGE_KEY = 'cf-mediashare:group'
/** Exact MIME allowlist — no wildcard types that derivation would reject later. */
const UPLOAD_ACCEPT = ALLOWED_ORIGINAL_TYPES.join(',')

export function App() {
  const [session, setSession] = useState<Session>({ state: 'loading' })
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null)
  const [galleries, setGalleries] = useState<Record<string, GalleryState>>({})
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const [view, setView] = useState<'gallery' | 'admin'>('gallery')
  // Bulk-download state (F6): selection mode, part menu, client-side zip progress.
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)
  const [zipProgress, setZipProgress] = useState<{ written: number; total: number } | null>(null)
  const [archiveMenu, setArchiveMenu] = useState<ArchiveInfoResponse | null>(null)
  const [archiveMenuBusy, setArchiveMenuBusy] = useState(false)
  const { toasts, pushToast, dismissToast } = useToasts()
  // Guards double-fetches: the observer sentinel and effects can fire together.
  const inFlight = useRef(new Set<string>())

  const loadSession = useCallback(() => {
    setSession({ state: 'loading' })
    getMe()
      .then((me) => {
        setSession({ state: 'ready', me })
        const stored = localStorage.getItem(GROUP_STORAGE_KEY)
        const fallback = me.groups[0]?.id ?? null
        setSelectedGroupId(me.groups.some((g) => g.id === stored) ? stored : fallback)
      })
      .catch((err: unknown) => {
        if (err instanceof ApiClientError && (err.status === 401 || err.status === 403)) {
          setSession({ state: 'denied', message: err.message })
        } else {
          setSession({
            state: 'error',
            message: err instanceof Error ? err.message : 'Could not reach the server',
          })
        }
      })
  }, [])

  useEffect(loadSession, [loadSession])

  // Leaving the admin screen: refresh identity so the topbar group tabs reflect
  // any membership/group changes the operator made to their own account — but
  // in place, without tearing the UI down to the full-screen loading state (and
  // keeping the current group selected if it's still valid).
  const closeAdmin = useCallback(() => {
    setView('gallery')
    // Admin ops can cascade media (group/member deletes) — drop every cached
    // gallery so the next view refetches instead of showing dead rows.
    setGalleries({})
    getMe()
      .then((me) => {
        setSession({ state: 'ready', me })
        setSelectedGroupId((current) =>
          current && me.groups.some((g) => g.id === current) ? current : (me.groups[0]?.id ?? null),
        )
      })
      .catch(() => {
        // Couldn't refresh — fall back to the full reload (handles revoked access).
        loadSession()
      })
  }, [loadSession])

  const loadMore = useCallback(
    (groupId: string) => {
      if (inFlight.current.has(groupId)) return
      const current = galleries[groupId] ?? EMPTY_GALLERY
      if (current.status === 'ready' && current.nextCursor === null) return
      inFlight.current.add(groupId)
      setGalleries((prev) => ({
        ...prev,
        [groupId]: { ...(prev[groupId] ?? EMPTY_GALLERY), status: 'loading' },
      }))
      listMedia(groupId, current.nextCursor !== null ? { cursor: current.nextCursor } : {})
        .then((page) => {
          setGalleries((prev) => {
            const before = prev[groupId] ?? EMPTY_GALLERY
            return {
              ...prev,
              [groupId]: {
                items: [...before.items, ...page.items],
                nextCursor: page.nextCursor,
                status: 'ready',
              },
            }
          })
        })
        .catch((err: unknown) => {
          setGalleries((prev) => ({
            ...prev,
            [groupId]: { ...(prev[groupId] ?? EMPTY_GALLERY), status: 'error' },
          }))
          pushToast(err instanceof Error ? err.message : 'Failed to load media')
        })
        .finally(() => inFlight.current.delete(groupId))
    },
    [galleries, pushToast],
  )

  // First page whenever a never-loaded group is selected.
  useEffect(() => {
    if (selectedGroupId === null) return
    if ((galleries[selectedGroupId] ?? EMPTY_GALLERY).status === 'idle') loadMore(selectedGroupId)
  }, [selectedGroupId, galleries, loadMore])

  const onUploaded = useCallback((media: Media) => {
    setGalleries((prev) => {
      const gallery = prev[media.groupId]
      // Group never browsed yet — it will fetch fresh (incl. this item) on first view.
      if (!gallery || gallery.status === 'idle') return prev
      return {
        ...prev,
        [media.groupId]: { ...gallery, items: [media, ...gallery.items] },
      }
    })
  }, [])

  const uploader = useUploader(onUploaded)

  // Stable identity so Gallery's IntersectionObserver isn't torn down per render.
  const loadSelected = useCallback(() => {
    if (selectedGroupId !== null) loadMore(selectedGroupId)
  }, [selectedGroupId, loadMore])

  const exitSelecting = useCallback(() => {
    setSelecting(false)
    setSelectedIds(new Set())
  }, [])

  const selectGroup = (groupId: string) => {
    setSelectedGroupId(groupId)
    setLightboxIndex(null)
    setSelecting(false)
    setSelectedIds(new Set())
    setArchiveMenu(null)
    localStorage.setItem(GROUP_STORAGE_KEY, groupId)
    // A previously-loaded group keeps stale items forever (deletes elsewhere,
    // other tabs, admin cascades). Refresh its first page in the background —
    // replace, don't append, so removed rows actually disappear.
    const cached = galleries[groupId]
    if (cached && cached.status !== 'idle' && cached.status !== 'loading') {
      listMedia(groupId, {})
        .then((page) => {
          setGalleries((prev) => ({
            ...prev,
            [groupId]: {
              items: page.items,
              nextCursor: page.nextCursor,
              status: 'ready',
            },
          }))
        })
        .catch(() => {
          // Refresh is best-effort: keep showing the cached page on failure.
        })
    }
  }

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /** Desktop path: pick a file once, stream the whole zip into it (F6). */
  const runClientZip = useCallback(
    async (items: Media[], suggestedName: string) => {
      try {
        setZipProgress({ written: 0, total: 1 })
        await downloadClientZip(items, suggestedName, (written, total) =>
          setZipProgress({ written, total }),
        )
        setSelecting(false)
        setSelectedIds(new Set())
      } catch (err) {
        // Cancelling the save-picker is a no-op, not an error.
        if (!isPickerAbort(err)) {
          pushToast(err instanceof Error ? err.message : 'Download failed')
        }
      } finally {
        setZipProgress(null)
      }
    },
    [pushToast],
  )

  const addFiles = (files: File[]) => {
    if (selectedGroupId === null) return
    uploader.addFiles(files, selectedGroupId)
  }

  const saveCaption = async (media: Media, caption: string | null) => {
    try {
      const updated = await updateMedia(media.id, { caption })
      setGalleries((prev) => {
        const gallery = prev[media.groupId]
        if (!gallery) return prev
        return {
          ...prev,
          [media.groupId]: {
            ...gallery,
            items: gallery.items.map((m) => (m.id === media.id ? updated : m)),
          },
        }
      })
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not save the caption')
      throw err
    }
  }

  const removeMedia = async (media: Media) => {
    try {
      await deleteMedia(media.id)
      setGalleries((prev) => {
        const gallery = prev[media.groupId]
        if (!gallery) return prev
        return {
          ...prev,
          [media.groupId]: {
            ...gallery,
            items: gallery.items.filter((m) => m.id !== media.id),
          },
        }
      })
      setLightboxIndex((current) => {
        if (current === null) return null
        const remaining = (galleries[media.groupId]?.items.length ?? 1) - 1
        if (remaining <= 0) return null
        return Math.min(current, remaining - 1)
      })
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not delete the item')
    }
  }

  if (session.state === 'loading') {
    return (
      <main className="screen-center">
        <p className="muted">Loading…</p>
      </main>
    )
  }

  if (session.state === 'denied') {
    return (
      <main className="screen-center">
        <div className="notice-card">
          <h1>cf-mediashare</h1>
          <p>You're signed in, but not on the member list of this deployment.</p>
          <p className="muted">Ask the person running it to add your email. ({session.message})</p>
        </div>
      </main>
    )
  }

  if (session.state === 'error') {
    return (
      <main className="screen-center">
        <div className="notice-card">
          <h1>cf-mediashare</h1>
          <p>Couldn't reach the server — {session.message}</p>
          <button className="btn" onClick={loadSession}>
            Try again
          </button>
        </div>
      </main>
    )
  }

  const { me } = session

  if (view === 'admin' && me.user.isAdmin) {
    return (
      <>
        <AdminPanel currentUserId={me.user.id} onClose={closeAdmin} pushToast={pushToast} />
        <ToastShelf toasts={toasts} onDismiss={dismissToast} />
      </>
    )
  }

  const gallery =
    selectedGroupId !== null ? (galleries[selectedGroupId] ?? EMPTY_GALLERY) : EMPTY_GALLERY

  const groupName = me.groups.find((g) => g.id === selectedGroupId)?.name ?? 'archive'

  /** Selection download (F6): client-side zip where the browser allows it. */
  const downloadSelected = async () => {
    if (selectedGroupId === null) return
    const items = gallery.items.filter((m) => selectedIds.has(m.id))
    if (items.length === 0) return

    // Keep selection semantics uniform across the desktop client-side zip and
    // the worker-side fallback: both are one bounded zip. A single oversized
    // original remains allowed because partitionArchive treats it as
    // indivisible; multi-item selections that would spill into another part
    // must be narrowed instead of producing an unbounded archive.
    const exceedsCount = items.length > ARCHIVE_MAX_SELECTION_IDS
    const exceedsBytes = partitionArchive(items, (m) => m.sizeBytes).length > 1
    if (exceedsCount || exceedsBytes) {
      const reasons: string[] = []
      if (exceedsCount) reasons.push(`it has more than ${ARCHIVE_MAX_SELECTION_IDS} items`)
      if (exceedsBytes) {
        reasons.push(
          `it does not fit the ${formatBytes(ARCHIVE_PART_MAX_BYTES)} single-archive byte budget`,
        )
      }
      pushToast(
        `Selection too large: ${reasons.join(' and ')}. ` +
          'Pick fewer items, or use Download all which is already split into parts.',
      )
      return
    }

    if (canClientZip()) {
      await runClientZip(items, `${groupName}-selection.zip`)
      return
    }
    // Worker-zip path (mobile/Safari/Firefox): ids ride in the URL.
    triggerBrowserDownload(
      groupArchiveSelectionUrl(
        selectedGroupId,
        items.map((m) => m.id),
      ),
    )
    setSelecting(false)
    setSelectedIds(new Set())
  }

  /** Bulk delete (admins: any item; members: own uploads). Server enforces the
   * same rule — `deletable` just keeps the count + confirm honest. */
  const deleteSelected = async () => {
    const deletable = gallery.items.filter(
      (m) => selectedIds.has(m.id) && (me.user.isAdmin || m.uploaderId === me.user.id),
    )
    if (deletable.length === 0) return
    const skipped = selectedIds.size - deletable.length
    const note = skipped > 0 ? ` (${skipped} selected item(s) aren't yours and will be kept)` : ''
    if (!window.confirm(`Delete ${deletable.length} item(s)?${note} This can't be undone.`)) return
    setDeleting(true)
    try {
      const results = await Promise.allSettled(deletable.map((m) => deleteMedia(m.id)))
      const failed = results.filter((r) => r.status === 'rejected').length
      const deletedIds = new Set(
        deletable.filter((_, i) => results[i]?.status === 'fulfilled').map((m) => m.id),
      )
      if (deletedIds.size > 0 && selectedGroupId !== null) {
        setGalleries((prev) => {
          const g = prev[selectedGroupId]
          if (!g) return prev
          return {
            ...prev,
            [selectedGroupId]: { ...g, items: g.items.filter((m) => !deletedIds.has(m.id)) },
          }
        })
      }
      if (failed > 0) pushToast(`${failed} item(s) could not be deleted`)
      if (deletedIds.size === selectedIds.size || failed === 0) exitSelecting()
      else setSelectedIds((prev) => new Set([...prev].filter((id) => !deletedIds.has(id))))
    } finally {
      setDeleting(false)
    }
  }

  /** Download all (F6). The full item list is walked fresh — the gallery may
   * only have a few pages loaded, and JSON pages are cheap next to the bytes. */
  const downloadAll = async () => {
    if (selectedGroupId === null) return
    if (canClientZip()) {
      try {
        const items: Media[] = []
        let cursor: string | undefined
        for (;;) {
          const page = await listMedia(selectedGroupId, cursor ? { cursor } : {})
          items.push(...page.items)
          if (page.nextCursor === null) break
          cursor = page.nextCursor
        }
        if (items.length === 0) return
        await runClientZip(items, `${groupName}.zip`)
      } catch (err) {
        if (!isPickerAbort(err)) {
          pushToast(err instanceof Error ? err.message : 'Download failed')
        }
      }
      return
    }
    // Worker-zip path: fetch the part plan. One part → straight to the
    // download manager; several → menu so the member grabs them in order.
    setArchiveMenuBusy(true)
    try {
      const info = await getArchiveInfo(selectedGroupId)
      if (info.parts.length === 0) {
        pushToast('Nothing to download yet')
      } else if (info.parts.length === 1) {
        triggerBrowserDownload(groupArchiveUrl(selectedGroupId, info.planId, 1))
      } else {
        setArchiveMenu(info)
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not plan the download')
    } finally {
      setArchiveMenuBusy(false)
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">cf-mediashare</span>
        <nav className="group-tabs" aria-label="Groups">
          {me.groups.map((group) => (
            <button
              key={group.id}
              className={`group-tab${group.id === selectedGroupId ? ' active' : ''}`}
              aria-current={group.id === selectedGroupId}
              onClick={() => selectGroup(group.id)}
            >
              {group.name}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          {selectedGroupId !== null && gallery.items.length > 0 && (
            <>
              <button className="ghost-btn" onClick={() => setSelecting(true)}>
                Select
              </button>
              <span className="download-all-wrap">
                <button
                  className="ghost-btn"
                  disabled={archiveMenuBusy}
                  onClick={() => void downloadAll()}
                >
                  {archiveMenuBusy ? 'Planning…' : 'Download all'}
                </button>
                {archiveMenu && (
                  <div className="download-menu" role="menu">
                    <p className="download-menu-head">
                      {archiveMenu.itemCount} items · {formatBytes(archiveMenu.totalBytes)} — grab
                      each part before {formatDate(archiveMenu.expiresAt)}:
                    </p>
                    {archiveMenu.parts.map((p) => (
                      <a
                        key={p.part}
                        className="download-part"
                        href={groupArchiveUrl(selectedGroupId, archiveMenu.planId, p.part)}
                        download
                      >
                        Part {p.part} of {archiveMenu.parts.length} · {p.itemCount} items ·{' '}
                        {formatBytes(p.zipBytes)}
                      </a>
                    ))}
                    <button className="link-btn" onClick={() => setArchiveMenu(null)}>
                      Close
                    </button>
                  </div>
                )}
              </span>
            </>
          )}
          {me.groups.length > 1 && selectedGroupId !== null && (
            <select
              className="group-select"
              value={selectedGroupId}
              aria-label="Group to view and upload to"
              onChange={(e) => selectGroup(e.target.value)}
            >
              {me.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          )}
          {selectedGroupId !== null && (
            <label className="btn upload-btn" title={`Uploads go to ${groupName}`}>
              Upload to {groupName}
              <input
                type="file"
                multiple
                accept={UPLOAD_ACCEPT}
                hidden
                onChange={(e) => {
                  addFiles(Array.from(e.target.files ?? []))
                  e.target.value = ''
                }}
              />
            </label>
          )}
          {me.user.isAdmin && (
            <button className="link-btn admin-link" onClick={() => setView('admin')}>
              Admin
            </button>
          )}
          <span className="user-email" title={me.user.email}>
            {me.user.email}
          </span>
          {zipProgress !== null && (
            <span className="zip-progress" role="status">
              Zipping… {Math.round((zipProgress.written / zipProgress.total) * 100)}%
            </span>
          )}
        </div>
      </header>

      {selecting && (
        <div className="selection-bar" role="toolbar" aria-label="Selection">
          <span className="selection-count">{selectedIds.size} selected</span>
          <button
            className="link-btn"
            onClick={() => setSelectedIds(new Set(gallery.items.map((m) => m.id)))}
          >
            Select all loaded
          </button>
          <button
            className="btn"
            disabled={selectedIds.size === 0 || zipProgress !== null}
            onClick={() => void downloadSelected()}
          >
            Download zip
          </button>
          {(() => {
            const deletable = gallery.items.filter(
              (m) => selectedIds.has(m.id) && (me.user.isAdmin || m.uploaderId === me.user.id),
            ).length
            return (
              <button
                className="ghost-btn danger"
                disabled={deletable === 0 || deleting}
                title={deletable === 0 ? 'You can only delete items you uploaded' : undefined}
                onClick={() => void deleteSelected()}
              >
                {deleting ? 'Deleting…' : `Delete${deletable > 0 ? ` (${deletable})` : ''}`}
              </button>
            )
          })()}
          <button className="link-btn" onClick={exitSelecting}>
            Cancel
          </button>
        </div>
      )}

      {me.groups.length === 0 ? (
        <main className="screen-center">
          <div className="notice-card">
            <p>You're a member, but not in any group yet.</p>
            <p className="muted">Ask the operator to add you to one.</p>
          </div>
        </main>
      ) : (
        <Gallery
          groupName={groupName}
          items={gallery.items}
          // 'error' must NOT count as hasMore: the observer sentinel would
          // refetch in a tight loop. Recovery goes through the Retry button.
          hasMore={
            gallery.status !== 'error' && (gallery.nextCursor !== null || gallery.status === 'idle')
          }
          loading={gallery.status === 'loading'}
          error={gallery.status === 'error'}
          onLoadMore={loadSelected}
          onOpen={setLightboxIndex}
          onDropFiles={addFiles}
          selecting={selecting}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
        />
      )}

      {lightboxIndex !== null && gallery.items.length > 0 && (
        <Lightbox
          items={gallery.items}
          index={Math.min(lightboxIndex, gallery.items.length - 1)}
          user={me.user}
          hasMore={gallery.status !== 'error' && gallery.nextCursor !== null}
          onNavigate={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onLoadMore={loadSelected}
          onSaveCaption={saveCaption}
          onDelete={removeMedia}
        />
      )}

      <UploadPanel
        jobs={uploader.jobs}
        onRetry={uploader.retry}
        onCancel={uploader.cancel}
        onDismiss={uploader.dismiss}
        onClearFinished={uploader.clearFinished}
      />
      <ToastShelf toasts={toasts} onDismiss={dismissToast} />
    </div>
  )
}
