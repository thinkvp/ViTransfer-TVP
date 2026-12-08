import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAuth } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getUserPermissions } from '@/lib/rbac-api'
import { getCpuAllocation, loadCpuConfigOverrides } from '@/lib/cpu-config'
import { getRedis } from '@/lib/redis'
import {
  getVideoQueue,
  getAlbumPhotoZipQueue,
  getAlbumPhotoThumbnailQueue,
  getFolderRenameQueue,
  getShareUploadPreviewQueue,
  getAssetTimelineQueue,
  getUploadTimelineQueue,
  getAssetQueue,
  getClientFileQueue,
  getUserFileQueue,
  getProjectFileQueue,
  getProjectEmailQueue,
  getPasswordEmailQueue,
  getTranscriptionQueue,
} from '@/lib/queue'
import { getAlbumZipJobId, type AlbumZipVariant } from '@/lib/album-photo-zip'
import { getAlbumThumbnailQueueJobId } from '@/lib/album-photo-thumbnail'

export const runtime = 'nodejs'

// Upper bound on jobs fetched per getJobs() call. Without a range BullMQ
// deserializes every job in the set — the share-upload-preview completed set
// (retained 1h) can hold hundreds of payloads after a big wave, re-read every
// poll. Sets are returned newest-first, so capping keeps the recent jobs the
// 30-min window cares about.
const QUEUE_SCAN_CAP = 999

// Short shared cache of the assembled response, keyed per user (visibility is
// per-user). Concurrent tabs / near-simultaneous polls reuse one build instead
// of re-reading every queue and table.
const RESPONSE_CACHE_TTL_SECONDS = 4
const responseCacheKey = (userId: string) => `running-jobs:resp:v1:${userId}`

/**
 * GET /api/running-jobs
 *
 * Returns videos currently in QUEUED or PROCESSING status (or READY
 * with an active processingPhase, e.g. timeline-only regen) that the
 * authenticated internal user has access to.  System admins see all
 * projects; other roles only see projects they are assigned to.
 *
 * Used by the Running Jobs header icon to poll server-side work.
 */
