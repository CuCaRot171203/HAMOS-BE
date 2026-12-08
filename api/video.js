import { Router, json } from 'express'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { guardWriteOrigin, requireSessionUser } from './security.js'
import { isSafeMediaPath, mapVideoJobRow, videoEvents } from './videoWorker.js'

// #region Types & Constants

const ASPECT_RATIOS = new Set(['original', '9:16', '16:9'])
const UUID_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const MAX_BATCH_URLS = 20

// #endregion

// #region Validation & Normalization

/**
 * Kiểm tra chuỗi có phải UUID v4 hợp lệ hay không.
 * @param {unknown} value Giá trị cần kiểm tra.
 * @returns {boolean} True nếu hợp lệ.
 */
function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

/**
 * Kiểm tra URL nguồn video hợp lệ (chỉ cho phép http/https).
 * @param {unknown} value Chuỗi URL.
 * @returns {string|null} URL đã trim hoặc null nếu không hợp lệ.
 */
export function parseVideoUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 1000) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

/**
 * Chuẩn hóa cấu hình xử lý video (aspectRatio, speed, muteOriginal, trim).
 * @param {unknown} raw Object options đầu vào.
 * @returns {object|null} Options sạch hoặc null nếu sai kiểu.
 */
export function parseVideoOptions(raw) {
  if (raw === undefined || raw === null) return { aspectRatio: '9:16', speed: 1, muteOriginal: false }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const aspectRatio = raw.aspectRatio === undefined ? '9:16' : (ASPECT_RATIOS.has(raw.aspectRatio) ? raw.aspectRatio : null)
  const speed = raw.speed === undefined ? 1 : (typeof raw.speed === 'number' && raw.speed >= 0.5 && raw.speed <= 2 ? raw.speed : null)
  const muteOriginal = raw.muteOriginal === undefined ? false : (typeof raw.muteOriginal === 'boolean' ? raw.muteOriginal : null)
  const trimStart = raw.trimStart === undefined || raw.trimStart === null ? 0 : (typeof raw.trimStart === 'number' && raw.trimStart >= 0 && raw.trimStart <= 3600 ? raw.trimStart : null)
  const trimEnd = raw.trimEnd === undefined || raw.trimEnd === null ? 0 : (typeof raw.trimEnd === 'number' && raw.trimEnd >= 0 && raw.trimEnd <= 3600 ? raw.trimEnd : null)
  if (!aspectRatio || speed === null || muteOriginal === null || trimStart === null || trimEnd === null) return null
  if (trimEnd > 0 && trimEnd <= trimStart) return null
  return { aspectRatio, speed, muteOriginal, trimStart, trimEnd }
}

/**
 * Kiểm tra và chuẩn hóa payload tạo batch video jobs.
 * @param {unknown} body Request body.
 * @returns {{ urls: string[], presetId: string|null, options: object }|null}
 */
export function parseBatchPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  if (!Array.isArray(body.urls) || body.urls.length === 0 || body.urls.length > MAX_BATCH_URLS) return null
  const urls = []
  for (const item of body.urls) {
    const clean = parseVideoUrl(item)
    if (!clean) return null
    urls.push(clean)
  }
  const presetId = body.presetId === undefined || body.presetId === '' || body.presetId === null ? null : body.presetId
  if (presetId !== null && !isUuid(presetId)) return null
  const options = parseVideoOptions(body.options)
  if (!options) return null
  return { urls, presetId, options }
}

/**
 * Kiểm tra và chuẩn hóa payload tạo/sửa Video Preset.
 * @param {unknown} body Request body.
 * @returns {{ name: string, options: object }|null}
 */
export function parsePresetPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 120) return null
  const options = parseVideoOptions(body.options)
  if (!options) return null
  return { name, options }
}

// #endregion

// #region Base Helpers

/**
 * Chuyển hàng DB video_presets sang DTO chuẩn.
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} Preset DTO.
 */
function mapPresetRow(row) {
  const options = typeof row.options === 'string' ? JSON.parse(row.options) : (row.options || {})
  return { id: row.id, name: row.name, options, createdAt: row.created_at }
}

/**
 * Trả về trạng thái cấu hình (đã cấu hình / chờ API key) cho các tích hợp ngoài, tuyệt đối không lộ key thật.
 * @returns {Array<object>} Danh sách slot tích hợp & API key.
 */
