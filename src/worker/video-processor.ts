import { Job } from 'bullmq'
import path from 'path'
import fs from 'fs'
import { VideoProcessingJob, enqueueVideoSubtitles } from '../lib/queue'
import { TEMP_DIR } from './cleanup'
import { extractAudioForTranscription, isNoAudioStreamError } from '@/lib/ffmpeg'
import { isTranscriptionEnabled, storeTranscriptionAudio, TRANSCRIPTION_AUDIO_MP3_KBPS } from '@/lib/transcription-audio'
import {
  TempFiles,
  isVideoRecordMissingError,
  downloadAndValidateVideo,
  fetchProcessingSettings,
  filterRequestedResolutions,
  isPreviewResolutionStillRequested,
  processThumbnail,
  processTimelinePreviews,
  packageVideoHlsFromOriginal,
  finalizeVideoWithoutPreview,
  finalizeThumbnailOnly,
  resolveOriginalStreamInput,
  updateVideoStatus,
  updateVideoRecord,
  cleanupTempFiles,
  handleProcessingError,
  debugLog,
} from './video-processor-helpers'
import { PROCESSING_PHASES } from '@/lib/video-processing-phase'
import { recalculateAndStoreProjectTotalBytes, recalculateAndStoreProjectPreviewBytes, recalculateAndStoreProjectDiskBytes } from '@/lib/project-total-bytes'
import { incrementActiveVideoJobs, decrementActiveVideoJobs, getActiveVideoJobs, getCpuAllocation, getDynamicThreadsPerJob } from '@/lib/cpu-config'
import { isS3Mode } from '@/lib/s3-storage'
import { prisma } from '@/lib/db'
import { HLS_PACKAGE_VERSION } from '@/lib/video-stream-url'

/**
 * Returns a throttled progress callback (max 1 DB write per 500 ms) for tracking
 * S3→local download progress in the Running Jobs UI.
 */
function makeDownloadProgressCallback(videoId: string) {
  let lastUpdate = 0
  return (transferred: number, total: number) => {
    if (total <= 0) return

    const now = Date.now()
    const isFinal = transferred >= total
    if (!isFinal && now - lastUpdate < 500) return
    lastUpdate = now

    const progress = Math.min(transferred / total, 1)
    // Fire-and-forget — progress is best-effort; don't block the download stream
    updateVideoRecord(
      videoId,
      { processingProgress: progress },
      { context: 'download-progress', ignoreMissing: true }
    ).catch(() => {})
  }
}

/**
 * Main video processing orchestrator
 *
 * Stages:
 * 1. Download and validate video file
 * 2. Fetch processing settings from database
 * 3. Calculate output dimensions
 * 4. Process preview
 * 5. Generate thumbnail
 * 6. Finalize and update database
 * 7. Cleanup temporary files
 */