export async function GET(request: NextRequest) {
  const authResult = await requireApiAuth(request)
  if (authResult instanceof Response) return authResult

  const rateLimitResult = await rateLimit(request, { windowMs: 10 * 1000, maxRequests: 20 }, 'running-jobs')
  if (rateLimitResult) return rateLimitResult

  try {
    // Serve the per-user cached response when a recent poll already built it
    // (multiple tabs poll independently). Best-effort — a Redis hiccup just
    // means a fresh build.
    try {
      const cached = await getRedis().get(responseCacheKey(authResult.id))
      if (cached) {
        return new NextResponse(cached, {
          headers: { 'content-type': 'application/json' },
        })
      }
    } catch {
      // fall through to a fresh build
    }

    const isSystemAdmin = authResult.appRoleIsSystemAdmin === true
    const permissions = getUserPermissions(authResult)
    const allowedStatuses = permissions.projectVisibility?.statuses ?? []

    const videos = await prisma.video.findMany({
      where: {
        OR: [
          // Normal processing jobs (uploads, reprocessing)
          { status: { in: ['QUEUED', 'PROCESSING'] } },
          // Timeline-only regen: video stays READY but processingPhase is set
          { status: 'READY', processingPhase: { not: null } },
        ],
        project: {
          // Respect project status visibility for the user's role.
          status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
          // Non-system-admins only see projects they are assigned to.
          ...(isSystemAdmin
            ? {}
            : { assignedUsers: { some: { userId: authResult.id } } }),
        },
      },
      select: {
        id: true,
        name: true,
        version: true,
        versionLabel: true,
        status: true,
        processingProgress: true,
        processingPhase: true,
        projectId: true,
        project: {
          select: {
            title: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    })

    // Visibility filter reused by the queries below (system admins see all;
    // others only their assigned projects, filtered by allowed project statuses).
    const projectVisibilityFilter = {
      status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
      ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId: authResult.id } } }),
    }

    // -----------------------------------------------------------------------
    // Read every queue that feeds a video-version composite or the uploads wave
    // in one shot: video transcode, asset/upload previews, and both timeline
    // queues. The queues are the authoritative record of in-flight work — a
    // video version's entry rolls up its transcode + its assets' previews +
    // timelines, and uploads roll up into one per-project wave.
    // -----------------------------------------------------------------------
    const videoQueue = getVideoQueue()
    const previewQueue = getShareUploadPreviewQueue()
    const assetTimelineQueue = getAssetTimelineQueue()
    const uploadTimelineQueue = getUploadTimelineQueue()
    const previewCutoff = Date.now() - 30 * 60 * 1000

    const [
      vActiveJobs, vWaitingJobs,
      pActiveJobs, pWaitingJobs, pCompletedJobs,
      atActiveJobs, atWaitingJobs,
      utActiveJobs, utWaitingJobs,
    ] = await Promise.all([
      videoQueue.getJobs(['active'], 0, QUEUE_SCAN_CAP),
      videoQueue.getJobs(['waiting', 'prioritized', 'delayed'], 0, QUEUE_SCAN_CAP),
      previewQueue.getJobs(['active'], 0, QUEUE_SCAN_CAP),
      previewQueue.getJobs(['waiting', 'prioritized', 'delayed'], 0, QUEUE_SCAN_CAP),
      previewQueue.getJobs(['completed'], 0, QUEUE_SCAN_CAP),
      assetTimelineQueue.getJobs(['active'], 0, QUEUE_SCAN_CAP),
      assetTimelineQueue.getJobs(['waiting', 'prioritized', 'delayed'], 0, QUEUE_SCAN_CAP),
      uploadTimelineQueue.getJobs(['active'], 0, QUEUE_SCAN_CAP),
      uploadTimelineQueue.getJobs(['waiting', 'prioritized', 'delayed'], 0, QUEUE_SCAN_CAP),
    ])

    // Transcode leg state per video (PROCESSING wins over QUEUED).
    const queueStatusByVideoId = new Map<string, 'QUEUED' | 'PROCESSING'>()
    for (const job of vActiveJobs) {
      const id = job.data?.videoId
      if (id) queueStatusByVideoId.set(id, 'PROCESSING')
    }
    for (const job of vWaitingJobs) {
      const id = job.data?.videoId
      if (id && !queueStatusByVideoId.has(id)) queueStatusByVideoId.set(id, 'QUEUED')
    }

    // Per-record leg state from the preview + timeline queues. 'active' beats 'pending'.
    type LegState = 'active' | 'pending'
    const noteLeg = (map: Map<string, LegState>, id: unknown, state: LegState) => {
      if (typeof id !== 'string' || !id) return
      if (state === 'active' || !map.has(id)) map.set(id, state)
    }
    const assetPreviewLeg = new Map<string, LegState>()
    const uploadPreviewLeg = new Map<string, LegState>()
    const assetTimelineLeg = new Map<string, LegState>()
    const uploadTimelineLeg = new Map<string, LegState>()
    for (const job of pActiveJobs) {
      if (job.data?.type === 'videoAsset') noteLeg(assetPreviewLeg, job.data.recordId, 'active')
      else if (job.data?.type === 'shareUploadFile') noteLeg(uploadPreviewLeg, job.data.recordId, 'active')
    }
    for (const job of pWaitingJobs) {
      if (job.data?.type === 'videoAsset') noteLeg(assetPreviewLeg, job.data.recordId, 'pending')
      else if (job.data?.type === 'shareUploadFile') noteLeg(uploadPreviewLeg, job.data.recordId, 'pending')
    }
    for (const job of atActiveJobs) noteLeg(assetTimelineLeg, job.data?.assetId, 'active')
    for (const job of atWaitingJobs) noteLeg(assetTimelineLeg, job.data?.assetId, 'pending')
    for (const job of utActiveJobs) noteLeg(uploadTimelineLeg, job.data?.uploadFileId, 'active')
    for (const job of utWaitingJobs) noteLeg(uploadTimelineLeg, job.data?.uploadFileId, 'pending')

    // Recently-completed previews give a stable "done" denominator for the wave
    // (retained 1h > 30-min window; counts jobs that finished between polls).
    const assetPreviewDone = new Map<string, number>()
    const uploadPreviewDone = new Map<string, number>()
    for (const job of pCompletedJobs) {
      const finishedOn = job.finishedOn
      const recordId = job.data?.recordId
      if (typeof recordId !== 'string' || !finishedOn || finishedOn < previewCutoff) continue
      const map = job.data?.type === 'videoAsset' ? assetPreviewDone
        : job.data?.type === 'shareUploadFile' ? uploadPreviewDone : null
      if (!map) continue
      const prev = map.get(recordId)
      if (!prev || finishedOn > prev) map.set(recordId, finishedOn)
    }

    // Combine a record's preview + timeline legs into a single status.
    const combineLegs = (
      previewState: LegState | undefined,
      timelineState: LegState | undefined,
      doneAt: number | undefined,
    ): 'active' | 'queued' | 'done' | null => {
      if (previewState === 'active' || timelineState === 'active') return 'active'
      if (previewState === 'pending' || timelineState === 'pending') return 'queued'
      if (doneAt) return 'done'
      return null
    }

    // ---- Video-version composites ------------------------------------------
    // Assets in flight (or recently done) pull in their parent video version,
    // even when that version's own transcode has already finished — so the
    // entry persists until transcode + all its assets are complete.
    const candidateAssetIds = new Set<string>([
      ...assetPreviewLeg.keys(),
      ...assetTimelineLeg.keys(),
      ...assetPreviewDone.keys(),
    ])
    const assetRows = candidateAssetIds.size > 0
      ? await prisma.videoAsset.findMany({
          where: { id: { in: [...candidateAssetIds] }, video: { project: projectVisibilityFilter } },
          select: { id: true, fileName: true, videoId: true },
        })
      : []

    const assetsByVideo = new Map<string, Array<{ id: string; fileName: string; status: 'active' | 'queued' | 'done' }>>()
    for (const a of assetRows) {
      const status = combineLegs(assetPreviewLeg.get(a.id), assetTimelineLeg.get(a.id), assetPreviewDone.get(a.id))
      if (!status) continue
      const arr = assetsByVideo.get(a.videoId) ?? []
      arr.push({ id: a.id, fileName: a.fileName, status })
      assetsByVideo.set(a.videoId, arr)
    }

    // `videos` (fetched above) are the transcode-in-flight candidates; pull in any
    // additional videos that only have asset work running.
    const transcodeVideoIds = new Set(videos.map((v) => v.id))
    const extraVideoIds = [...assetsByVideo.keys()].filter((id) => !transcodeVideoIds.has(id))
    const extraVideos = extraVideoIds.length > 0
      ? await prisma.video.findMany({
          where: { id: { in: extraVideoIds }, project: projectVisibilityFilter },
          select: {
            id: true, name: true, version: true, versionLabel: true, status: true,
            processingProgress: true, processingPhase: true, projectId: true,
            project: { select: { title: true } },
          },
        })
      : []
    const allCompositeVideos = [...videos, ...extraVideos]

    const assetStatusRank = { active: 0, queued: 1, done: 2 }
    const composites = allCompositeVideos
      .map((video) => {
        const processingPhase = video.processingPhase ?? null
        const queueStatus = queueStatusByVideoId.get(video.id)
        let transcodeStatus: 'QUEUED' | 'PROCESSING' | 'DONE'
        if (queueStatus) transcodeStatus = queueStatus
        else if (video.status === 'QUEUED') transcodeStatus = 'QUEUED'
        else if (video.status === 'PROCESSING') transcodeStatus = 'PROCESSING'
        else if (video.status === 'READY' && processingPhase) transcodeStatus = (video.processingProgress ?? 0) > 0 ? 'PROCESSING' : 'QUEUED'
        else transcodeStatus = 'DONE'

        const transcodeInWave = transcodeStatus === 'QUEUED' || transcodeStatus === 'PROCESSING'

        // Stalled: the DB says this video is mid-transcode but no queue job (active
        // or waiting) backs it. The worker died and the BullMQ job is gone, so
        // nothing will ever finish it. Surfaced so the UI can offer a manual clear
        // for a state that is otherwise a dead zone (neither clear nor reprocess
        // touch a PROCESSING video). The startup reconciler heals these too.
        const stalled = video.status === 'PROCESSING' && !queueStatus

        const assets = (assetsByVideo.get(video.id) ?? []).slice().sort(
          (a, b) => assetStatusRank[a.status] - assetStatusRank[b.status] || a.fileName.localeCompare(b.fileName),
        )
        const assetActive = assets.filter((a) => a.status === 'active').length
        const assetPending = assets.filter((a) => a.status === 'queued').length
        const assetDone = assets.filter((a) => a.status === 'done').length
        const assetTotal = assets.length

        // Nothing in flight → it has finished; let it surface as a completion
        // (the client detects the disappearance from the active list).
        if (!transcodeInWave && assetActive + assetPending === 0) return null

        const status: 'QUEUED' | 'PROCESSING' =
          transcodeStatus === 'PROCESSING' || assetActive > 0 ? 'PROCESSING' : 'QUEUED'

        // The worker writes in-flight progress as a 0–1 fraction (download, each encode, sprites);
        // only terminal resets use 0/100. Dividing the fraction by 100 again pinned the bar at
        // 0% for the whole job. Same ≤1-is-a-fraction rule as RunningJobsBell/VideoList.
        const rawTranscodeProgress = video.processingProgress ?? 0
        const transcodeFraction = Math.min(
          Math.max(rawTranscodeProgress <= 1 ? rawTranscodeProgress : rawTranscodeProgress / 100, 0),
          1,
        )
        const totalUnits = (transcodeInWave ? 1 : 0) + assetTotal
        const doneUnits =
          (transcodeInWave && transcodeStatus === 'PROCESSING' ? transcodeFraction : 0) + assetDone
        const processingProgress = status === 'QUEUED' || totalUnits === 0
          ? 0
          : Math.round((doneUnits / totalUnits) * 100)

        return {
          id: video.id,
          projectId: video.projectId,
          projectName: video.project.title,
          videoName: video.name,
          // Always surface a version label; fall back to v{version} for blank
          // (older/imported) rows, matching the worker/delete paths.
          versionLabel: video.versionLabel || `v${video.version}`,
          status,
          processingProgress,
          // Phase drives the transcode-side label; null once only assets remain.
          processingPhase: transcodeInWave ? processingPhase : null,
          transcodeInWave,
          stalled,
          assets,
          assetTotal,
          assetActive,
          assetPending,
          assetDone,
        }
      })
      .filter((j): j is NonNullable<typeof j> => j !== null)

    const compositeVideoIdSet = new Set(composites.map((j) => j.id))

    await loadCpuConfigOverrides(getRedis())
    const alloc = getCpuAllocation()
    const configuredThreadPool = alloc.maxThreadsUsedEstimate
    const activeTranscodeCount = composites.filter(
      (j) => j.transcodeInWave && j.status === 'PROCESSING' && j.processingPhase !== 'thumbnail',
    ).length

    let dynamicThreadsPerJob: number
    if (!alloc.dynamicThreadAllocation || activeTranscodeCount === 0) {
      dynamicThreadsPerJob = alloc.ffmpegThreadsPerJob
    } else {
      dynamicThreadsPerJob = Math.max(
        1,
        Math.min(Math.floor(configuredThreadPool / activeTranscodeCount), configuredThreadPool),
      )
    }

    const jobs = composites.map((job) => {
      let allocatedThreads: number | null = null
      if (job.transcodeInWave && job.status === 'PROCESSING') {
        allocatedThreads = job.processingPhase === 'thumbnail'
          ? alloc.timelineThreadsPerJob
          : dynamicThreadsPerJob
      }
      return {
        id: job.id,
        projectId: job.projectId,
        projectName: job.projectName,
        videoName: job.videoName,
        versionLabel: job.versionLabel,
        status: job.status,
        processingProgress: job.processingProgress,
        processingPhase: job.processingPhase,
        // True only for orphaned PROCESSING rows (no backing queue job) — lets the
        // UI surface a manual clear that resets the video to ERROR for reprocessing.
        stalled: job.stalled,
        allocatedThreads,
        threadBudget: allocatedThreads ? configuredThreadPool : null,
        // Composite asset rollup (preview + timeline legs per asset).
        assets: job.assets,
        assetTotal: job.assetTotal,
        assetActive: job.assetActive,
        assetPending: job.assetPending,
        assetDone: job.assetDone,
      }
    })

    // ---- Uploads wave (one composite entry per project) --------------------
    // Reuses the (legacy-named) `videoAssetPreviewJobs` response channel: video
    // assets now live inside their version's composite above, freeing this
    // channel for the UPLOADS area, which has no sub-entity to attach to.
    const candidateUploadIds = new Set<string>([
      ...uploadPreviewLeg.keys(),
      ...uploadTimelineLeg.keys(),
      ...uploadPreviewDone.keys(),
    ])
    const uploadRows = candidateUploadIds.size > 0
      ? await prisma.shareUploadFile.findMany({
          where: { id: { in: [...candidateUploadIds] }, project: projectVisibilityFilter },
          select: { id: true, fileName: true, projectId: true, project: { select: { title: true } } },
        })
      : []

    const uploadProjectMap = new Map<string, {
      projectId: string
      projectName: string
      pendingCount: number
      processingCount: number
      doneCount: number
      latestDoneAt: number
      activeFiles: Array<{ id: string; fileName: string; status: 'active' | 'queued' }>
    }>()
    for (const u of uploadRows) {
      const status = combineLegs(uploadPreviewLeg.get(u.id), uploadTimelineLeg.get(u.id), uploadPreviewDone.get(u.id))
      if (!status) continue
      let entry = uploadProjectMap.get(u.projectId)
      if (!entry) {
        entry = { projectId: u.projectId, projectName: u.project.title, pendingCount: 0, processingCount: 0, doneCount: 0, latestDoneAt: 0, activeFiles: [] }
        uploadProjectMap.set(u.projectId, entry)
      }
      if (status === 'active') { entry.processingCount++; entry.activeFiles.push({ id: u.id, fileName: u.fileName, status: 'active' }) }
      else if (status === 'queued') { entry.pendingCount++; entry.activeFiles.push({ id: u.id, fileName: u.fileName, status: 'queued' }) }
      else { entry.doneCount++; entry.latestDoneAt = Math.max(entry.latestDoneAt, uploadPreviewDone.get(u.id) ?? 0) }
    }

    // An uploads area can hold 100+ files — cap sub-items, keep true counts.
    const UPLOAD_SUBITEM_CAP = 8
    const uploadsJobs = {
      active: [...uploadProjectMap.values()]
        .filter((e) => e.pendingCount + e.processingCount > 0)
        .map((e) => {
          const sorted = e.activeFiles.sort(
            (a, b) => (a.status === b.status ? a.fileName.localeCompare(b.fileName) : a.status === 'active' ? -1 : 1),
          )
          return {
            projectId: e.projectId,
            projectName: e.projectName,
            pendingCount: e.pendingCount,
            processingCount: e.processingCount,
            doneCount: e.doneCount,
            totalCount: e.pendingCount + e.processingCount,
            assets: sorted.slice(0, UPLOAD_SUBITEM_CAP).map((f) => ({
              id: f.id, fileName: f.fileName, videoName: '', versionLabel: null,
              status: f.status === 'active' ? 'PROCESSING' as const : 'PENDING' as const,
            })),
          }
        }),
      completed: [...uploadProjectMap.values()]
        .filter((e) => e.pendingCount + e.processingCount === 0 && e.doneCount > 0)
        .map((e) => ({
          id: e.projectId,
          type: 'videoAssetPreview' as const,
          label: `${e.doneCount} upload${e.doneCount !== 1 ? 's' : ''}`,
          sublabel: e.projectName,
          projectName: e.projectName,
          projectId: e.projectId,
          completedAt: e.latestDoneAt || Date.now(),
        })),
    }

    const recentCompletionCutoff = new Date(Date.now() - 30 * 60 * 1000)

    // -----------------------------------------------------------------------
    // Accurate "recently finished" detection for video processing.
    //
    // Inferring completion from Video.updatedAt is unreliable: ANY mutation
    // (rename, approval toggle, notes edit, allowApproval) bumps updatedAt, so a
    // long-finished READY video would resurface as a phantom "Processing
    // complete" for 30 minutes after an unrelated edit. Instead, use the
    // video-processing queue's completed set as the authoritative signal — a
    // completed BullMQ job only exists for a real processing run. Completed jobs
    // are retained for 1h (see queue.ts), comfortably longer than the 30-min UI
    // window, and carry finishedOn for an accurate completion time.
    // -----------------------------------------------------------------------
    // The same reasoning applies to failures: a video's status stays ERROR until
    // it is reprocessed, so `status:ERROR + updatedAt` would resurface a stale
    // failure after any edit. The queue's failed set (retained 24h) carries the
    // real finishedOn of the last failed run.
    const recentlyCompletedVideoFinishedAt = new Map<string, number>()
    const recentlyFailedVideoFinishedAt = new Map<string, number>()
    const recordLatest = (map: Map<string, number>, videoId: unknown, finishedOn: number | undefined) => {
      if (typeof videoId !== 'string' || !finishedOn || finishedOn < recentCompletionCutoff.getTime()) return
      const existing = map.get(videoId)
      if (!existing || finishedOn > existing) map.set(videoId, finishedOn)
    }
    try {
      const videoQueue = getVideoQueue()
      const [completedVideoJobs, failedVideoJobs] = await Promise.all([
        videoQueue.getJobs(['completed'], 0, QUEUE_SCAN_CAP),
        videoQueue.getJobs(['failed'], 0, QUEUE_SCAN_CAP),
      ])
      for (const job of completedVideoJobs) recordLatest(recentlyCompletedVideoFinishedAt, job.data?.videoId, job.finishedOn)
      for (const job of failedVideoJobs) recordLatest(recentlyFailedVideoFinishedAt, job.data?.videoId, job.finishedOn)
    } catch (err) {
      console.error('[running-jobs] video-queue completion lookup failed:', err)
    }
    // A video whose transcode finished but whose assets are still generating is
    // still an active composite — don't also surface it as "complete" yet.
    const recentlyCompletedVideoIds = [...recentlyCompletedVideoFinishedAt.keys()].filter((id) => !compositeVideoIdSet.has(id))
    const recentlyFailedVideoIds = [...recentlyFailedVideoFinishedAt.keys()]

    // -----------------------------------------------------------------------
    // Run remaining queries in parallel.  Each promise has its own .catch()
    // so one failing builder doesn't break the whole response.
    // -----------------------------------------------------------------------
    const [
      completedProcessingVideos,
      erroredProcessingVideos,
      albumZipJobs,
      albumThumbnailJobs,
      folderRenameJobs,
      albumSocialJobs,
      subtitleJobs,
      systemFailedJobs,
    ] = await Promise.all([
      prisma.video.findMany({
        where: {
          status: 'READY', processingPhase: null, processingProgress: 100,
          // Authoritative completion signal — only videos with a recent completed
          // queue job, not anything merely updated recently (see above).
          id: { in: recentlyCompletedVideoIds },
          project: {
            status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
            ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId: authResult.id } } }),
          },
        },
        select: { id: true, name: true, version: true, versionLabel: true, projectId: true, updatedAt: true, project: { select: { title: true } } },
      }).catch((err) => { console.error('[running-jobs] completed-processing query failed:', err); return [] }),
      prisma.video.findMany({
        where: {
          status: 'ERROR',
          // Authoritative failure signal — only videos with a recent failed queue
          // job, not anything merely updated recently (see above).
          id: { in: recentlyFailedVideoIds },
          project: {
            status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
            ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId: authResult.id } } }),
          },
        },
        select: { id: true, name: true, version: true, versionLabel: true, projectId: true, updatedAt: true, project: { select: { title: true } } },
      }).catch((err) => { console.error('[running-jobs] errored-processing query failed:', err); return [] }),
      buildAlbumZipJobs({ isSystemAdmin, userId: authResult.id, allowedStatuses }).catch((err) => { console.error('[running-jobs] album-zip builder failed:', err); return { active: [], completed: [] } }),
      buildAlbumThumbnailJobs({ isSystemAdmin, userId: authResult.id, allowedStatuses }).catch((err) => { console.error('[running-jobs] album-thumbnail builder failed:', err); return { active: [], completed: [] } }),
      buildFolderRenameJobs({ isSystemAdmin, userId: authResult.id, allowedStatuses }).catch((err) => { console.error('[running-jobs] folder-rename builder failed:', err); return { active: [], completed: [] } }),
      buildAlbumSocialJobs({ isSystemAdmin, userId: authResult.id, allowedStatuses }).catch((err) => { console.error('[running-jobs] album-social builder failed:', err); return { active: [], completed: [] } }),
      buildSubtitleJobs({ isSystemAdmin, userId: authResult.id, allowedStatuses }).catch((err) => { console.error('[running-jobs] subtitle builder failed:', err); return { active: [], failed: [] } }),
      buildSystemFailedJobs(isSystemAdmin).catch((err) => { console.error('[running-jobs] system-failed builder failed:', err); return [] }),
    ])

    const completedProcessingJobs = completedProcessingVideos.map((video) => ({
      id: video.id,
      type: 'processing' as const,
      label: `${video.name} ${video.versionLabel || `v${video.version}`}`,
      sublabel: video.project.title,
      projectId: video.projectId,
      completedAt: recentlyCompletedVideoFinishedAt.get(video.id) ?? video.updatedAt.getTime(),
    }))

    const erroredProcessingJobs = erroredProcessingVideos.map((video) => ({
      id: video.id,
      type: 'processing' as const,
      label: `${video.name} ${video.versionLabel || `v${video.version}`}`,
      sublabel: video.project.title,
      projectId: video.projectId,
      completedAt: recentlyFailedVideoFinishedAt.get(video.id) ?? video.updatedAt.getTime(),
      error: true,
    }))

    const payload = {
      jobs,
      completedProcessingJobs,
      erroredProcessingJobs,
      albumZipJobs,
      albumThumbnailJobs,
      folderRenameJobs,
      // Legacy channel name — now carries the per-project UPLOADS wave (video
      // assets moved into their version's composite in `jobs`).
      videoAssetPreviewJobs: uploadsJobs,
      albumSocialJobs,
      subtitleJobs,
      systemFailedJobs,
    }

    const body = JSON.stringify(payload)
    try {
      await getRedis().set(responseCacheKey(authResult.id), body, 'EX', RESPONSE_CACHE_TTL_SECONDS)
    } catch {
      // best-effort cache
    }

    return new NextResponse(body, {
      headers: { 'content-type': 'application/json' },
    })
  } catch (err: any) {
    console.error('[running-jobs]', err)
    return NextResponse.json({ error: err?.message || 'Unknown error' }, { status: 500 })
  }
}

