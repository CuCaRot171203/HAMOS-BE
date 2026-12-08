import { Router, json } from 'express'
import { randomUUID } from 'node:crypto'
import { decryptSecret, encryptSecret, guardWriteOrigin, requireSessionUser } from './security.js'

// #region Types & Constants

const PLATFORMS = new Set(['tiktok', 'youtube', 'facebook', 'shopee', 'other'])
const CHANNEL_STATUSES = new Set(['active', 'warming', 'shadowban', 'dead'])
const CAMPAIGN_TYPES = new Set(['affiliate', 'adsense', 'creator_fund', 'booking', 'other'])
const CAMPAIGN_STATUSES = new Set(['planning', 'running', 'paused', 'ended'])
const ASSET_KINDS = new Set(['proxy', 'account', 'affiliate_link', 'prompt', 'api_key'])
const ASSET_STATUSES = new Set(['live', 'expired', 'banned'])
const UUID_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_RE = /^\d{4}-\d{2}$/

// #endregion

// #region Validation & Normalization

/**
 * Kiểm tra chuỗi có phải UUID v4 hợp lệ hay không.
 * @param {unknown} value Giá trị cần kiểm tra.
 * @returns {boolean} True nếu là UUID hợp lệ.
 */
function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

/**
 * Kiểm tra chuỗi ngày YYYY-MM-DD hợp lệ (hoặc rỗng nếu cho phép).
 * @param {unknown} value Giá trị ngày.
 * @param {boolean} allowEmpty Cho phép chuỗi rỗng.
 * @returns {boolean} True nếu hợp lệ.
 */
function isValidDay(value, allowEmpty = true) {
  if (value === '' || value === undefined || value === null) return allowEmpty
  return typeof value === 'string' && DAY_RE.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

/**
 * Chuẩn hóa chuỗi văn bản với giới hạn độ dài.
 * @param {unknown} value Giá trị đầu vào.
 * @param {number} max Độ dài tối đa.
 * @param {boolean} required Bắt buộc khác rỗng.
 * @returns {string|null} Chuỗi đã trim hoặc null nếu không hợp lệ.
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
 * Chuẩn hóa số nguyên không âm trong giới hạn an toàn.
 * @param {unknown} value Giá trị đầu vào.
 * @param {number} max Giá trị tối đa.
 * @returns {number|null} Số nguyên hợp lệ hoặc null.
 */
function parseNonNegativeInt(value, max = 1000000000000) {
  if (value === undefined || value === null || value === '') return 0
  if (!Number.isSafeInteger(value) || value < 0 || value > max) return null
  return value
}

/**
 * Kiểm tra và chuẩn hóa payload của Kênh MMO.
 * @param {unknown} body Request body.
 * @returns {object|null} Dữ liệu chuẩn hóa hoặc null nếu sai.
 */
export function parseChannelPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const name = parseText(body.name, 120, true)
  const handle = parseText(body.handle, 120, false)
  const niche = parseText(body.niche, 120, false)
  const notes = parseText(body.notes, 2500, false)
  const followers = parseNonNegativeInt(body.followers, 2000000000)
  const platform = PLATFORMS.has(body.platform) ? body.platform : null
  const status = body.status === undefined ? 'active' : (CHANNEL_STATUSES.has(body.status) ? body.status : null)
  if (!name || handle === null || niche === null || notes === null || followers === null || !platform || !status) return null
  return { name, platform, handle, niche, status, followers, notes }
}

/**
 * Kiểm tra và chuẩn hóa payload của Chiến dịch MMO.
 * @param {unknown} body Request body.
 * @returns {object|null} Dữ liệu chuẩn hóa hoặc null nếu sai.
 */
export function parseCampaignPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const name = parseText(body.name, 160, true)
  const notes = parseText(body.notes, 2500, false)
  const type = CAMPAIGN_TYPES.has(body.type) ? body.type : null
  const status = body.status === undefined ? 'planning' : (CAMPAIGN_STATUSES.has(body.status) ? body.status : null)
  const budgetVnd = parseNonNegativeInt(body.budgetVnd)
  const targetRevenueVnd = parseNonNegativeInt(body.targetRevenueVnd)
  const startDate = body.startDate ?? ''
  const endDate = body.endDate ?? ''
  if (!name || notes === null || !type || !status || budgetVnd === null || targetRevenueVnd === null) return null
  if (!isValidDay(startDate, true) || !isValidDay(endDate, true)) return null
  if (startDate && endDate && endDate < startDate) return null
  return { name, type, status, budgetVnd, targetRevenueVnd, startDate, endDate, notes }
}

