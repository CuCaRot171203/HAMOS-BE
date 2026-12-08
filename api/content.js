import { Router, json } from 'express'
import { randomUUID } from 'node:crypto'
import { guardWriteOrigin, requireSessionUser } from './security.js'

// #region Types & Constants

const STAGES = new Set(['idea', 'sourcing', 'editing', 'scheduled', 'published'])
const PRIORITIES = new Set(['low', 'medium', 'high'])
const UUID_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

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
 * Kiểm tra chuỗi thời gian ISO-8601 (UTC/offset) hoặc chuỗi rỗng.
 * @param {unknown} value Giá trị thời gian.
 * @returns {boolean} True nếu hợp lệ.
 */
function isValidInstant(value) {
  if (value === '' || value === undefined || value === null) return true
  return typeof value === 'string' && value.length <= 30 && INSTANT_RE.test(value) && Number.isFinite(Date.parse(value))
}

/**
 * Chuẩn hóa chuỗi văn bản với giới hạn độ dài.
 * @param {unknown} value Giá trị đầu vào.
 * @param {number} max Độ dài tối đa.
 * @param {boolean} required Bắt buộc khác rỗng.
 * @returns {string|null} Chuỗi đã trim hoặc null nếu sai.
 */
function parseText(value, max, required = false) {
  if (value === undefined || value === null) return required ? null : ''
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (required && !trimmed) return null
  if (trimmed.length > max) return null
  return trimmed
}

/**
 * Chuẩn hóa mảng tag (tối đa 12 tag, mỗi tag tối đa 40 ký tự).
 * @param {unknown} value Mảng tag đầu vào.
 * @returns {string[]|null} Mảng tag sạch hoặc null nếu sai kiểu.
 */
function parseTags(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 12) return null
  const clean = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const trimmed = item.trim()
    if (trimmed && trimmed.length <= 40) clean.push(trimmed)
  }
  return clean
}

/**
 * Kiểm tra và chuẩn hóa toàn bộ payload của một Content Item.
 * @param {unknown} body Request body.
 * @returns {object|null} Payload chuẩn hóa hoặc null nếu không hợp lệ.
 */
export function parseContentPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const title = parseText(body.title, 200, true)
  const hook = parseText(body.hook, 500, false)
  const script = parseText(body.script, 10000, false)
  const sourceUrl = parseText(body.sourceUrl, 1000, false)
  const outputUrl = parseText(body.outputUrl, 1000, false)
  const publishedUrl = parseText(body.publishedUrl, 1000, false)
  const stage = body.stage === undefined ? 'idea' : (STAGES.has(body.stage) ? body.stage : null)
  const priority = body.priority === undefined ? 'medium' : (PRIORITIES.has(body.priority) ? body.priority : null)
  const scheduledAt = body.scheduledAt ?? ''
  const channelId = body.channelId === undefined || body.channelId === '' ? null : body.channelId
  const campaignId = body.campaignId === undefined || body.campaignId === '' ? null : body.campaignId
  const tags = parseTags(body.tags)

  if (!title || hook === null || script === null || sourceUrl === null || outputUrl === null || publishedUrl === null) return null
  if (!stage || !priority || !isValidInstant(scheduledAt) || tags === null) return null
  if (channelId !== null && !isUuid(channelId)) return null
  if (campaignId !== null && !isUuid(campaignId)) return null

  return { title, hook, script, sourceUrl, outputUrl, stage, priority, scheduledAt, publishedUrl, channelId, campaignId, tags }
}

/**
 * Kiểm tra payload đổi trạng thái Kanban (PATCH /stage).
 * @param {unknown} body Request body.
 * @returns {string|null} Tên stage hợp lệ hoặc null.
 */
export function parseStagePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  return STAGES.has(body.stage) ? body.stage : null
}

// #endregion

// #region Base Helpers

/**
 * Chuyển hàng DB content_items sang DTO trả về cho Frontend.
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} ContentItem DTO.
 */
function mapContentRow(row) {
  const tags = typeof row.tags === 'string' ? JSON.parse(row.tags) : (Array.isArray(row.tags) ? row.tags : [])
  return {
    id: row.id,
    channelId: row.channel_id || null,
    campaignId: row.campaign_id || null,
    title: row.title,
    hook: row.hook,
    script: row.script,
    sourceUrl: row.source_url,
    outputUrl: row.output_url,
    stage: row.stage,
    priority: row.priority,
    scheduledAt: row.scheduled_at,
    publishedUrl: row.published_url,
    tags,
    createdAt: row.created_at,
  }
}

/**
 * Kiểm tra khóa ngoại (kênh/chiến dịch) có thuộc về user hiện tại hay không.
 * @param {import('mysql2/promise').Pool} pool MySQL pool.
 * @param {string} table Tên bảng ('mmo_channels' | 'mmo_campaigns').
 * @param {string|null} id Mã bản ghi liên kết.
 * @param {string} userId Mã người dùng hiện tại.
 * @returns {Promise<string|null>} ID hợp lệ hoặc null.
 */