/**
 * POST /api/running-jobs
 *
 * Clears a queued running job from the UI and best-effort removes the
 * matching BullMQ job / DB record.
 */
export async function POST(request: NextRequest) {
  const authResult = await requireApiAuth(request)
  if (authResult instanceof Response) return authResult

  const rateLimitResult = await rateLimit(request, { windowMs: 10 * 1000, maxRequests: 20 }, 'running-jobs-clear')
  if (rateLimitResult) return rateLimitResult

  const body = await request.json().catch(() => ({}))
  const type = body?.type
  const id = typeof body?.id === 'string' ? body.id : ''

  if (!id || !['processing', 'albumZip', 'albumThumbnail', 'folderRename'].includes(type)) {
    return NextResponse.json({ error: 'Invalid running job target' }, { status: 400 })
  }

  // Visibility context — a user may only clear jobs for projects they can see.
  const isSystemAdmin = authResult.appRoleIsSystemAdmin === true
  const permissions = getUserPermissions(authResult)
  const allowedStatuses = permissions.projectVisibility?.statuses ?? []
  const projectVisibilityFilter = {
    status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
    ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId: authResult.id } } }),
  }
  // System admins always pass; others must have the project in their visible set.
  const canSeeProject = async (projectId: string | null | undefined): Promise<boolean> => {
    if (isSystemAdmin) return true
    if (!projectId) return false
    const match = await prisma.project.findFirst({
      where: { id: projectId, ...projectVisibilityFilter },
      select: { id: true },
    })
    return match !== null
  }
  const forbidden = () => NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  try {
    // Drop this user's cached GET response so the next poll reflects the clear
    // immediately instead of waiting out the cache TTL.
    await getRedis().del(responseCacheKey(authResult.id)).catch(() => {})

    if (type === 'processing') {
      const video = await prisma.video.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          projectId: true,
          hlsReady: true,
        },
      })

      if (!video) {
        return NextResponse.json({ error: 'Video not found' }, { status: 404 })
      }

      if (!(await canSeeProject(video.projectId))) {
        return forbidden()
      }

      // Clearable states: QUEUED (waiting to start) and a stalled PROCESSING row
      // (worker died mid-transcode, no backing queue job). A genuinely-running
      // PROCESSING video — one with an active BullMQ job — must not be cleared.
      if (video.status !== 'QUEUED' && video.status !== 'PROCESSING') {
        return NextResponse.json({ error: 'Only queued or stalled processing jobs can be cleared' }, { status: 409 })
      }

      const videoQueue = getVideoQueue()

      // Re-check the queue server-side (don't trust the client's stalled flag):
      // if a worker is actively processing this video, refuse — clearing would
      // race the live transcode. Such a job self-heals via BullMQ stalled
      // detection if its worker has in fact died.
      if (video.status === 'PROCESSING') {
        const activeJobs = await videoQueue.getJobs(['active'])
        const hasActiveJob = activeJobs.some((job) => job?.data?.videoId === id)
        if (hasActiveJob) {
          return NextResponse.json(
            { error: 'This video is still being processed by a worker. Wait for it to finish or fail.' },
            { status: 409 },
          )
        }
      }

      const queuedJobs = await videoQueue.getJobs(['waiting', 'prioritized', 'delayed'])
      let removedJobs = 0

      for (const job of queuedJobs) {
        if (job?.data?.videoId === id) {
          await job.remove().catch(() => {})
          removedJobs++
        }
      }

      // A stalled PROCESSING → ERROR: a half-finished transcode leaves incomplete
      // previews, so mark it failed (eligible for the Reprocess action) rather than
      // READY, which would present an unplayable video as good. A cleared QUEUED
      // video goes back to READY only when a playable rendition from an earlier run exists
      // (i.e. this was a queued reprocess); a fresh upload cleared before its
      // first transcode has nothing playable, so it lands ERROR too.
      let clearedStatus: 'READY' | 'ERROR' = 'ERROR'
      let clearedError: string | null =
        'Processing was interrupted (worker stopped) and cleared manually. Reprocess to retry.'
      if (video.status === 'QUEUED') {
        // Playback is the HLS bundle since direct-to-HLS, so `hlsReady` is what says an
        // earlier run left something playable. MP4 PREVIEW_* rows only survive on legacy
        // videos (they're reclaimed once HLS verifies), so they're a fallback, not the test.
        const hasPlayableRendition = video.hlsReady === true || (await prisma.storedFile.findFirst({
          where: {
            entityType: 'VIDEO',
            entityId: id,
            fileRole: { in: ['PREVIEW_480', 'PREVIEW_720', 'PREVIEW_1080'] },
          },
          select: { id: true },
        })) !== null
        if (hasPlayableRendition) {
          clearedStatus = 'READY'
          clearedError = null
        } else {
          clearedError = 'Cleared from the queue before processing. Reprocess to generate previews.'
        }
      }

      await prisma.video.update({
        where: { id },
        data: {
          status: clearedStatus,
          processingPhase: null,
          processingProgress: 0,
          processingError: clearedError,
        },
      })

      return NextResponse.json({ ok: true, type, id, removedJobs })
    }

    if (type === 'albumZip') {
      const [albumId, variant] = id.split(':') as [string, AlbumZipVariant | undefined]
      if (!albumId || (variant !== 'full' && variant !== 'social')) {
        return NextResponse.json({ error: 'Invalid album ZIP job id' }, { status: 400 })
      }

      const album = await prisma.album.findUnique({ where: { id: albumId }, select: { projectId: true } })
      if (!album) {
        return NextResponse.json({ error: 'Album not found' }, { status: 404 })
      }
      if (!(await canSeeProject(album.projectId))) {
        return forbidden()
      }

      const albumZipQueue = getAlbumPhotoZipQueue()
      const queueJobId = getAlbumZipJobId({ albumId, variant })
      const queueJob = await albumZipQueue.getJob(queueJobId)
      if (queueJob) {
        await queueJob.remove().catch(() => {})
      }

      return NextResponse.json({ ok: true, type, id, removedJobs: queueJob ? 1 : 0 })
    }

    if (type === 'albumThumbnail') {
      const albumThumbnailJob = await prisma.albumThumbnailJob.findUnique({
        where: { id },
        select: {
          id: true,
          albumId: true,
          projectId: true,
          status: true,
        },
      })

      if (!albumThumbnailJob) {
        return NextResponse.json({ error: 'Album thumbnail job not found' }, { status: 404 })
      }

      if (!(await canSeeProject(albumThumbnailJob.projectId))) {
        return forbidden()
      }

      if (albumThumbnailJob.status !== 'PENDING') {
        return NextResponse.json({ error: 'Only queued album thumbnail jobs can be cleared' }, { status: 409 })
      }

      const thumbnailQueue = getAlbumPhotoThumbnailQueue()
      const queueJob = await thumbnailQueue.getJob(getAlbumThumbnailQueueJobId(albumThumbnailJob.albumId))
      if (queueJob) {
        await queueJob.remove().catch(() => {})
      }

      await prisma.albumThumbnailJob.delete({ where: { id } })

      return NextResponse.json({ ok: true, type, id, removedJobs: queueJob ? 1 : 0 })
    }

    if (type === 'folderRename') {
      const folderRenameJob = await prisma.folderRenameJob.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          entityType: true,
          entityId: true,
        },
      })

      if (!folderRenameJob) {
        return NextResponse.json({ error: 'Folder rename job not found' }, { status: 404 })
      }

      // Only PROJECT renames map to a single project we can scope by id.
      // CLIENT (and any other) renames span projects — restrict those to system admins.
      if (folderRenameJob.entityType === 'PROJECT') {
        if (!(await canSeeProject(folderRenameJob.entityId))) {
          return forbidden()
        }
      } else if (!isSystemAdmin) {
        return forbidden()
      }

      if (folderRenameJob.status !== 'PENDING') {
        return NextResponse.json({ error: 'Only queued folder rename jobs can be cleared' }, { status: 409 })
      }

      const folderRenameQueue = getFolderRenameQueue()
      const queuedJobs = await folderRenameQueue.getJobs(['waiting', 'prioritized', 'delayed'])
      let removedJobs = 0

      for (const job of queuedJobs) {
        if (job?.data?.folderRenameJobId === id) {
          await job.remove().catch(() => {})
          removedJobs++
        }
      }

      await prisma.folderRenameJob.delete({ where: { id } })

      return NextResponse.json({ ok: true, type, id, removedJobs })
    }

    // Valid type string but no handler matched — should never happen.
    return NextResponse.json({ error: `Unhandled job type: ${type}` }, { status: 400 })
  } catch (err: any) {
    console.error('[running-jobs-clear]', err)
    return NextResponse.json({ error: err?.message || 'Unknown error' }, { status: 500 })
  }
}