/**
 * Kiểm tra và chuẩn hóa payload của Tài nguyên MMO (proxy, link, prompt, account).
 * @param {unknown} body Request body.
 * @returns {object|null} Dữ liệu chuẩn hóa hoặc null nếu sai.
 */
export function parseAssetPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const label = parseText(body.label, 160, true)
  const kind = ASSET_KINDS.has(body.kind) ? body.kind : null
  const status = body.status === undefined ? 'live' : (ASSET_STATUSES.has(body.status) ? body.status : null)
  const notes = parseText(body.notes, 2500, false)
  const expiresAt = body.expiresAt ?? ''
  const channelId = body.channelId === undefined || body.channelId === '' ? null : body.channelId
  const secret = body.secret === undefined || body.secret === null ? undefined : (typeof body.secret === 'string' && body.secret.length <= 4000 ? body.secret : null)
  const rawMeta = body.publicMeta === undefined ? {} : body.publicMeta
  if (!label || !kind || !status || notes === null || secret === null || !isValidDay(expiresAt, true)) return null
  if (channelId !== null && !isUuid(channelId)) return null
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return null
  const publicMeta = Object.fromEntries(
    Object.entries(rawMeta)
      .filter(([k, v]) => typeof k === 'string' && k.length <= 40 && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
      .slice(0, 12)
      .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 1000) : v]),
  )
  return { label, kind, status, channelId, publicMeta, secret, expiresAt, notes }
}

// #endregion

// #region Base Helpers

/**
 * Chuyển hàng DB mmo_channels sang object API chuẩn.
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} Channel DTO.
 */
function mapChannelRow(row) {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    handle: row.handle,
    niche: row.niche,
    status: row.status,
    followers: Number(row.followers || 0),
    notes: row.notes,
    createdAt: row.created_at,
  }
}

/**
 * Chuyển hàng DB mmo_campaigns sang object API chuẩn.
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} Campaign DTO.
 */
function mapCampaignRow(row) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    status: row.status,
    budgetVnd: Number(row.budget_vnd || 0),
    targetRevenueVnd: Number(row.target_revenue_vnd || 0),
    startDate: row.start_date,
    endDate: row.end_date,
    notes: row.notes,
    createdAt: row.created_at,
  }
}

/**
 * Chuyển hàng DB mmo_assets sang object API chuẩn (không trả plaintext secret).
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} Asset DTO.
 */
function mapAssetRow(row) {
  const publicMeta = typeof row.public_meta === 'string' ? JSON.parse(row.public_meta) : (row.public_meta || {})
  return {
    id: row.id,
    channelId: row.channel_id || null,
    kind: row.kind,
    label: row.label,
    publicMeta,
    hasSecret: Boolean(row.secret_enc),
    status: row.status,
    expiresAt: row.expires_at,
    notes: row.notes,
    createdAt: row.created_at,
  }
}

/**
 * Tạo bộ handler CRUD chuẩn theo user_id để tái sử dụng cho các resource MMO.
 * @param {import('mysql2/promise').Pool} pool MySQL pool.
 * @param {object} config Cấu hình bảng, parser và mapper.
 * @returns {object} Các Express handlers (list, create, update, remove).
 */