async function resolveOwnedId(pool, table, id, userId) {
  if (!id) return null
  const [[row]] = await pool.query(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`, [id, userId])
  return row ? row.id : null
}

// #endregion

// #region Route Handlers

/**
 * Khởi tạo Express Router cho Content Pipeline Board (Phase 2).
 * @param {import('mysql2/promise').Pool} pool MySQL connection pool.
 * @returns {import('express').Router} Express Router.
 */
export function contentRouter(pool) {
  const router = Router()
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Content-Type-Options', 'nosniff'); next() })
  router.use(guardWriteOrigin(), json({ limit: '32kb' }))
  router.use(requireSessionUser(pool))

  router.get('/', async (req, res) => {
    const channelId = typeof req.query.channelId === 'string' ? req.query.channelId : ''
    const campaignId = typeof req.query.campaignId === 'string' ? req.query.campaignId : ''
    const stage = typeof req.query.stage === 'string' ? req.query.stage : ''
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''

    if (channelId && !isUuid(channelId)) return res.status(400).json({ error: 'Mã kênh không hợp lệ.' })
    if (campaignId && !isUuid(campaignId)) return res.status(400).json({ error: 'Mã chiến dịch không hợp lệ.' })
    if (stage && !STAGES.has(stage)) return res.status(400).json({ error: 'Trạng thái không hợp lệ.' })

    const conditions = ['user_id = ?']
    const params = [req.user.id]
    if (channelId) { conditions.push('channel_id = ?'); params.push(channelId) }
    if (campaignId) { conditions.push('campaign_id = ?'); params.push(campaignId) }
    if (stage) { conditions.push('stage = ?'); params.push(stage) }
    if (q) { conditions.push('(title LIKE ? OR hook LIKE ?)'); params.push(`%${q}%`, `%${q}%`) }

    const [rows] = await pool.query(`SELECT * FROM content_items WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id`, params)
    res.json({ items: rows.map(mapContentRow) })
  })

  router.post('/', async (req, res) => {
    const parsed = parseContentPayload(req.body)
    if (!parsed) return res.status(400).json({ error: 'Dữ liệu content không hợp lệ.' })
    const id = randomUUID()
    const channelId = await resolveOwnedId(pool, 'mmo_channels', parsed.channelId, req.user.id)
    const campaignId = await resolveOwnedId(pool, 'mmo_campaigns', parsed.campaignId, req.user.id)

    await pool.execute(
      `INSERT INTO content_items (id, user_id, channel_id, campaign_id, title, hook, script, source_url, output_url, stage, priority, scheduled_at, published_url, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, req.user.id, channelId, campaignId, parsed.title, parsed.hook, parsed.script, parsed.sourceUrl, parsed.outputUrl, parsed.stage, parsed.priority, parsed.scheduledAt, parsed.publishedUrl, JSON.stringify(parsed.tags)],
    )
    const [[row]] = await pool.query('SELECT * FROM content_items WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.status(201).json(mapContentRow(row))
  })

  router.put('/:id', async (req, res) => {
    const { id } = req.params
    const parsed = parseContentPayload(req.body)
    if (!isUuid(id) || !parsed) return res.status(400).json({ error: 'Dữ liệu cập nhật không hợp lệ.' })
    const [[existing]] = await pool.query('SELECT id FROM content_items WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!existing) return res.status(404).json({ error: 'Không tìm thấy content.' })

    const channelId = await resolveOwnedId(pool, 'mmo_channels', parsed.channelId, req.user.id)
    const campaignId = await resolveOwnedId(pool, 'mmo_campaigns', parsed.campaignId, req.user.id)
    await pool.execute(
      `UPDATE content_items
       SET channel_id = ?, campaign_id = ?, title = ?, hook = ?, script = ?, source_url = ?, output_url = ?, stage = ?, priority = ?, scheduled_at = ?, published_url = ?, tags = ?
       WHERE id = ? AND user_id = ?`,
      [channelId, campaignId, parsed.title, parsed.hook, parsed.script, parsed.sourceUrl, parsed.outputUrl, parsed.stage, parsed.priority, parsed.scheduledAt, parsed.publishedUrl, JSON.stringify(parsed.tags), id, req.user.id],
    )
    const [[updated]] = await pool.query('SELECT * FROM content_items WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.json(mapContentRow(updated))
  })

  router.patch('/:id/stage', async (req, res) => {
    const { id } = req.params
    const stage = parseStagePayload(req.body)
    if (!isUuid(id) || !stage) return res.status(400).json({ error: 'Trạng thái cập nhật không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('UPDATE content_items SET stage = ? WHERE id = ? AND user_id = ?', [stage, id, req.user.id])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy content.' })
    const [[updated]] = await pool.query('SELECT * FROM content_items WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.json(mapContentRow(updated))
  })

  router.delete('/:id', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã định danh không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('DELETE FROM content_items WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy content.' })
    res.sendStatus(204)
  })

  return router
}

// #endregion