export async function processVideo(job: Job<VideoProcessingJob>) {
  const {
    videoId,
    storagePath,
    projectId,
    timelineOnly,
    thumbnailOnly,
    hlsOnly,
    requestedPreviewResolutions,
    regenerateThumbnail,
    regenerateTimelinePreviews,
    regenerateHls,
  } = job.data
  const previewOnly =
    Array.isArray(requestedPreviewResolutions) &&
    requestedPreviewResolutions.length > 0 &&
    regenerateThumbnail === false &&
    regenerateTimelinePreviews === false

  // Partial reprocess modes end by ensuring the subtitle waveform exists —
  // enqueueVideoSubtitles is a no-op when subtitles + waveform are already
  // present, and never overwrites hand-edited cues (heal-only when subtitles
  // exist), so this simply backfills a missing waveform on any reprocess.
  const ensureSubtitleArtifacts = () =>
    enqueueVideoSubtitles(videoId).catch((e) =>
      console.warn(`[WORKER] Subtitle/waveform ensure failed for video ${videoId}:`, e)
    )

  // Timeline-only mode: skip transcode/thumbnail, just generate sprites.
  // The video stays in READY status — no interruption to viewing.
  if (timelineOnly) {
    await processTimelineOnly(videoId, storagePath, projectId)
    await ensureSubtitleArtifacts()
    return
  }

  if (thumbnailOnly) {
    await processThumbnailOnly(videoId, storagePath, projectId)
    await ensureSubtitleArtifacts()
    return
  }

  // HLS-only: (re)package HLS from already-generated previews. Video stays READY — used by
  // the backfill and to recover/regenerate HLS without a full transcode.
  if (hlsOnly) {
    await processHlsOnly(videoId, projectId)
    await ensureSubtitleArtifacts()
    return
  }

  if (previewOnly) {
    await processPreviewOnly(videoId, storagePath, projectId, requestedPreviewResolutions)
    await ensureSubtitleArtifacts()
    return
  }

  console.log(`[WORKER] Processing video ${videoId}`)

  debugLog('Job data:', job.data)
  debugLog('Job ID:', job.id)
  debugLog('Job timestamp:', new Date(job.timestamp).toISOString())

  const tempFiles: TempFiles = {}
  const processingStart = Date.now()

  // Track this job so FFmpeg can dynamically scale threads based on active jobs.
  incrementActiveVideoJobs()
  const alloc = getCpuAllocation()
  const activeNow = getActiveVideoJobs()
  const { threads: dynamicThreads } = getDynamicThreadsPerJob()
  console.log(
    `[WORKER] Video ${videoId}: active jobs ${activeNow}/${alloc.videoWorkerConcurrency}, ` +
    `dynamic FFmpeg threads: ${dynamicThreads} (budget ${alloc.budgetThreads})`
  )

  try {
    // Stage 1: Advance status from QUEUED → PROCESSING now that the worker has claimed the job
    console.log(`[WORKER] Setting video ${videoId} to PROCESSING status`)
    await updateVideoStatus(videoId, 'PROCESSING', 0, null)

    // Stage 2: Download and validate video
    // In S3 mode the original file must be downloaded from R2 first — show a phase label so
    // the Running Jobs UI doesn't sit silently at 0% while the download is in progress.
    if (isS3Mode()) {
      await updateVideoRecord(
        videoId,
        { processingPhase: PROCESSING_PHASES.downloading, processingProgress: 0 },
        { context: 'download-from-s3', ignoreMissing: true }
      )
    }
    const videoInfo = await downloadAndValidateVideo(
      videoId,
      storagePath,
      tempFiles,
      isS3Mode() ? makeDownloadProgressCallback(videoId) : undefined
    )

    const finalSettings = await fetchProcessingSettings(projectId, videoId)
    const resolutions = filterRequestedResolutions(requestedPreviewResolutions, finalSettings.resolutions)

    // Stage 4+5: Encode each selected resolution DIRECTLY to an HLS rendition (no MP4 preview
    // is written to storage anymore). Skips a resolution that's deselected mid-encode.
    let hlsReady = false
    if (regenerateHls !== false && resolutions.length > 0) {
      const result = await packageVideoHlsFromOriginal({
        videoId,
        projectId,
        originalLocalPath: videoInfo.path,
        metadata: videoInfo.metadata,
        resolutions,
        tempFiles,
        shouldSkipResolution: async (resolution) =>
          !(await isPreviewResolutionStillRequested(projectId, requestedPreviewResolutions, resolution)),
      })
      hlsReady = result.ready
    }

    // Stage 6: Generate and upload thumbnail (from the original — best quality)
    let thumbnailPath: string | null = null
    if (regenerateThumbnail !== false) {
      thumbnailPath = await processThumbnail(
        videoId,
        projectId,
        videoInfo.path,
        videoInfo.metadata.duration,
        tempFiles
      )
    }

    // Stage 6.5: Generate timeline previews (always on)
    // Uses the original video file (not a transcoded preview) for best quality.
    let timelineResult: { vttPath: string; spritesPath: string; ready: boolean } | null = null
    if (regenerateTimelinePreviews !== false) {
      console.log(`[WORKER] Starting timeline preview generation for video ${videoId}`)
      timelineResult = await processTimelinePreviews(
        videoId,
        projectId,
        videoInfo.path,
        videoInfo.metadata,
        tempFiles
      )
      if (timelineResult?.ready) {
        console.log(`[WORKER] Timeline previews generated for video ${videoId}`)
      }
    }

    // Stage 7: Finalize — set READY + metadata + thumbnail. No PREVIEW_* rows exist anymore;
    // playback is HLS-only.
    await finalizeVideoWithoutPreview(videoId, thumbnailPath, videoInfo.metadata)

    // Persist HLS readiness (only when we actually (re)packaged it).
    if (regenerateHls !== false) {
      const updated = await updateVideoRecord(
        videoId,
        { hlsReady, hlsVersion: hlsReady ? HLS_PACKAGE_VERSION : 0, processingPhase: null },
        { context: 'persisting HLS ready flag', ignoreMissing: true },
      )
      if (!updated) return
    }

    // Persist timeline previews ready flag (paths are stored in StoredFile by processTimelinePreviews)
    if (regenerateTimelinePreviews !== false) {
      const updated = await updateVideoRecord(
        videoId,
        { timelinePreviewsReady: timelineResult?.ready === true },
        { context: 'persisting timeline preview ready flag', ignoreMissing: true }
      )
      if (!updated) return
    }

    // Cache the transcription audio while the original is still local, so the
    // transcription job (and later Regens) reuse this small mp3 instead of
    // re-downloading the full original from storage. Gated on the feature being
    // enabled; non-fatal (a failure just means the transcription job extracts it
    // itself on first run). Only in the full transcode path — partial reprocess
    // modes don't touch the original, and the cache is unchanged anyway.
    if (await isTranscriptionEnabled().catch(() => false)) {
      const audioMp3Path = path.join(TEMP_DIR, `${videoId}-transcription-audio.mp3`)
      try {
        await extractAudioForTranscription(videoInfo.path, audioMp3Path, 'mp3', TRANSCRIPTION_AUDIO_MP3_KBPS)
        await storeTranscriptionAudio({ videoId, projectId, mp3LocalPath: audioMp3Path })
      } catch (e) {
        if (isNoAudioStreamError(e)) {
          console.log(`[WORKER] Video ${videoId} has no audio track — no transcription audio to cache`)
        } else {
          console.warn(`[WORKER] Transcription audio cache failed for video ${videoId} (non-fatal):`, e instanceof Error ? e.message : e)
        }
      } finally {
        await fs.promises.rm(audioMp3Path, { force: true }).catch(() => {})
      }
    }

    // Queue Whisper subtitle generation (no-op unless enabled in Settings).
    // Non-fatal by design — transcription must never fail the transcode job.
    await enqueueVideoSubtitles(videoId).catch((e) =>
      console.warn(`[WORKER] Subtitle enqueue failed for video ${videoId}:`, e)
    )

    await Promise.all([
      recalculateAndStoreProjectTotalBytes(projectId),
      recalculateAndStoreProjectPreviewBytes(projectId),
      recalculateAndStoreProjectDiskBytes(projectId),
    ])

    // Success!
    const totalTime = Date.now() - processingStart
    console.log(`[WORKER] Successfully processed video ${videoId} in ${(totalTime / 1000).toFixed(2)}s`)

  } catch (error) {
    if (isVideoRecordMissingError(error)) {
      console.warn(`[WORKER] Video ${videoId} was deleted during processing; aborting job cleanup updates.`)
      return
    }

    // Handle error - update database and log
    await handleProcessingError(videoId, error)
    throw error

  } finally {
    // Release active job slot so remaining jobs can scale up threads.
    decrementActiveVideoJobs()
    // Always cleanup temp files (success or failure)
    await cleanupTempFiles(tempFiles)
  }
}

