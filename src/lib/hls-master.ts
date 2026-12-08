import { deleteDirectory, downloadFile, uploadFile } from '@/lib/storage'

/**
 * Master-playlist helpers for a video's HLS bundle (`{hlsRoot}/master.m3u8` +
 * `{hlsRoot}/{label}/…`). Shared by the web app (dropping a deselected rendition in place)
 * and the worker (merging a newly encoded rendition into an existing bundle), so neither has
 * to re-encode renditions that are already correct.
 */

export type HlsPreviewResolution = '480p' | '720p' | '1080p'

/** Rendition folder name for a preview resolution ("720p" → "720"). */
export function resolutionToHlsLabel(resolution: string): string {
  return resolution === '1080p' ? '1080' : resolution === '480p' ? '480' : '720'
}

/** One `#EXT-X-STREAM-INF` entry: the tag line verbatim plus its rendition label. */
export type HlsMasterVariant = { inf: string; label: string }

/** Parse the variant entries out of a master playlist. Unrecognised URIs are skipped. */
export function parseHlsMasterVariants(master: string): HlsMasterVariant[] {
  const lines = master.split(/\r?\n/).map((l) => l.trim())
  const variants: HlsMasterVariant[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue
    const uri = lines[i + 1] || ''
    const match = uri.match(/^(\d+)\/index\.m3u8$/)
    if (match) variants.push({ inf: lines[i], label: match[1] })
    i++
  }
  return variants
}

export function buildHlsMaster(variants: HlsMasterVariant[]): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS']
  for (const v of variants) {
    lines.push(v.inf)
    lines.push(`${v.label}/index.m3u8`)
  }
  return lines.join('\n') + '\n'
}

export async function readStoredHlsMaster(hlsRoot: string): Promise<string | null> {
  try {
    const stream = await downloadFile(`${hlsRoot}/master.m3u8`)
    const chunks: Buffer[] = []
    for await (const chunk of stream as AsyncIterable<Buffer | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks).toString('utf-8')
  } catch {
    return null
  }
}

export async function writeStoredHlsMaster(hlsRoot: string, master: string): Promise<void> {
  const body = Buffer.from(master, 'utf-8')
  await uploadFile(`${hlsRoot}/master.m3u8`, body, body.length, 'application/vnd.apple.mpegurl')
}

/**
 * Drop renditions from a stored bundle without re-encoding anything: rewrite the master
 * without them, then delete their folders (master first, so a player never follows a
 * variant whose segments are already gone). The remaining renditions are untouched, which is
 * safe for ABR because each rendition is keyframe-aligned on its own.
 *
 * Refuses to empty the bundle — when every rendition would go, the bundle is left as it is
 * (still playable) and the encode for the newly selected resolution replaces it on merge.
 */
export async function pruneHlsRenditions(
  hlsRoot: string,
  removeLabels: string[],
): Promise<{ removed: string[]; remaining: number; skipped?: 'no-master' | 'would-empty' }> {
  const master = await readStoredHlsMaster(hlsRoot)
  if (master === null) return { removed: [], remaining: 0, skipped: 'no-master' }

  const variants = parseHlsMasterVariants(master)
  const removeSet = new Set(removeLabels)
  const kept = variants.filter((v) => !removeSet.has(v.label))
  const removed = variants.filter((v) => removeSet.has(v.label)).map((v) => v.label)

  if (removed.length === 0) return { removed: [], remaining: kept.length }
  if (kept.length === 0) return { removed: [], remaining: variants.length, skipped: 'would-empty' }

  await writeStoredHlsMaster(hlsRoot, buildHlsMaster(kept))
  await Promise.allSettled(removed.map((label) => deleteDirectory(`${hlsRoot}/${label}`)))
  return { removed, remaining: kept.length }
}
