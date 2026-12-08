import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'

// #region Types & Constants

const DEFAULT_STORAGE = path.resolve(process.env.MEDIA_STORAGE_DIR || './media-output')
const YTDLP_BIN = process.env.YTDLP_BIN || 'yt-dlp'
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg'
const FFMPEG_THREADS = String(Math.max(1, Number(process.env.FFMPEG_THREADS || 1)))
const MEDIA_TTL_HOURS = Math.max(1, Number(process.env.MEDIA_TTL_HOURS || 24))
const ZOMBIE_TIMEOUT_MS = 15 * 60 * 1000

export const videoEvents = new EventEmitter()
videoEvents.setMaxListeners(100)

// #endregion

// #region Base Helpers

/**
 * Lấy đường dẫn thư mục lưu trữ media hợp lệ và đảm bảo tồn tại.
 * @param {string} userId Mã người dùng.
 * @returns {Promise<{ baseDir: string, userDir: string }>} Đường dẫn đã resolve.
 */
export async function ensureUserMediaDir(userId) {
  const baseDir = path.resolve(process.env.MEDIA_STORAGE_DIR || DEFAULT_STORAGE)
  const userDir = path.resolve(baseDir, userId)
  if (!userDir.startsWith(baseDir + path.sep)) throw new Error('Invalid user media path')
  await mkdir(userDir, { recursive: true })
  return { baseDir, userDir }
}

/**
 * Kiểm tra đường dẫn file đầu ra nằm an toàn trong thư mục media của hệ thống.
 * @param {string} filePath Đường dẫn cần kiểm tra.
 * @returns {boolean} True nếu an toàn.
 */
export function isSafeMediaPath(filePath) {
  if (!filePath) return false
  const baseDir = path.resolve(process.env.MEDIA_STORAGE_DIR || DEFAULT_STORAGE)
  const resolved = path.resolve(filePath)
  return resolved.startsWith(baseDir + path.sep)
}

/**
 * Chuyển hàng DB video_jobs sang DTO chuẩn và phát sự kiện SSE.
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} VideoJob DTO.
 */