/**
 * Package the just-generated MP4 previews into an HLS bundle and flag readiness.
 * HLS is now the sole playback path (in both S3 and local mode), so a failure here leaves
 * the video unplayable until repackaged — but it must still never fail the encode job (the
 * original/thumbnails are already persisted). On failure we clear hlsReady; the hls-reconcile
 * sweep then re-packages it automatically.
 */
/**
 * HLS-only job: re-encode a video's HLS bundle directly from its retained ORIGINAL (there are
 * no stored MP4 previews to remux anymore). The video keeps its current status (typically
 * READY) — there's no playback interruption. Used by the hls-reconcile sweep, the manual
 * repackage button, and the backfill to recover/regenerate HLS for already-processed videos.
 */
async function processHlsOnly(videoId: string, projectId: string) {
  console.log(`[WORKER] HLS (re)packaging for video ${videoId}`)
  const tempFiles: TempFiles = {}
  incrementActiveVideoJobs()
  try {
    // The video stays READY, so without a phase marker Running Jobs wouldn't show the
    // (possibly very long) download of the original at all.
    if (isS3Mode()) {
      await updateVideoRecord(
        videoId,
        { processingPhase: PROCESSING_PHASES.downloading, processingProgress: 0 },
        { context: 'download-from-s3 (hls-only)', ignoreMissing: true }
      )
    }
    const videoInfo = await downloadAndValidateVideo(
      videoId,
      '',
      tempFiles,
      isS3Mode() ? makeDownloadProgressCallback(videoId) : undefined,
    )
    const settings = await fetchProcessingSettings(projectId, videoId)
    const resolutions = filterRequestedResolutions(undefined, settings.resolutions)

    let hlsReady = false
    if (resolutions.length > 0) {
      const result = await packageVideoHlsFromOriginal({
        videoId,
        projectId,
        originalLocalPath: videoInfo.path,
        metadata: videoInfo.metadata,
        resolutions,
        tempFiles,
      })
      hlsReady = result.ready
    }

    await updateVideoRecord(
      videoId,
      { hlsReady, hlsVersion: hlsReady ? HLS_PACKAGE_VERSION : 0, processingPhase: null },
      { context: 'persisting HLS ready flag (hls-only)', ignoreMissing: true },
    )
  } catch (error) {
    if (isVideoRecordMissingError(error)) {
      console.warn(`[WORKER] Video ${videoId} was deleted during HLS packaging; skipping.`)
      return
    }
    // Leave hlsReady=false so the hls-reconcile sweep retries; don't fail the job.
    console.error(`[WORKER] HLS (re)packaging failed for video ${videoId}:`, error)
    await updateVideoRecord(
      videoId,
      { hlsReady: false, hlsVersion: 0, processingPhase: null },
      { context: 'clearing HLS ready flag after failure', ignoreMissing: true },
    ).catch(() => {})
  } finally {
    decrementActiveVideoJobs()
    await cleanupTempFiles(tempFiles)
  }
}