export function getIntegrationStatuses() {
  return [
    { key: 'YTDLP_BIN', label: 'yt-dlp (Kéo video đa nguồn)', category: 'local_tool', configured: Boolean((process.env.YTDLP_BIN || 'yt-dlp').trim()), envName: 'YTDLP_BIN', note: 'Bắt buộc cho tải video YouTube/TikTok/Reels.' },
    { key: 'FFMPEG_BIN', label: 'ffmpeg (Cắt ghép & 9:16)', category: 'local_tool', configured: Boolean((process.env.FFMPEG_BIN || 'ffmpeg').trim()), envName: 'FFMPEG_BIN', note: 'Bắt buộc cho render, crop và nén video.' },
    { key: 'OPENAI_API_KEY', label: 'OpenAI API (Whisper Sub & Script)', category: 'api_key', configured: Boolean((process.env.OPENAI_API_KEY || '').trim()), envName: 'OPENAI_API_KEY', note: 'Chờ cấu hình — dùng cho tạo phụ đề SRT & viết kịch bản tự động.' },
    { key: 'ELEVENLABS_API_KEY', label: 'ElevenLabs API (Giọng đọc AI)', category: 'api_key', configured: Boolean((process.env.ELEVENLABS_API_KEY || '').trim()), envName: 'ELEVENLABS_API_KEY', note: 'Chờ cấu hình — dùng cho lồng tiếng TTS đa ngôn ngữ.' },
    { key: 'RAPIDAPI_KEY', label: 'RapidAPI Video Downloader (Dự phòng)', category: 'api_key', configured: Boolean((process.env.RAPIDAPI_KEY || '').trim()), envName: 'RAPIDAPI_KEY', note: 'Chờ cấu hình — nguồn kéo video dự phòng khi nền tảng chặn IP.' },
    { key: 'TELEGRAM_BOT_TOKEN', label: 'Telegram Bot (Thông báo Automation)', category: 'api_key', configured: Boolean((process.env.TELEGRAM_BOT_TOKEN || '').trim()), envName: 'TELEGRAM_BOT_TOKEN', note: 'Chờ cấu hình — gửi cảnh báo khi job xong hoặc có tin RSS mới.' },
  ]
}

// #endregion

// #region Route Handlers

/**
 * Khởi tạo Express Router cho Video Pipeline (Phase 3).
 * @param {import('mysql2/promise').Pool} pool MySQL pool.
 * @param {{ notify?: () => void }} [worker] Worker controller để đánh thức khi có job mới.
 * @returns {import('express').Router} Express Router.
 */