// ---------------------------------------------------------------------------
// Shared visibility helpers
// ---------------------------------------------------------------------------

interface VisibilityContext {
  isSystemAdmin: boolean
  userId: string
  allowedStatuses: string[]
}

// Failed job-table rows (folder renames, album thumbnails) are worth keeping
// visible longer than the 30-min success window, but not forever — dismissal
// is per-browser localStorage, so an unbounded FAILED row haunts every other
// device indefinitely. Details live in the worker logs after this.
const FAILED_JOB_RETENTION_MS = 24 * 60 * 60 * 1000

/**
 * Reduce a candidate projectId list to the ids visible to this user, using the
 * same rules as the main queries (system admins see all, restricted by the
 * role's allowed project statuses; others additionally need assignment).
 * Needed for job tables that only carry a denormalized projectId, no relation.
 */
async function filterVisibleProjectIds(
  projectIds: Array<string | null | undefined>,
  { isSystemAdmin, userId, allowedStatuses }: VisibilityContext,
): Promise<Set<string>> {
  const unique = [...new Set(projectIds.filter((id): id is string => !!id))]
  if (unique.length === 0) return new Set()
  if (isSystemAdmin && allowedStatuses.length === 0) return new Set(unique)

  const visible = await prisma.project.findMany({
    where: {
      id: { in: unique },
      status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
      ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId } } }),
    },
    select: { id: true },
  })
  return new Set(visible.map((p) => p.id))
}