async function processPreviewOnly(
  videoId: string,
  storagePath: string,
  projectId: string,
  requestedPreviewResolutions: Array<'480p' | '720p' | '1080p'>
) {
  console.log(`[WORKER] Preview-only generation for video ${videoId}`)
  const tempFiles: TempFiles = {}
  const processingStart = Date.now()

  // A playable, keyframe-aligned bundle gets just the requested renditions merged into it, and
  // the video stays READY (watchable at its current resolutions) the whole time. Anything else
  // — no bundle, or a legacy non-aligned one — is rebuilt from scratch with every selected
  // resolution, so the result is never a bundle holding only the newly added one.
  const existing = await prisma.video.findUnique({
    where: { id: videoId },
    select: { status: true, hlsReady: true, hlsVersion: true },
  })
  const merge = existing?.status === 'READY' && existing.hlsReady === true && existing.hlsVersion >= HLS_PACKAGE_VERSION

  incrementActiveVideoJobs()
  try {
    await updateVideoRecord(
      videoId,
      merge
        ? { processingPhase: PROCESSING_PHASES.transcode, processingProgress: 0 }
        : { status: 'PROCESSING', processingPhase: null, processingProgress: 0 },
      { context: 'starting preview-only generation', ignoreMissing: true }
    )

    if (isS3Mode()) {
      await updateVideoRecord(
        videoId,
        { processingPhase: PROCESSING_PHASES.downloading, processingProgress: 0 },
        { context: 'download-from-s3', ignoreMissing: true }
      )
    }
    const videoInfo = await downloadAndValidateVideo(
      videoId,
      storagePath,
      tempFiles,
      isS3Mode() ? makeDownloadProgressCallback(videoId) : undefined
    )

    const settings = await fetchProcessingSettings(projectId, videoId)
    // Merge: only the requested resolutions that are still selected (none left → nothing to
    // add, the bundle is already right). Rebuild: every selected resolution.
    const resolutions = merge
      ? settings.resolutions.filter((r) => requestedPreviewResolutions.includes(r))
      : settings.resolutions

    let hlsReady = merge
    if (resolutions.length > 0) {
      const result = await packageVideoHlsFromOriginal({
        videoId,
        projectId,
        originalLocalPath: videoInfo.path,
        metadata: videoInfo.metadata,
        resolutions,
        tempFiles,
        merge,
        shouldSkipResolution: async (resolution) =>
          !(await isPreviewResolutionStillRequested(projectId, merge ? requestedPreviewResolutions : undefined, resolution)),
      })
      // A merge whose renditions were all cancelled left the existing bundle untouched.
      hlsReady = result.ready || merge
    }

    await updateVideoRecord(
      videoId,
      {
        status: 'READY',
        processingPhase: null,
        processingProgress: 100,
        hlsReady,
        hlsVersion: hlsReady ? HLS_PACKAGE_VERSION : 0,
      },
      { context: 'finalizing preview-only (HLS) generation', ignoreMissing: true }
    )

    await Promise.all([
      recalculateAndStoreProjectTotalBytes(projectId),
      recalculateAndStoreProjectPreviewBytes(projectId),
      recalculateAndStoreProjectDiskBytes(projectId),
    ])

    const totalTime = Date.now() - processingStart
    console.log(`[WORKER] Preview-only completed for ${videoId} in ${(totalTime / 1000).toFixed(2)}s`)
  } catch (error) {
    await updateVideoRecord(
      videoId,
      { status: 'READY', processingPhase: null, processingProgress: 0 },
      { context: 'clearing failed preview-only phase marker', ignoreMissing: true }
    ).catch(() => undefined)
    console.error(`[WORKER] Preview-only generation failed for ${videoId}:`, error)
    throw error
  } finally {
    decrementActiveVideoJobs()
    await cleanupTempFiles(tempFiles)
  }
}