export function videoRouter(pool, worker = { notify: () => {} }) {
  const router = Router()
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Content-Type-Options', 'nosniff'); next() })
  router.use(guardWriteOrigin(), json({ limit: '32kb' }))
  router.use(requireSessionUser(pool))

  router.get('/integrations', (_req, res) => {
    res.json({ items: getIntegrationStatuses() })
  })

  router.get('/presets', async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM video_presets WHERE user_id = ? ORDER BY created_at DESC, id', [req.user.id])
    res.json({ items: rows.map(mapPresetRow) })
  })

  router.post('/presets', async (req, res) => {
    const parsed = parsePresetPayload(req.body)
    if (!parsed) return res.status(400).json({ error: 'Dữ liệu preset không hợp lệ.' })
    const id = randomUUID()
    await pool.execute('INSERT INTO video_presets (id, user_id, name, options) VALUES (?, ?, ?, ?)', [id, req.user.id, parsed.name, JSON.stringify(parsed.options)])
    const [[row]] = await pool.query('SELECT * FROM video_presets WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.status(201).json(mapPresetRow(row))
  })

  router.put('/presets/:id', async (req, res) => {
    const { id } = req.params
    const parsed = parsePresetPayload(req.body)
    if (!isUuid(id) || !parsed) return res.status(400).json({ error: 'Dữ liệu preset không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('UPDATE video_presets SET name = ?, options = ? WHERE id = ? AND user_id = ?', [parsed.name, JSON.stringify(parsed.options), id, req.user.id])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy preset.' })
    const [[row]] = await pool.query('SELECT * FROM video_presets WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.json(mapPresetRow(row))
  })

  router.delete('/presets/:id', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã preset không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('DELETE FROM video_presets WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy preset.' })
    res.sendStatus(204)
  })

  router.get('/jobs', async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM video_jobs WHERE user_id = ? ORDER BY created_at DESC, id LIMIT 100', [req.user.id])
    res.json({ items: rows.map(mapVideoJobRow) })
  })

  router.get('/jobs/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders?.()

    const onJob = (job) => {
      if (job.userId === req.user.id) res.write(`event: job\ndata: ${JSON.stringify(job)}\n\n`)
    }
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
    videoEvents.on('job', onJob)
    req.on('close', () => {
      clearInterval(heartbeat)
      videoEvents.off('job', onJob)
    })
  })

  router.post('/jobs/batch', async (req, res) => {
    const parsed = parseBatchPayload(req.body)
    if (!parsed) return res.status(400).json({ error: 'Danh sách URL hoặc cấu hình video không hợp lệ (tối đa 20 link).' })

    let presetId = parsed.presetId
    if (presetId) {
      const [[owned]] = await pool.query('SELECT id FROM video_presets WHERE id = ? AND user_id = ?', [presetId, req.user.id])
      if (!owned) presetId = null
    }

    const created = []
    for (const url of parsed.urls) {
      const id = randomUUID()
      await pool.execute(
        `INSERT INTO video_jobs (id, user_id, preset_id, source_url, options, status, progress, attempts, max_attempts, output_meta)
         VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, 2, ?)`,
        [id, req.user.id, presetId, url, JSON.stringify(parsed.options), JSON.stringify({})],
      )
      const [[row]] = await pool.query('SELECT * FROM video_jobs WHERE id = ? AND user_id = ?', [id, req.user.id])
      created.push(mapVideoJobRow(row))
    }
    worker.notify?.()
    res.status(201).json({ items: created })
  })

  router.post('/jobs/:id/cancel', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã job không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute(
      "UPDATE video_jobs SET status = 'canceled', progress = 0 WHERE id = ? AND user_id = ? AND status = 'queued'",
      [id, req.user.id],
    )
    if (!affectedRows) return res.status(404).json({ error: 'Chỉ có thể hủy job đang chờ (queued).' })
    const [[row]] = await pool.query('SELECT * FROM video_jobs WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.json(mapVideoJobRow(row))
  })

  router.post('/jobs/:id/retry', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã job không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute(
      "UPDATE video_jobs SET status = 'queued', progress = 0, attempts = 0, error_message = '' WHERE id = ? AND user_id = ? AND status IN ('failed', 'canceled')",
      [id, req.user.id],
    )
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy job có thể thử lại.' })
    const [[row]] = await pool.query('SELECT * FROM video_jobs WHERE id = ? AND user_id = ?', [id, req.user.id])
    worker.notify?.()
    res.json(mapVideoJobRow(row))
  })

  router.delete('/jobs/:id', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã job không hợp lệ.' })
    const [[existing]] = await pool.query('SELECT output_path FROM video_jobs WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!existing) return res.status(404).json({ error: 'Không tìm thấy job.' })
    if (isSafeMediaPath(existing.output_path)) await rm(existing.output_path, { force: true }).catch(() => {})
    await pool.execute('DELETE FROM video_jobs WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.sendStatus(204)
  })

  router.get('/jobs/:id/download', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã job không hợp lệ.' })
    const [[row]] = await pool.query("SELECT output_path, status FROM video_jobs WHERE id = ? AND user_id = ?", [id, req.user.id])
    if (!row || row.status !== 'done' || !isSafeMediaPath(row.output_path)) {
      return res.status(404).json({ error: 'File thành phẩm không tồn tại hoặc đã hết hạn.' })
    }
    try {
      await stat(row.output_path)
    } catch {
      return res.status(404).json({ error: 'File thành phẩm không còn trên ổ đĩa.' })
    }
    res.setHeader('Content-Type', 'video/mp4')
    res.setHeader('Content-Disposition', `attachment; filename="hamos-${id}.mp4"`)
    createReadStream(row.output_path).pipe(res)
  })

  router.post('/jobs/:id/to-content', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã job không hợp lệ.' })
    const [[job]] = await pool.query('SELECT * FROM video_jobs WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!job) return res.status(404).json({ error: 'Không tìm thấy job.' })

    const contentId = randomUUID()
    const title = `Video từ nguồn (${job.source_url.slice(0, 60)})`
    const outputUrl = job.status === 'done' ? `/api/video/jobs/${job.id}/download` : ''
    await pool.execute(
      `INSERT INTO content_items (id, user_id, channel_id, campaign_id, title, hook, script, source_url, output_url, stage, priority, scheduled_at, published_url, tags)
       VALUES (?, ?, NULL, NULL, ?, '', '', ?, ?, 'editing', 'medium', '', '', ?)`,
      [contentId, req.user.id, title, job.source_url, outputUrl, JSON.stringify(['video-pipeline'])],
    )
    await pool.execute('UPDATE video_jobs SET content_item_id = ? WHERE id = ? AND user_id = ?', [contentId, job.id, req.user.id])
    res.status(201).json({ contentItemId: contentId })
  })

  return router
}

// #endregion