// ---------------------------------------------------------------------------
// Album ZIP generation jobs helper
// ---------------------------------------------------------------------------

async function buildAlbumZipJobs({
  isSystemAdmin,
  userId,
  allowedStatuses,
}: {
  isSystemAdmin: boolean
  userId: string
  allowedStatuses: string[]
}) {
  const cutoff = new Date(Date.now() - 30 * 60 * 1000)

  try {
    const albumZipQueue = getAlbumPhotoZipQueue()
    const [activeZipQueueJobs, waitingZipQueueJobs, completedZipQueueJobs] = await Promise.all([
      albumZipQueue.getJobs(['active'], 0, QUEUE_SCAN_CAP),
      albumZipQueue.getJobs(['waiting', 'prioritized', 'delayed'], 0, QUEUE_SCAN_CAP),
      albumZipQueue.getJobs(['completed'], 0, QUEUE_SCAN_CAP),
    ])

    // Map albumId:variant → status
    const albumZipJobMap = new Map<string, 'ACTIVE' | 'PENDING'>()
    const activeAlbumIds = new Set<string>()

    for (const qj of activeZipQueueJobs) {
      const { albumId, variant } = qj.data ?? {}
      if (albumId && variant) {
        albumZipJobMap.set(`${albumId}:${variant}`, 'ACTIVE')
        activeAlbumIds.add(albumId)
      }
    }
    for (const qj of waitingZipQueueJobs) {
      const { albumId, variant } = qj.data ?? {}
      if (albumId && variant) {
        const key = `${albumId}:${variant}`
        if (!albumZipJobMap.has(key)) {
          albumZipJobMap.set(key, 'PENDING')
          activeAlbumIds.add(albumId)
        }
      }
    }

    // Authoritative completion signal: a completed BullMQ zip job (retained 1h,
    // longer than the 30-min window) carries albumId+variant+finishedOn. This
    // replaces inferring completion from album.updatedAt, which bumps on any
    // album edit (rename, reorder, settings) and produced phantom "ZIP complete".
    const completedZipFinishedAt = new Map<string, number>() // `${albumId}:${variant}` → finishedOn
    const completedAlbumIds = new Set<string>()
    for (const qj of completedZipQueueJobs) {
      const { albumId, variant } = qj.data ?? {}
      const finishedOn = qj.finishedOn
      if (albumId && variant && finishedOn && finishedOn >= cutoff.getTime()) {
        const key = `${albumId}:${variant}`
        const existing = completedZipFinishedAt.get(key)
        if (!existing || finishedOn > existing) completedZipFinishedAt.set(key, finishedOn)
        completedAlbumIds.add(albumId)
      }
    }

    // Fetch album details for both active and recently-completed jobs in one query.
    const neededAlbumIds = new Set<string>([...activeAlbumIds, ...completedAlbumIds])
    let albums: Array<{ id: string; name: string; projectId: string; project: { title: string } }> = []
    if (neededAlbumIds.size > 0) {
      albums = await prisma.album.findMany({
        where: {
          id: { in: [...neededAlbumIds] },
          project: {
            status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
            ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId } } }),
          },
        },
        select: {
          id: true,
          name: true,
          projectId: true,
          project: { select: { title: true } },
        },
        orderBy: { createdAt: 'asc' },
      })
    }
    const albumById = new Map(albums.map((a) => [a.id, a] as const))

    const active: Array<{
      id: string
      albumId: string
      albumName: string
      projectId: string
      projectName: string
      variant: 'full' | 'social'
      status: 'PENDING' | 'ACTIVE'
    }> = []

    for (const album of albums) {
      for (const variant of ['full', 'social'] as const) {
        const status = albumZipJobMap.get(`${album.id}:${variant}`)
        if (status) {
          active.push({
            id: `${album.id}:${variant}`,
            albumId: album.id,
            albumName: album.name,
            projectId: album.projectId,
            projectName: album.project.title,
            variant,
            status,
          })
        }
      }
    }

    // Build completed entries straight from the completed queue jobs. The job
    // payload tells us the exact album+variant, so no StoredFile size probe or
    // updatedAt heuristic is needed. Skip variants still active (a fresh rebuild
    // in flight takes precedence over a prior completion).
    const activeAlbumVariantSet = new Set(active.map((j) => `${j.albumId}:${j.variant}`))

    const completed: Array<{
      id: string
      type: 'albumZip'
      label: string
      sublabel: string
      projectId: string
      completedAt: number
    }> = []

    for (const [key, finishedOn] of completedZipFinishedAt) {
      if (activeAlbumVariantSet.has(key)) continue
      const [albumId, variant] = key.split(':') as [string, 'full' | 'social']
      const album = albumById.get(albumId)
      if (!album) continue // not visible to this user, or deleted
      const variantLabel = variant === 'full' ? 'Full Res ZIP' : 'Social Sized ZIP'
      completed.push({
        id: key,
        type: 'albumZip',
        label: album.name,
        sublabel: `${album.project.title} · ${variantLabel} complete`,
        projectId: album.projectId,
        completedAt: finishedOn,
      })
    }

    return { active, completed }
  } catch {
    return { active: [], completed: [] }
  }
}