async function processThumbnailOnly(
  videoId: string,
  storagePath: string,
  projectId: string,
) {
  // A video whose metadata is already on the row was validated and probed on its first pass,
  // so only one frame is needed: grab it straight from storage without downloading the
  // original, and without leaving READY (the video stays playable throughout). A fresh upload
  // routed here (closed project with auto-delete previews) has no metadata yet and takes the
  // full download + validate path below.
  const existing = await prisma.video.findUnique({
    where: { id: videoId },
    select: { duration: true, width: true, height: true },
  })
  if (existing && existing.duration > 0 && existing.width > 0 && existing.height > 0) {
    if (await processThumbnailFromStoredOriginal(videoId, storagePath, projectId, existing.duration)) return
  }

  console.log(`[WORKER] Thumbnail-only generation for video ${videoId}`)
  const tempFiles: TempFiles = {}
  const processingStart = Date.now()

  incrementActiveVideoJobs()
  try {
    await updateVideoRecord(
      videoId,
      { status: 'PROCESSING', processingPhase: null, processingProgress: 0 },
      { context: 'starting thumbnail-only generation', ignoreMissing: true }
    )

    if (isS3Mode()) {
      await updateVideoRecord(
        videoId,
        { processingPhase: PROCESSING_PHASES.downloading, processingProgress: 0 },
        { context: 'download-from-s3', ignoreMissing: true }
      )
    }
    const videoInfo = await downloadAndValidateVideo(
      videoId,
      storagePath,
      tempFiles,
      isS3Mode() ? makeDownloadProgressCallback(videoId) : undefined
    )
    const thumbnailPath = await processThumbnail(
      videoId,
      projectId,
      videoInfo.path,
      videoInfo.metadata.duration,
      tempFiles,
    )

    await finalizeVideoWithoutPreview(videoId, thumbnailPath, videoInfo.metadata)
    await Promise.all([
      recalculateAndStoreProjectTotalBytes(projectId),
      recalculateAndStoreProjectPreviewBytes(projectId),
      recalculateAndStoreProjectDiskBytes(projectId),
    ])

    const totalTime = Date.now() - processingStart
    console.log(`[WORKER] Thumbnail-only completed for ${videoId} in ${(totalTime / 1000).toFixed(2)}s`)
  } catch (error) {
    if (isVideoRecordMissingError(error)) {
      console.warn(`[WORKER] Video ${videoId} was deleted during thumbnail-only processing; aborting job cleanup updates.`)
      return
    }

    await handleProcessingError(videoId, error)
    throw error
  } finally {
    decrementActiveVideoJobs()
    await cleanupTempFiles(tempFiles)
  }
}