export function mapVideoJobRow(row) {
  const options = typeof row.options === 'string' ? JSON.parse(row.options) : (row.options || {})
  const outputMeta = typeof row.output_meta === 'string' ? JSON.parse(row.output_meta) : (row.output_meta || {})
  return {
    id: row.id,
    userId: row.user_id,
    contentItemId: row.content_item_id || null,
    presetId: row.preset_id || null,
    sourceUrl: row.source_url,
    options,
    status: row.status,
    progress: Number(row.progress || 0),
    attempts: Number(row.attempts || 0),
    maxAttempts: Number(row.max_attempts || 2),
    hasOutput: Boolean(row.output_path) && row.status === 'done',
    outputMeta,
    errorMessage: row.error_message || '',
    expiresAt: row.expires_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Xây dựng danh sách tham số ffmpeg tối ưu RAM cho VPS 1-2GB.
 * Dùng -c copy khi không cần re-encode; chỉ re-encode với -threads 1 -preset veryfast khi crop 9:16, đổi tốc độ hoặc chèn chữ.
 * @param {string} inputPath Đường dẫn file tải về.
 * @param {string} outputPath Đường dẫn file xuất.
 * @param {object} options Tùy chọn xử lý video.
 * @returns {string[]} Mảng tham số CLI cho ffmpeg.
 */
export function buildFfmpegArgs(inputPath, outputPath, options = {}) {
  const args = ['-y']
  if (typeof options.trimStart === 'number' && options.trimStart > 0) args.push('-ss', String(options.trimStart))
  args.push('-i', inputPath)
  if (typeof options.trimEnd === 'number' && options.trimEnd > 0) args.push('-to', String(options.trimEnd))

  const needsFilter = options.aspectRatio === '9:16' || options.aspectRatio === '16:9' || (options.speed && options.speed !== 1)
  if (options.muteOriginal) args.push('-an')

  if (!needsFilter && !options.muteOriginal) {
    args.push('-c', 'copy', '-movflags', '+faststart', outputPath)
    return args
  }

  const vf = []
  if (options.aspectRatio === '9:16') vf.push('crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=1080:1920:force_original_aspect_ratio=decrease')
  if (options.aspectRatio === '16:9') vf.push('crop=iw:iw*9/16:0:(ih-iw*9/16)/2,scale=1920:1080:force_original_aspect_ratio=decrease')
  if (options.speed && options.speed !== 1) vf.push(`setpts=${(1 / options.speed).toFixed(2)}*PTS`)

  if (vf.length) args.push('-vf', vf.join(','))
  args.push('-threads', FFMPEG_THREADS, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23')
  if (!options.muteOriginal) args.push('-c:a', 'aac', '-b:a', '128k')
  args.push('-movflags', '+faststart', outputPath)
  return args
}

/**
 * Chạy tiến trình con (yt-dlp / ffmpeg) với độ ưu tiên CPU thấp (nice +10 trên Linux).
 * @param {string} bin Tên hoặc đường dẫn binary.
 * @param {string[]} args Tham số dòng lệnh.
 * @param {(line: string) => void} [onLine] Callback mỗi dòng stdout/stderr.
 * @returns {Promise<void>}
 */
function runProcess(bin, args, onLine) {
  return new Promise((resolve, reject) => {
    const isLinux = process.platform === 'linux'
    const cmd = isLinux ? 'nice' : bin
    const cmdArgs = isLinux ? ['-n', '10', bin, ...args] : args
    const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
    const handleChunk = (chunk) => {
      if (!onLine) return
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) onLine(line)
      }
    }
    child.stdout.on('data', handleChunk)
    child.stderr.on('data', handleChunk)
    child.on('error', (err) => reject(err))
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${path.basename(bin)} exited with code ${code}`))
    })
  })
}

// #endregion

// #region Worker Loop & Recovery

/**
 * Khởi tạo Worker xử lý hàng đợi video tuần tự (VIDEO_CONCURRENCY=1) cho VPS nhẹ.
 * @param {import('mysql2/promise').Pool} pool MySQL pool.
 * @returns {{ notify: () => void, stop: () => void }} Điều khiển worker.
 */
export function startVideoWorker(pool) {
  let active = false
  let stopped = false

  /**
   * Cập nhật trạng thái job trong MySQL và phát sự kiện SSE cho client.
   */
  async function updateJob(jobId, userId, fields) {
    const sets = []
    const params = []
    for (const [col, val] of Object.entries(fields)) {
      sets.push(`${col} = ?`)
      params.push(val)
    }
    params.push(jobId, userId)
    await pool.execute(`UPDATE video_jobs SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params)
    const [[row]] = await pool.query('SELECT * FROM video_jobs WHERE id = ? AND user_id = ?', [jobId, userId])
    if (row) videoEvents.emit('job', mapVideoJobRow(row))
  }

  /**
   * Phục hồi zombie job bị kẹt quá 15 phút và dọn các file thành phẩm hết hạn TTL.
   */
  async function maintainQueue() {
    const cutoff = new Date(Date.now() - ZOMBIE_TIMEOUT_MS)
    await pool.execute(
      `UPDATE video_jobs
       SET status = IF(attempts < max_attempts, 'queued', 'failed'),
           error_message = IF(attempts < max_attempts, '', 'Job bị gián đoạn quá thời gian xử lý.')
       WHERE status IN ('downloading', 'processing') AND updated_at < ?`,
      [cutoff],
    )
    const [expiredRows] = await pool.query(
      "SELECT id, user_id, output_path FROM video_jobs WHERE status = 'done' AND expires_at IS NOT NULL AND expires_at <= UTC_TIMESTAMP()",
    )
    for (const row of expiredRows) {
      if (isSafeMediaPath(row.output_path)) await rm(row.output_path, { force: true }).catch(() => {})
      await updateJob(row.id, row.user_id, { status: 'expired', output_path: '' })
    }
  }

  /**
   * Xử lý 1 video job từ đầu đến cuối (tải nguồn -> ffmpeg -> lưu metadata).
   */
  async function processOneJob() {
    if (active || stopped) return
    active = true
    const conn = await pool.getConnection()
    let job = null
    try {
      await conn.beginTransaction()
      const [rows] = await conn.query(
        "SELECT * FROM video_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED",
      )
      if (!rows.length) {
        await conn.commit()
        return
      }
      job = rows[0]
      await conn.execute(
        "UPDATE video_jobs SET status = 'downloading', progress = 5, attempts = attempts + 1, error_message = '' WHERE id = ?",
        [job.id],
      )
      await conn.commit()
    } catch (err) {
      await conn.rollback().catch(() => {})
      throw err
    } finally {
      conn.release()
    }

    const options = typeof job.options === 'string' ? JSON.parse(job.options) : (job.options || {})
    const { userDir } = await ensureUserMediaDir(job.user_id)
    const rawPath = path.join(userDir, `${job.id}.raw.mp4`)
    const outPath = path.join(userDir, `${job.id}.mp4`)

    try {
      await updateJob(job.id, job.user_id, { status: 'downloading', progress: 10 })
      await runProcess(YTDLP_BIN, [
        '--no-playlist',
        '--newline',
        '-f', 'bv*[height<=1080]+ba/b[height<=1080]',
        '--merge-output-format', 'mp4',
        '-o', rawPath,
        job.source_url,
      ], (line) => {
        const match = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/)
        if (match) {
          const pct = Math.min(55, 10 + Math.round(Number(match[1]) * 0.45))
          void updateJob(job.id, job.user_id, { progress: pct }).catch(() => {})
        }
      })

      await updateJob(job.id, job.user_id, { status: 'processing', progress: 65 })
      await runProcess(FFMPEG_BIN, buildFfmpegArgs(rawPath, outPath, options))
      await rm(rawPath, { force: true }).catch(() => {})

      const info = await stat(outPath)
      const expiresAt = new Date(Date.now() + MEDIA_TTL_HOURS * 3600 * 1000)
      await updateJob(job.id, job.user_id, {
        status: 'done',
        progress: 100,
        output_path: outPath,
        output_meta: JSON.stringify({ sizeBytes: info.size }),
        expires_at: expiresAt,
      })
    } catch (err) {
      await rm(rawPath, { force: true }).catch(() => {})
      await rm(outPath, { force: true }).catch(() => {})
      const canRetry = Number(job.attempts) + 1 < Number(job.max_attempts || 2)
      await updateJob(job.id, job.user_id, {
        status: canRetry ? 'queued' : 'failed',
        progress: 0,
        error_message: String(err?.message || 'Xử lý video thất bại.').slice(0, 950),
      })
    } finally {
      active = false
      if (!stopped) setImmediate(() => void tick())
    }
  }

  /**
   * Chu kỳ kiểm tra bảo trì hàng đợi và chạy job kế tiếp.
   */
  async function tick() {
    if (stopped || active) return
    try {
      await maintainQueue()
      await processOneJob()
    } catch {
      active = false
    }
  }

  const timer = setInterval(() => void tick(), 30_000)
  timer.unref?.()
  setImmediate(() => void tick())

  return {
    notify: () => { if (!stopped) setImmediate(() => void tick()) },
    stop: () => { stopped = true; clearInterval(timer) },
  }
}

// #endregion
