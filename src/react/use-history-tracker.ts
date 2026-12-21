import { useMemo, useSyncExternalStore } from 'react'

import type { AnchorVerificationResult } from '../anchors'
import type { BlameOptions, DocumentBlame } from '../blame'
import type { CompareVersionsOptions, VersionComparison } from '../compare'
import { isTrackerRefusalError, toTrackerRefusalError } from '../errors'
import { isOoxmlError } from '../formats/docx/ooxml-error'
import type { TrackerRefusal, VersionAnchor } from '../schema'
import { isVersionStoreErrorLike, type VersionStore } from '../storage'
import {
  createHistoryTracker,
  type DocumentHistoryTracker,
  type HistoryListing,
  type RestoreResult,
  type RestoreTrackedVersionInput,
} from '../tracker'

export type HistoryTrackerStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface HistoryTrackerState {
  readonly status: HistoryTrackerStatus
  readonly history: HistoryListing | null
  readonly comparison: VersionComparison | null
  readonly blame: DocumentBlame | null
  readonly error: TrackerRefusal | null
}

export type RestoreHistoryInput = Omit<RestoreTrackedVersionInput, 'documentId'>

export interface HistoryTrackerController {
  getState(): HistoryTrackerState
  subscribe(listener: () => void): () => void
  refresh(): Promise<HistoryListing | null>
  compare(
    fromVersionId: string,
    toVersionId: string,
    options?: CompareVersionsOptions,
  ): Promise<VersionComparison | null>
  loadBlame(
    versionId?: string,
    options?: BlameOptions,
  ): Promise<DocumentBlame | null>
  restore(input: RestoreHistoryInput): Promise<RestoreResult | null>
  verifyAnchor(
    anchor: VersionAnchor,
    options?: { readonly documentId?: string },
  ): Promise<AnchorVerificationResult | null>
  clearError(): void
}

export interface HistoryTrackerControllerOptions {
  readonly tracker: DocumentHistoryTracker
  readonly documentId: string
}

function hasLoadedData(state: HistoryTrackerState): boolean {
  return (
    state.history !== null || state.comparison !== null || state.blame !== null
  )
}

function expectedRefusalOf(error: unknown): TrackerRefusal | null {
  if (isTrackerRefusalError(error)) return error.refusal
  if (isVersionStoreErrorLike(error) || isOoxmlError(error)) {
    return toTrackerRefusalError(error).refusal
  }
  return null
}

/**
 * Headless state machine behind `useHistoryTracker`.
 *
 * Each operation kind has its own request sequence so concurrent operations
 * never cancel one another or overwrite newer state of the same kind. Expected
 * tracker, persistence and OOXML failures are normalised into `state.error`
 * while previously loaded data remains readable; unexpected errors are
 * rethrown instead of being masked as refusals.
 */