/**
 * Streamed thumbnail-only pass for an already-processed video. Returns false when the frame
 * couldn't be grabbed this way (e.g. a container FFmpeg can't seek over HTTP), so the caller
 * falls back to the full download path instead of failing the video.
 */
async function processThumbnailFromStoredOriginal(
  videoId: string,
  storagePath: string,
  projectId: string,
  duration: number,
): Promise<boolean> {
  console.log(`[WORKER] Thumbnail-only (streamed) generation for video ${videoId}`)
  const tempFiles: TempFiles = {}
  const processingStart = Date.now()

  incrementActiveVideoJobs()
  try {
    const input = await resolveOriginalStreamInput(videoId, storagePath)
    const thumbnailPath = await processThumbnail(videoId, projectId, input, duration, tempFiles)
    await finalizeThumbnailOnly(videoId, thumbnailPath)
    await Promise.all([
      recalculateAndStoreProjectTotalBytes(projectId),
      recalculateAndStoreProjectPreviewBytes(projectId),
      recalculateAndStoreProjectDiskBytes(projectId),
    ])

    const totalTime = Date.now() - processingStart
    console.log(`[WORKER] Thumbnail-only (streamed) completed for ${videoId} in ${(totalTime / 1000).toFixed(2)}s`)
    return true
  } catch (error) {
    if (isVideoRecordMissingError(error)) {
      console.warn(`[WORKER] Video ${videoId} was deleted during thumbnail-only processing; aborting job cleanup updates.`)
      return true
    }
    // FFmpeg's error carries its full stderr, which names the presigned input URL — redact it.
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/https?:\/\/\S+/g, '<url>')
      .slice(-500)
    console.warn(`[WORKER] Streamed thumbnail failed for ${videoId}; falling back to full download: ${reason}`)
    return false
  } finally {
    decrementActiveVideoJobs()
    await cleanupTempFiles(tempFiles)
  }
}

/**
 * Timeline-only processing: generate sprite sheets and VTT file without
 * touching the video's transcoded preview, thumbnail, or status.
 * The video stays in READY status so clients can keep watching it.
 */
async function processTimelineOnly(
  videoId: string,
  storagePath: string,
  projectId: string
) {
  console.log(`[WORKER] Timeline-only generation for video ${videoId}`)
  const tempFiles: TempFiles = {}
  const processingStart = Date.now()

  incrementActiveVideoJobs()
  try {
    const videoInfo = await downloadAndValidateVideo(videoId, storagePath, tempFiles)

    const timelineResult = await processTimelinePreviews(
      videoId,
      projectId,
      videoInfo.path,
      videoInfo.metadata,
      tempFiles
    )

    if (timelineResult?.ready) {
      const updated = await updateVideoRecord(
        videoId,
        {
          timelinePreviewsReady: true,
          processingPhase: null,
          processingProgress: 0,
        },
        { context: 'finalizing timeline-only preview generation', ignoreMissing: true }
      )
      if (!updated) return
      console.log(`[WORKER] Timeline previews generated for video ${videoId}`)
    } else {
      // Clear the phase marker even if generation returned no result
      const updated = await updateVideoRecord(
        videoId,
        { processingPhase: null, processingProgress: 0 },
        { context: 'clearing timeline-only phase marker', ignoreMissing: true }
      )
      if (!updated) return
      console.warn(`[WORKER] Timeline preview generation returned no result for ${videoId}`)
    }

    await Promise.all([
      recalculateAndStoreProjectTotalBytes(projectId),
      recalculateAndStoreProjectPreviewBytes(projectId),
      recalculateAndStoreProjectDiskBytes(projectId),
    ])

    const totalTime = Date.now() - processingStart
    console.log(`[WORKER] Timeline-only completed for ${videoId} in ${(totalTime / 1000).toFixed(2)}s`)
  } catch (error) {
    // Don't mark the video as ERROR — it's still READY. Just log the failure.
    // Clear the phase marker so it drops out of Running Jobs.
    await updateVideoRecord(
      videoId,
      { processingPhase: null, processingProgress: 0 },
      { context: 'clearing failed timeline-only phase marker', ignoreMissing: true }
    ).catch(() => undefined)
    console.error(`[WORKER] Timeline-only generation failed for ${videoId}:`, error)
    throw error
  } finally {
    decrementActiveVideoJobs()
    await cleanupTempFiles(tempFiles)
  }
}