async function buildAlbumThumbnailJobs(visibility: VisibilityContext) {
  const cutoff = new Date(Date.now() - 30 * 60 * 1000)
  const failedCutoff = new Date(Date.now() - FAILED_JOB_RETENTION_MS)
  const now = Date.now()

  const [rawActiveJobs, rawCompletedJobs, rawFailedJobs] = await Promise.all([
    prisma.albumThumbnailJob.findMany({
      where: { status: { in: ['PENDING', 'IN_PROGRESS'] } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.albumThumbnailJob.findMany({
      where: { status: 'COMPLETED', completedAt: { gte: cutoff } },
      orderBy: { completedAt: 'desc' },
    }),
    prisma.albumThumbnailJob.findMany({
      where: {
        status: 'FAILED',
        OR: [
          { completedAt: { gte: failedCutoff } },
          { completedAt: null, updatedAt: { gte: failedCutoff } },
        ],
      },
      orderBy: { completedAt: 'desc' },
      take: 50,
    }),
  ])

  // The job table only carries a denormalized projectId — apply the same
  // project visibility the rest of the endpoint enforces.
  const visibleProjectIds = await filterVisibleProjectIds(
    [...rawActiveJobs, ...rawCompletedJobs, ...rawFailedJobs].map((j) => j.projectId),
    visibility,
  )
  const activeJobs = rawActiveJobs.filter((j) => visibleProjectIds.has(j.projectId))
  const completedJobs = rawCompletedJobs.filter((j) => visibleProjectIds.has(j.projectId))
  const failedJobs = rawFailedJobs.filter((j) => visibleProjectIds.has(j.projectId))

  const queueStatusByAlbumId = new Map<string, 'PENDING' | 'IN_PROGRESS'>()
  const queueDbJobIds = new Set<string>()
  let queueStateLoaded = false

  try {
    const thumbnailQueue = getAlbumPhotoThumbnailQueue()
    const [activeQueueJobs, waitingQueueJobs] = await Promise.all([
      thumbnailQueue.getJobs(['active'], 0, QUEUE_SCAN_CAP),
      thumbnailQueue.getJobs(['waiting', 'prioritized', 'delayed'], 0, QUEUE_SCAN_CAP),
    ])

    const queueIdPrefix = 'album-photo-thumbnail-'

    for (const qj of activeQueueJobs) {
      const queuedDbJobId = qj.data?.albumThumbnailJobId
      if (queuedDbJobId) queueDbJobIds.add(String(queuedDbJobId))

      const qid = String(qj.id ?? '')
      if (qid.startsWith(queueIdPrefix)) {
        queueStatusByAlbumId.set(qid.slice(queueIdPrefix.length), 'IN_PROGRESS')
      }
    }

    for (const qj of waitingQueueJobs) {
      const queuedDbJobId = qj.data?.albumThumbnailJobId
      if (queuedDbJobId) queueDbJobIds.add(String(queuedDbJobId))

      const qid = String(qj.id ?? '')
      if (qid.startsWith(queueIdPrefix)) {
        const albumId = qid.slice(queueIdPrefix.length)
        if (!queueStatusByAlbumId.has(albumId)) {
          queueStatusByAlbumId.set(albumId, 'PENDING')
        }
      }
    }

    queueStateLoaded = true
  } catch {
    // Queue may be unavailable — fall back to DB statuses only.
  }

  const active = activeJobs
    .filter((job) => {
      if (!queueStateLoaded) return true

      // Keep jobs explicitly represented in the queue (album-level id or db job id).
      if (queueStatusByAlbumId.has(job.albumId) || queueDbJobIds.has(job.id)) {
        return true
      }

      // If a worker just transitioned state, allow a short grace window.
      return now - job.updatedAt.getTime() < 90_000
    })
    .map((job) => {
      const queueStatus = queueStatusByAlbumId.get(job.albumId)
      return {
        id: job.id,
        albumId: job.albumId,
        albumName: job.albumName,
        projectId: job.projectId,
        projectName: job.projectName,
        status: queueStatus ?? job.status,
        totalPhotos: job.totalPhotos,
        processedPhotos: job.processedPhotos,
        totalBytes: job.totalBytes.toString(),
        processedBytes: job.processedBytes.toString(),
      }
    })

  const latestCompletedByAlbum = new Map<string, {
    id: string
    type: 'albumThumbnail'
    label: string
    sublabel: string
    projectId: string
    completedAt: number
    error?: true
  }>()

  const completedEntries: Array<{
    albumId: string
    id: string
    type: 'albumThumbnail'
    label: string
    sublabel: string
    projectId: string
    completedAt: number
    error?: true
  }> = [
    ...completedJobs.map((job) => ({
      albumId: job.albumId,
      id: job.id,
      type: 'albumThumbnail' as const,
      label: job.albumName,
      sublabel: `${job.projectName} · Album thumbnails complete`,
      projectId: job.projectId,
      completedAt: (job.completedAt ?? job.updatedAt).getTime(),
    })),
    ...failedJobs.map((job) => ({
      albumId: job.albumId,
      id: job.id,
      type: 'albumThumbnail' as const,
      label: job.albumName,
      sublabel: `${job.projectName} · Album thumbnails failed`,
      projectId: job.projectId,
      completedAt: (job.completedAt ?? job.updatedAt).getTime(),
      error: true as const,
    })),
  ]

  for (const entry of completedEntries) {
    const existing = latestCompletedByAlbum.get(entry.albumId)
    if (!existing || entry.completedAt > existing.completedAt) {
      latestCompletedByAlbum.set(entry.albumId, {
        id: entry.id,
        type: entry.type,
        label: entry.label,
        sublabel: entry.sublabel,
        projectId: entry.projectId,
        completedAt: entry.completedAt,
        error: entry.error,
      })
    }
  }

  const completed = [...latestCompletedByAlbum.values()]

  return { active, completed }
}

// ---------------------------------------------------------------------------
// Folder rename jobs helper
// ---------------------------------------------------------------------------

async function buildFolderRenameJobs(visibility: VisibilityContext) {
  const cutoff = new Date(Date.now() - 30 * 60 * 1000)
  const failedCutoff = new Date(Date.now() - FAILED_JOB_RETENTION_MS)

  const [rawActiveJobs, rawCompletedJobs, rawFailedJobs] = await Promise.all([
    // Active: PENDING or IN_PROGRESS
    prisma.folderRenameJob.findMany({
      where: { status: { in: ['PENDING', 'IN_PROGRESS'] } },
      orderBy: { createdAt: 'asc' },
    }),
    // Recently completed (within 30 min)
    prisma.folderRenameJob.findMany({
      where: { status: 'COMPLETED', completedAt: { gte: cutoff } },
      orderBy: { completedAt: 'desc' },
    }),
    // Failed within the retention window (dismissal is per-browser only, so
    // time-bound these rather than persisting forever); capped to bound payload
    prisma.folderRenameJob.findMany({
      where: {
        status: 'FAILED',
        OR: [
          { completedAt: { gte: failedCutoff } },
          { completedAt: null, updatedAt: { gte: failedCutoff } },
        ],
      },
      orderBy: { completedAt: 'desc' },
      take: 50,
    }),
  ])

  // PROJECT renames are scoped to the projects this user can see; renames of
  // other entity types (CLIENT, etc.) span projects, so only system admins see
  // them — mirrors the clear (POST) authorization above.
  const allJobs = [...rawActiveJobs, ...rawCompletedJobs, ...rawFailedJobs]
  const visibleProjectIds = await filterVisibleProjectIds(
    allJobs.filter((j) => j.entityType === 'PROJECT').map((j) => j.entityId),
    visibility,
  )
  const canSee = (j: { entityType: string; entityId: string }) =>
    j.entityType === 'PROJECT' ? visibleProjectIds.has(j.entityId) : visibility.isSystemAdmin
  const activeJobs = rawActiveJobs.filter(canSee)
  const completedJobs = rawCompletedJobs.filter(canSee)
  const failedJobs = rawFailedJobs.filter(canSee)

  const active = activeJobs.map((j) => ({
    id: j.id,
    entityType: j.entityType,
    entityId: j.entityId,
    entityName: j.entityName,
    status: j.status,
    totalObjects: j.totalObjects,
    copiedObjects: j.copiedObjects,
    totalBytes: j.totalBytes.toString(),
    copiedBytes: j.copiedBytes.toString(),
  }))

  const completed = [
    ...completedJobs.map((j) => ({
      id: j.id,
      type: 'folderRename' as const,
      label: j.entityName,
      sublabel: j.entityType === 'PROJECT' ? 'Project rename complete'
        : j.entityType === 'CLIENT' ? 'Client rename complete'
        : j.entityType === 'VIDEO_GROUP' ? 'Video rename complete'
        : j.entityType === 'VIDEO_VERSION' ? 'Video version rename complete'
        : 'Album rename complete',
      projectId: j.entityType === 'PROJECT' ? j.entityId : '',
      completedAt: (j.completedAt ?? j.updatedAt).getTime(),
    })),
    ...failedJobs.map((j) => ({
      id: j.id,
      type: 'folderRename' as const,
      label: j.entityName,
      sublabel: j.entityType === 'PROJECT' ? 'Project rename failed'
        : j.entityType === 'CLIENT' ? 'Client rename failed'
        : j.entityType === 'VIDEO_GROUP' ? 'Video rename failed'
        : j.entityType === 'VIDEO_VERSION' ? 'Video version rename failed'
        : 'Album rename failed',
      projectId: j.entityType === 'PROJECT' ? j.entityId : '',
      completedAt: (j.completedAt ?? j.updatedAt).getTime(),
      error: true,
    })),
  ]

  return { active, completed }
}

// ---------------------------------------------------------------------------
// System queue failures helper
// ---------------------------------------------------------------------------

/**
 * Failure-only surfacing for the queues with no dedicated Running Jobs UI
 * (file validation + email jobs finish in sub-seconds, so active progress is
 * pointless — but their failures were previously completely silent). Reads
 * each queue's failed set (retained 24h) and reports entries to system admins
 * in the Maintenance bucket; the payloads carry no project scoping.
 */
async function buildSystemFailedJobs(isSystemAdmin: boolean) {
  if (!isSystemAdmin) return []

  const cutoff = Date.now() - FAILED_JOB_RETENTION_MS
  const sources = [
    { slug: 'asset-processing', label: 'Asset processing', queue: getAssetQueue() },
    { slug: 'client-file', label: 'Client file processing', queue: getClientFileQueue() },
    { slug: 'user-file', label: 'User file processing', queue: getUserFileQueue() },
    { slug: 'project-file', label: 'Project file processing', queue: getProjectFileQueue() },
    { slug: 'project-email', label: 'Project email ingest', queue: getProjectEmailQueue() },
    { slug: 'password-email', label: 'Password email delivery', queue: getPasswordEmailQueue() },
  ] as const

  const results = await Promise.all(
    sources.map(async (source) => {
      try {
        const failed = await source.queue.getJobs(['failed'], 0, QUEUE_SCAN_CAP)
        return failed
          .filter((job) => job.finishedOn && job.finishedOn >= cutoff)
          .map((job) => ({
            id: `${source.slug}:${job.id}`,
            type: 'system' as const,
            label: source.label,
            sublabel: (job.failedReason || 'Job failed').slice(0, 140),
            projectId: '',
            completedAt: job.finishedOn as number,
            error: true as const,
          }))
      } catch {
        return []
      }
    }),
  )

  return results.flat().sort((a, b) => b.completedAt - a.completedAt)
}

// -----------------------------------------------------------------------
// Album Photo Social Derivative jobs helper
// -----------------------------------------------------------------------

async function buildAlbumSocialJobs({
  isSystemAdmin,
  userId,
  allowedStatuses,
}: {
  isSystemAdmin: boolean
  userId: string
  allowedStatuses: string[]
}) {
  try {
    const cutoff = new Date(Date.now() - 30 * 60 * 1000)

    const [activePhotos, recentlyReady] = await Promise.all([
      prisma.albumPhoto.findMany({
        where: {
          socialStatus: { in: ['PENDING', 'PROCESSING'] as any },
          album: {
            project: {
              status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
              ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId } } }),
            },
          },
        },
        select: {
          albumId: true,
          socialStatus: true,
          album: {
            select: {
              name: true,
              projectId: true,
              project: { select: { title: true } },
            },
          },
        },
      }),
      prisma.albumPhoto.findMany({
        where: {
          socialStatus: 'READY',
          socialGeneratedAt: { gte: cutoff },
          album: {
            project: {
              status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
              ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId } } }),
            },
          },
        },
        select: {
          id: true,
          albumId: true,
          socialGeneratedAt: true,
          album: {
            select: {
              name: true,
              projectId: true,
              project: { select: { title: true } },
            },
          },
        },
        orderBy: { socialGeneratedAt: 'desc' },
      }),
    ])

    const albumMap = new Map<string, {
      albumId: string
      albumName: string
      projectId: string
      projectName: string
      pendingCount: number
      processingCount: number
    }>()

    for (const photo of activePhotos) {
      const albumId = photo.albumId
      if (!albumMap.has(albumId)) {
        albumMap.set(albumId, {
          albumId,
          albumName: photo.album.name,
          projectId: photo.album.projectId,
          projectName: photo.album.project.title,
          pendingCount: 0,
          processingCount: 0,
        })
      }
      const entry = albumMap.get(albumId)!
      if (String(photo.socialStatus) === 'PENDING') entry.pendingCount++
      else entry.processingCount++
    }

    const active = [...albumMap.values()].map((e) => ({
      ...e,
      totalCount: e.pendingCount + e.processingCount,
    }))

    const completed = recentlyReady.map((photo) => ({
      id: photo.id,
      type: 'albumSocial' as const,
      label: photo.album.name,
      sublabel: `${photo.album.project.title} · Social copies complete`,
      projectId: photo.album.projectId,
      completedAt: (photo.socialGeneratedAt ?? new Date()).getTime(),
    }))

    return { active, completed }
  } catch {
    return { active: [], completed: [] }
  }
}

