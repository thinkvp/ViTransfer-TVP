export type DownloadableFileType = 'video' | 'asset' | 'album-zip' | 'album-photo' | 'upload-file'

export interface DownloadableFile {
  type: DownloadableFileType
  fileName: string
  /** Optional file size in bytes. */
  fileSizeBytes?: number | string
  /** Optional media duration in seconds (videos). */
  durationSeconds?: number
  /** Version label for video files (e.g. "v1", "v2"). */
  versionLabel?: string
  /** Approval status for video versions. */
  isApproved?: boolean
  /** Whether approval is enabled for this video version. */
  allowApproval?: boolean
  /** Admin "Guest sharing" switch for this version (false = no Share button). */
  allowGuestLink?: boolean
  /** Whether the client requested the next version of this video version ("Reviewed"). */
  isRevisionRequested?: boolean
  /** ISO timestamps for video versions: uploaded, approved, next version requested. */
  createdAt?: string
  approvedAt?: string
  revisionRequestedAt?: string
  /** Active client feedback deadline (YYYY-MM-DD) — only set while it still applies. */
  feedbackDueDate?: string
  feedbackDueExtended?: boolean
  /** Pixel dimensions (video versions and video/image assets). */
  width?: number
  height?: number
  /** Source codec for video versions (e.g. "h264"). */
  codec?: string
  /** Client-facing version notes (Video.videoNotes). */
  notes?: string
  /** Video versions: client-visible comments on this version (Request Next Version needs one). */
  feedbackCount?: number
  /** Set for type 'video' and 'asset' */
  videoId?: string
  /** Set for type 'asset' */
  assetId?: string
  /** Set for type 'album-zip' */
  albumId?: string
  /** Set for type 'album-photo' */
  photoId?: string
  /** Set for type 'upload-file' */
  uploadFileId?: string
  /** Set for type 'upload-file' */
  uploadFolderPath?: string
  /** Target sub-folder path within an FSA bulk download directory (set at download time). */
  downloadFolderPath?: string
  /** Set for type 'album-zip' */
  variant?: 'full' | 'social'
  /** Optional tokenized preview URL (e.g. album photo thumbnail). */
  thumbnailUrl?: string
  /** Optional tokenized preview URL (e.g. album photo social-size preview). */
  previewUrl?: string
  /** Preview generation lifecycle status for upload files. */
  previewStatus?: string
  /**
   * For type 'asset' video files: whether a playable preview (PREVIEW_MP4) still
   * exists. False when the playback preview was purged (e.g. project closed) while
   * the still image is kept — the lightbox should then show the image, not a player.
   */
  playbackPreviewAvailable?: boolean
  /** Optional tokenized direct download URL. */
  downloadUrl?: string
  /** Whether this video has timeline hover previews (sprite sheets + VTT). */
  hasTimelinePreviews?: boolean
  /** Tokenized URL to the timeline VTT index file. */
  timelineVttUrl?: string
  /** Tokenized base URL for timeline sprite images (append sprite filename). */
  timelineSpriteBaseUrl?: string
  /**
   * S3 mode: sprite filename → presigned direct-to-bucket URL. Preferred over
   * timelineSpriteBaseUrl, which stays the fallback for any name not in the map.
   */
  timelineSpriteUrls?: Record<string, string>
}

export interface DownloadableGroup {
  name: string
  groupType: 'video' | 'album' | 'uploads'
  /** For video groups: the approved version's original file. Undefined for album groups. */
  mainFile?: DownloadableFile
  /** For video groups: the approved version's assets (shown indented). For album groups: the zip files. */
  subFiles: DownloadableFile[]
  /** Album groups: the studio's album notes and when the album was created (ISO). */
  notes?: string
  createdAt?: string
}

export interface DownloadableFilesResult {
  groups: DownloadableGroup[]
  hasApprovableVideos: boolean
}