export function createHistoryTrackerController({
  tracker,
  documentId,
}: HistoryTrackerControllerOptions): HistoryTrackerController {
  let state: HistoryTrackerState = {
    status: 'idle',
    history: null,
    comparison: null,
    blame: null,
    error: null,
  }
  const listeners = new Set<() => void>()
  let refreshSeq = 0
  let compareSeq = 0
  let blameSeq = 0
  let restoreSeq = 0
  let anchorSeq = 0

  function setState(next: HistoryTrackerState) {
    state = next
    for (const listener of listeners) listener()
  }

  function beginLoading(): void {
    setState({ ...state, status: 'loading', error: null })
  }

  function recordError(isCurrent: boolean, error: unknown): void {
    const refusal = expectedRefusalOf(error)
    if (!isCurrent) {
      if (refusal === null) throw error
      return
    }
    if (refusal === null) {
      setState({
        ...state,
        status: hasLoadedData(state) ? 'ready' : 'idle',
        error: null,
      })
      throw error
    }
    setState({ ...state, status: 'error', error: refusal })
  }

  async function refresh(): Promise<HistoryListing | null> {
    refreshSeq += 1
    const token = refreshSeq
    beginLoading()
    try {
      const history = await tracker.listHistory(documentId)
      if (token !== refreshSeq) return null
      setState({ ...state, status: 'ready', history, error: null })
      return history
    } catch (error) {
      recordError(token === refreshSeq, error)
      return null
    }
  }

  async function compare(
    fromVersionId: string,
    toVersionId: string,
    options?: CompareVersionsOptions,
  ): Promise<VersionComparison | null> {
    compareSeq += 1
    const token = compareSeq
    beginLoading()
    try {
      const comparison = await tracker.compareVersions(
        documentId,
        fromVersionId,
        toVersionId,
        options,
      )
      if (token !== compareSeq) return null
      setState({ ...state, status: 'ready', comparison, error: null })
      return comparison
    } catch (error) {
      recordError(token === compareSeq, error)
      return null
    }
  }

  async function loadBlame(
    versionId?: string,
    options?: BlameOptions,
  ): Promise<DocumentBlame | null> {
    blameSeq += 1
    const token = blameSeq
    beginLoading()
    try {
      const blame = await tracker.blameVersion(documentId, versionId, options)
      if (token !== blameSeq) return null
      setState({ ...state, status: 'ready', blame, error: null })
      return blame
    } catch (error) {
      recordError(token === blameSeq, error)
      return null
    }
  }

  async function restore(
    input: RestoreHistoryInput,
  ): Promise<RestoreResult | null> {
    restoreSeq += 1
    const token = restoreSeq
    beginLoading()
    let restored: RestoreResult
    try {
      restored = await tracker.restoreVersion({ ...input, documentId })
    } catch (error) {
      recordError(token === restoreSeq, error)
      return null
    }

    // The restore committed. Always return its result even if a newer
    // operation supersedes the follow-up history reload; only the state
    // update is guarded so stale history never overwrites newer state.
    if (token !== restoreSeq) return restored
    const refreshToken = refreshSeq
    try {
      const history = await tracker.listHistory(documentId)
      if (token === restoreSeq && refreshSeq === refreshToken) {
        setState({ ...state, status: 'ready', history, error: null })
      }
    } catch (error) {
      recordError(token === restoreSeq && refreshSeq === refreshToken, error)
    }
    return restored
  }

  async function verifyAnchor(
    anchor: VersionAnchor,
    options?: { readonly documentId?: string },
  ): Promise<AnchorVerificationResult | null> {
    anchorSeq += 1
    const token = anchorSeq
    beginLoading()
    try {
      const result = await tracker.verifyAnchor(anchor, options)
      if (token !== anchorSeq) return null
      setState({ ...state, status: 'ready', error: null })
      return result
    } catch (error) {
      recordError(token === anchorSeq, error)
      return null
    }
  }

  function clearError(): void {
    if (state.error === null) return
    const status =
      state.status === 'error'
        ? hasLoadedData(state)
          ? 'ready'
          : 'idle'
        : state.status
    setState({ ...state, status, error: null })
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
    compare,
    loadBlame,
    restore,
    verifyAnchor,
    clearError,
  }
}

export interface UseHistoryTrackerOptions {
  readonly store?: VersionStore
  /** Deprecated alias for `store`. */
  readonly adapter?: VersionStore
  readonly tracker?: DocumentHistoryTracker
  readonly documentId: string
}

export interface UseHistoryTrackerResult extends HistoryTrackerState {
  refresh(): Promise<HistoryListing | null>
  compare(
    fromVersionId: string,
    toVersionId: string,
    options?: CompareVersionsOptions,
  ): Promise<VersionComparison | null>
  loadBlame(
    versionId?: string,
    options?: BlameOptions,
  ): Promise<DocumentBlame | null>
  restore(input: RestoreHistoryInput): Promise<RestoreResult | null>
  verifyAnchor(
    anchor: VersionAnchor,
    options?: { readonly documentId?: string },
  ): Promise<AnchorVerificationResult | null>
  clearError(): void
}

export function useHistoryTracker({
  store,
  adapter,
  tracker,
  documentId,
}: UseHistoryTrackerOptions): UseHistoryTrackerResult {
  const resolvedTracker = useMemo(() => {
    if (tracker !== undefined) return tracker
    const resolvedStore = store ?? adapter
    if (resolvedStore === undefined) {
      throw new Error(
        'useHistoryTracker requires either a tracker or a persistence adapter.',
      )
    }
    return createHistoryTracker(resolvedStore)
  }, [store, adapter, tracker])
  const controller = useMemo(
    () =>
      createHistoryTrackerController({
        tracker: resolvedTracker,
        documentId,
      }),
    [resolvedTracker, documentId],
  )
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  )
  return useMemo(
    () => ({
      ...state,
      refresh: controller.refresh,
      compare: controller.compare,
      loadBlame: controller.loadBlame,
      restore: controller.restore,
      verifyAnchor: controller.verifyAnchor,
      clearError: controller.clearError,
    }),
    [state, controller],
  )
}