// -----------------------------------------------------------------------
// Subtitle/waveform (transcription) jobs helper
// -----------------------------------------------------------------------

/**
 * Surfaces the `transcription` queue — the background step that generates
 * subtitles + the audio waveform for a video version after its transcode
 * finishes (invisible otherwise, since the transcode composite is long gone by
 * then). Reports active/queued work per project and, separately, recent
 * FAILURES (which would otherwise be completely silent — the processor marks
 * Video.transcriptionStatus='FAILED' then rethrows into the failed set). No
 * success entries: a quietly-finished transcription needs no announcement.
 * Only the `video-subtitles` job kind is surfaced (dictation / whisper-test
 * share the queue but aren't video work).
 */
async function buildSubtitleJobs({
  isSystemAdmin,
  userId,
  allowedStatuses,
}: {
  isSystemAdmin: boolean
  userId: string
  allowedStatuses: string[]
}) {
  try {
    const failedCutoff = Date.now() - FAILED_JOB_RETENTION_MS
    const queue = getTranscriptionQueue()
    const [activeJobs, waitingJobs, failedJobs] = await Promise.all([
      queue.getJobs(['active'], 0, QUEUE_SCAN_CAP),
      queue.getJobs(['waiting', 'prioritized', 'delayed'], 0, QUEUE_SCAN_CAP),
      queue.getJobs(['failed'], 0, QUEUE_SCAN_CAP),
    ])

    const isVideoSubtitles = (data: unknown): data is { kind: 'video-subtitles'; videoId: string } =>
      !!data && (data as { kind?: string }).kind === 'video-subtitles' && typeof (data as { videoId?: unknown }).videoId === 'string'

    const statusByVideo = new Map<string, 'active' | 'queued'>()
    for (const j of activeJobs) if (isVideoSubtitles(j.data)) statusByVideo.set(j.data.videoId, 'active')
    for (const j of waitingJobs) if (isVideoSubtitles(j.data) && !statusByVideo.has(j.data.videoId)) statusByVideo.set(j.data.videoId, 'queued')

    // Recent failures — but not if the video is currently retrying (active/queued).
    const failedAtByVideo = new Map<string, number>()
    for (const j of failedJobs) {
      if (!isVideoSubtitles(j.data)) continue
      const finishedOn = j.finishedOn
      if (!finishedOn || finishedOn < failedCutoff) continue
      if (statusByVideo.has(j.data.videoId)) continue
      const prev = failedAtByVideo.get(j.data.videoId)
      if (!prev || finishedOn > prev) failedAtByVideo.set(j.data.videoId, finishedOn)
    }

    const videoIds = new Set<string>([...statusByVideo.keys(), ...failedAtByVideo.keys()])
    if (videoIds.size === 0) return { active: [], failed: [] }

    const videos = await prisma.video.findMany({
      where: {
        id: { in: [...videoIds] },
        project: {
          status: allowedStatuses.length > 0 ? { in: allowedStatuses as any } : undefined,
          ...(isSystemAdmin ? {} : { assignedUsers: { some: { userId } } }),
        },
      },
      select: { id: true, name: true, version: true, versionLabel: true, projectId: true, project: { select: { title: true } } },
    })

    const active: Array<{
      id: string
      videoName: string
      versionLabel: string | null
      projectId: string
      projectName: string
      status: 'active' | 'queued'
    }> = []
    const failed: Array<{
      id: string
      type: 'subtitle'
      label: string
      sublabel: string
      projectName: string
      projectId: string
      completedAt: number
      error: true
    }> = []

    for (const v of videos) {
      const versionLabel = v.versionLabel || `v${v.version}`
      const st = statusByVideo.get(v.id)
      if (st) {
        active.push({ id: v.id, videoName: v.name, versionLabel, projectId: v.projectId, projectName: v.project.title, status: st })
      } else {
        const finishedOn = failedAtByVideo.get(v.id)
        if (finishedOn) {
          failed.push({
            id: v.id,
            type: 'subtitle',
            label: `${v.name} ${versionLabel}`,
            sublabel: `${v.project.title} · Subtitles failed`,
            projectName: v.project.title,
            projectId: v.projectId,
            completedAt: finishedOn,
            error: true,
          })
        }
      }
    }

    return { active, failed }
  } catch {
    return { active: [], failed: [] }
  }
}