function createUserCrudHandlers(pool, config) {
  const { table, parse, mapRow, toColumns, selectSql, insertSql, updateSql } = config

  return {
    async list(req, res) {
      const [rows] = await pool.query(selectSql, [req.user.id])
      res.json({ items: rows.map(mapRow) })
    },
    async create(req, res) {
      const parsed = parse(req.body)
      if (!parsed) return res.status(400).json({ error: 'Dữ liệu không hợp lệ.' })
      const id = randomUUID()
      const cols = await toColumns(parsed, req.user.id, null)
      await pool.execute(insertSql, [id, req.user.id, ...cols])
      const [[row]] = await pool.query(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`, [id, req.user.id])
      res.status(201).json(mapRow(row))
    },
    async update(req, res) {
      const { id } = req.params
      const parsed = parse(req.body)
      if (!isUuid(id) || !parsed) return res.status(400).json({ error: 'Dữ liệu cập nhật không hợp lệ.' })
      const [[existing]] = await pool.query(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`, [id, req.user.id])
      if (!existing) return res.status(404).json({ error: 'Không tìm thấy dữ liệu.' })
      const cols = await toColumns(parsed, req.user.id, existing)
      await pool.execute(updateSql, [...cols, id, req.user.id])
      const [[updated]] = await pool.query(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`, [id, req.user.id])
      res.json(mapRow(updated))
    },
    async remove(req, res) {
      const { id } = req.params
      if (!isUuid(id)) return res.status(400).json({ error: 'Mã định danh không hợp lệ.' })
      const [{ affectedRows }] = await pool.execute(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`, [id, req.user.id])
      if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy dữ liệu.' })
      res.sendStatus(204)
    },
  }
}

// #endregion

// #region P&L Calculation

/**
 * Tính toán tổng hợp Thu / Chi / Lãi ròng / ROI% từ danh sách giao dịch và bộ lọc.
 * @param {Array<object>} transactions Danh sách giao dịch đã parse.
 * @param {object} [filters] Bộ lọc month (YYYY-MM), channelId, campaignId.
 * @returns {object} Kết quả P&L gồm summary, byChannel, byCampaign.
 */
export function calculatePnl(transactions, filters = {}) {
  const { month = '', channelId = '', campaignId = '' } = filters
  const filtered = transactions.filter((item) => {
    if (month && !String(item.date || '').startsWith(month)) return false
    if (channelId && item.channelId !== channelId) return false
    if (campaignId && item.campaignId !== campaignId) return false
    return true
  })

  const emptyBucket = () => ({ income: 0, expense: 0, net: 0, roiPercent: null, count: 0 })
  const addEntry = (bucket, tx) => {
    if (tx.type === 'income') bucket.income += tx.amount
    else bucket.expense += tx.amount
    bucket.net = bucket.income - bucket.expense
    bucket.roiPercent = bucket.expense > 0 ? Math.round(((bucket.net / bucket.expense) * 100) * 10) / 10 : null
    bucket.count += 1
  }

  const summary = emptyBucket()
  const byChannel = {}
  const byCampaign = {}
  for (const tx of filtered) {
    addEntry(summary, tx)
    if (tx.channelId) {
      byChannel[tx.channelId] ||= emptyBucket()
      addEntry(byChannel[tx.channelId], tx)
    }
    if (tx.campaignId) {
      byCampaign[tx.campaignId] ||= emptyBucket()
      addEntry(byCampaign[tx.campaignId], tx)
    }
  }
  return { summary, byChannel, byCampaign }
}

// #endregion

// #region Route Handlers

/**
 * Khởi tạo Express Router cho module MMO (Phase 1: Channels, Campaigns, Assets, P&L).
 * @param {import('mysql2/promise').Pool} pool MySQL connection pool.
 * @returns {import('express').Router} Router đã gắn bảo mật phiên và origin.
 */
export function mmoRouter(pool) {
  const router = Router()
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Content-Type-Options', 'nosniff'); next() })
  router.use(guardWriteOrigin(), json({ limit: '32kb' }))
  router.use(requireSessionUser(pool))

  const channels = createUserCrudHandlers(pool, {
    table: 'mmo_channels',
    parse: parseChannelPayload,
    mapRow: mapChannelRow,
    toColumns: (p) => [p.name, p.platform, p.handle, p.niche, p.status, p.followers, p.notes],
    selectSql: 'SELECT * FROM mmo_channels WHERE user_id = ? ORDER BY created_at DESC, id',
    insertSql: 'INSERT INTO mmo_channels (id, user_id, name, platform, handle, niche, status, followers, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    updateSql: 'UPDATE mmo_channels SET name = ?, platform = ?, handle = ?, niche = ?, status = ?, followers = ?, notes = ? WHERE id = ? AND user_id = ?',
  })

  const campaigns = createUserCrudHandlers(pool, {
    table: 'mmo_campaigns',
    parse: parseCampaignPayload,
    mapRow: mapCampaignRow,
    toColumns: (p) => [p.name, p.type, p.status, p.budgetVnd, p.targetRevenueVnd, p.startDate, p.endDate, p.notes],
    selectSql: 'SELECT * FROM mmo_campaigns WHERE user_id = ? ORDER BY created_at DESC, id',
    insertSql: 'INSERT INTO mmo_campaigns (id, user_id, name, type, status, budget_vnd, target_revenue_vnd, start_date, end_date, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    updateSql: 'UPDATE mmo_campaigns SET name = ?, type = ?, status = ?, budget_vnd = ?, target_revenue_vnd = ?, start_date = ?, end_date = ?, notes = ? WHERE id = ? AND user_id = ?',
  })

  const assets = createUserCrudHandlers(pool, {
    table: 'mmo_assets',
    parse: parseAssetPayload,
    mapRow: mapAssetRow,
    toColumns: async (p, userId, existing) => {
      let channelId = p.channelId
      if (channelId) {
        const [[ownedChannel]] = await pool.query('SELECT id FROM mmo_channels WHERE id = ? AND user_id = ?', [channelId, userId])
        if (!ownedChannel) channelId = null
      }
      const secretEnc = p.secret === undefined ? (existing?.secret_enc || '') : encryptSecret(p.secret)
      return [channelId, p.kind, p.label, JSON.stringify(p.publicMeta), secretEnc, p.status, p.expiresAt, p.notes]
    },
    selectSql: 'SELECT * FROM mmo_assets WHERE user_id = ? ORDER BY created_at DESC, id',
    insertSql: 'INSERT INTO mmo_assets (id, user_id, channel_id, kind, label, public_meta, secret_enc, status, expires_at, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    updateSql: 'UPDATE mmo_assets SET channel_id = ?, kind = ?, label = ?, public_meta = ?, secret_enc = ?, status = ?, expires_at = ?, notes = ? WHERE id = ? AND user_id = ?',
  })

  router.get('/channels', channels.list)
  router.post('/channels', channels.create)
  router.put('/channels/:id', channels.update)
  router.delete('/channels/:id', channels.remove)

  router.get('/campaigns', campaigns.list)
  router.post('/campaigns', campaigns.create)
  router.put('/campaigns/:id', campaigns.update)
  router.delete('/campaigns/:id', campaigns.remove)

  router.get('/assets', assets.list)
  router.post('/assets', assets.create)
  router.put('/assets/:id', assets.update)
  router.delete('/assets/:id', assets.remove)

  router.get('/assets/:id/secret', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã định danh không hợp lệ.' })
    const [[row]] = await pool.query('SELECT secret_enc FROM mmo_assets WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!row) return res.status(404).json({ error: 'Không tìm thấy tài nguyên.' })
    res.json({ secret: row.secret_enc ? decryptSecret(row.secret_enc) : '' })
  })

  router.get('/pnl', async (req, res) => {
    const month = typeof req.query.month === 'string' ? req.query.month : ''
    const channelId = typeof req.query.channelId === 'string' ? req.query.channelId : ''
    const campaignId = typeof req.query.campaignId === 'string' ? req.query.campaignId : ''
    if (month && !MONTH_RE.test(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM).' })
    if (channelId && !isUuid(channelId)) return res.status(400).json({ error: 'Mã kênh không hợp lệ.' })
    if (campaignId && !isUuid(campaignId)) return res.status(400).json({ error: 'Mã chiến dịch không hợp lệ.' })
    const [rows] = await pool.query("SELECT content FROM personal_records WHERE user_id = ? AND kind = 'transactions'", [req.user.id])
    const transactions = rows.map((row) => (typeof row.content === 'string' ? JSON.parse(row.content) : row.content))
    res.json(calculatePnl(transactions, { month, channelId, campaignId }))
  })

  return router
}

// #endregion
