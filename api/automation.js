import { Router, json } from 'express'
import { randomUUID } from 'node:crypto'
import { guardWriteOrigin, requireSessionUser } from './security.js'
import { videoEvents } from './videoWorker.js'

// #region Types & Constants

const TRIGGER_TYPES = new Set(['rss_feed', 'schedule', 'video_job_done', 'webhook'])
const ACTION_TYPES = new Set(['create_video_job', 'create_content_card', 'create_task', 'notify_telegram', 'notify_discord'])
const UUID_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\])/i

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
 * Kiểm tra URL ngoài hợp lệ và chặn SSRF tới mạng nội bộ/localhost.
 * @param {unknown} raw Chuỗi URL.
 * @returns {string|null} URL an toàn hoặc null nếu bị chặn.
 */
export function isSafeExternalUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1000) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (PRIVATE_HOST_RE.test(parsed.hostname)) return null
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Chuẩn hóa object config JSON giới hạn số key và độ dài giá trị.
 * @param {unknown} raw Config thô.
 * @returns {object|null} Object sạch hoặc null.
 */
function normalizeConfig(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([k, v]) => typeof k === 'string' && k.length <= 40 && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
      .slice(0, 12)
      .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 1000) : v]),
  )
}

/**
 * Kiểm tra và chuẩn hóa payload tạo/sửa Automation Rule.
 * @param {unknown} body Request body.
 * @returns {object|null} Payload hợp lệ hoặc null.
 */
export function parseRulePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const enabled = body.enabled === undefined ? true : Boolean(body.enabled)
  const triggerType = TRIGGER_TYPES.has(body.triggerType) ? body.triggerType : null
  const actionType = ACTION_TYPES.has(body.actionType) ? body.actionType : null
  const triggerConfig = normalizeConfig(body.triggerConfig)
  const actionConfig = normalizeConfig(body.actionConfig)

  if (!name || name.length > 160 || !triggerType || !actionType || !triggerConfig || !actionConfig) return null
  if (triggerType === 'rss_feed' && !isSafeExternalUrl(triggerConfig.feedUrl)) return null
  if (actionType === 'notify_discord') {
    const webhook = isSafeExternalUrl(actionConfig.webhookUrl)
    if (!webhook || !/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(webhook)) return null
  }
  return { name, enabled, triggerType, triggerConfig, actionType, actionConfig }
}

// #endregion

// #region Base Helpers

/**
 * Chuyển hàng DB automation_rules sang DTO (ẩn botToken nếu có).
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} AutomationRule DTO.
 */
function mapRuleRow(row) {
  const triggerConfig = typeof row.trigger_config === 'string' ? JSON.parse(row.trigger_config) : (row.trigger_config || {})
  const actionConfig = typeof row.action_config === 'string' ? JSON.parse(row.action_config) : (row.action_config || {})
  const safeActionConfig = { ...actionConfig }
  if (safeActionConfig.botToken) safeActionConfig.botToken = '••••••••'
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    triggerType: row.trigger_type,
    triggerConfig,
    actionType: row.action_type,
    actionConfig: safeActionConfig,
    lastRunAt: row.last_run_at || null,
    createdAt: row.created_at,
  }
}

/**
 * Chuyển hàng DB automation_logs sang DTO.
 * @param {object} row Hàng dữ liệu MySQL.
 * @returns {object} AutomationLog DTO.
 */
function mapLogRow(row) {
  return {
    id: row.id,
    ruleId: row.rule_id,
    status: row.status,
    summary: row.summary,
    createdAt: row.created_at,
  }
}

/**
 * Trích xuất danh sách bài mới từ RSS/Atom XML đơn giản (không cần thư viện ngoài).
 * @param {string} xml Chuỗi XML RSS/Atom.
 * @returns {Array<{ title: string, link: string }>} Danh sách mục trích xuất được.
 */
export function parseRssItems(xml) {
  if (typeof xml !== 'string' || !xml) return []
  const items = []
  const blocks = xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || []
  for (const block of blocks.slice(0, 10)) {
    const titleMatch = block.match(/<title(?:\s+[^>]*)?>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)
    const linkHref = block.match(/<link[^>]+href=["']([^"']+)["']/i)?.[1]
    const linkBody = block.match(/<link(?:\s+[^>]*)?>([\s\S]*?)<\/link>/i)?.[1]
    const title = (titleMatch?.[1] || 'Mục mới từ RSS').trim()
    const link = isSafeExternalUrl((linkHref || linkBody || '').trim())
    if (link) items.push({ title: title.slice(0, 180), link })
  }
  return items
}

// #endregion

// #region Action Executor & Scheduler

/**
 * Thực thi hành động của một Automation Rule và ghi nhận log vào MySQL.
 * @param {import('mysql2/promise').Pool} pool MySQL pool.
 * @param {object} rule Bản ghi rule từ DB.
 * @param {object} [context] Dữ liệu ngữ cảnh (title, url từ trigger).
 * @param {{ notify?: () => void }} [worker] Video worker để đánh thức nếu tạo video job.
 * @returns {Promise<{ status: 'success'|'error', summary: string }>} Kết quả thực thi.
 */
export async function executeRuleAction(pool, rule, context = {}, worker = { notify: () => {} }) {
  const actionConfig = typeof rule.action_config === 'string' ? JSON.parse(rule.action_config) : (rule.action_config || {})
  const title = String(context.title || actionConfig.title || `Tự động từ ${rule.name}`).slice(0, 200)
  const sourceUrl = String(context.url || actionConfig.sourceUrl || '').slice(0, 1000)
  let summary = ''

  try {
    if (rule.action_type === 'create_task') {
      const id = randomUUID()
      const task = { title, notes: sourceUrl ? `Nguồn: ${sourceUrl}` : '', status: 'todo', priority: 'medium', dueDate: '' }
      await pool.execute("INSERT INTO personal_records (id, user_id, kind, content) VALUES (?, ?, 'tasks', ?)", [id, rule.user_id, JSON.stringify(task)])
      summary = `Đã tạo công việc "${title}".`
    } else if (rule.action_type === 'create_content_card') {
      const id = randomUUID()
      await pool.execute(
        `INSERT INTO content_items (id, user_id, channel_id, campaign_id, title, hook, script, source_url, output_url, stage, priority, scheduled_at, published_url, tags)
         VALUES (?, ?, NULL, NULL, ?, '', '', ?, '', 'idea', 'medium', '', '', ?)`,
        [id, rule.user_id, title, sourceUrl, JSON.stringify(['automation'])],
      )
      summary = `Đã tạo thẻ Content "${title}".`
    } else if (rule.action_type === 'create_video_job') {
      const safeUrl = isSafeExternalUrl(sourceUrl)
      if (!safeUrl) throw new Error('Thiếu URL video hợp lệ để tạo Video Job.')
      const id = randomUUID()
      const options = { aspectRatio: actionConfig.aspectRatio || '9:16', speed: 1, muteOriginal: false }
      await pool.execute(
        `INSERT INTO video_jobs (id, user_id, preset_id, source_url, options, status, progress, attempts, max_attempts, output_meta)
         VALUES (?, ?, NULL, ?, ?, 'queued', 0, 0, 2, ?)`,
        [id, rule.user_id, safeUrl, JSON.stringify(options), JSON.stringify({})],
      )
      worker.notify?.()
      summary = `Đã tạo Video Job cho ${safeUrl}.`
    } else if (rule.action_type === 'notify_discord') {
      const webhook = isSafeExternalUrl(actionConfig.webhookUrl)
      if (!webhook) throw new Error('Discord Webhook URL không hợp lệ.')
      const text = `[HAMO$] ${rule.name}: ${title}${sourceUrl ? `\n${sourceUrl}` : ''}`
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw new Error(`Discord trả về HTTP ${res.status}`)
      summary = 'Đã gửi thông báo Discord.'
    } else if (rule.action_type === 'notify_telegram') {
      const token = String(actionConfig.botToken || process.env.TELEGRAM_BOT_TOKEN || '').trim()
      const chatId = String(actionConfig.chatId || '').trim()
      if (!token || !chatId) throw new Error('Thiếu TELEGRAM_BOT_TOKEN hoặc chatId.')
      const text = `[HAMO$] ${rule.name}: ${title}${sourceUrl ? `\n${sourceUrl}` : ''}`
      const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw new Error(`Telegram trả về HTTP ${res.status}`)
      summary = 'Đã gửi thông báo Telegram.'
    }

    await pool.execute('UPDATE automation_rules SET last_run_at = UTC_TIMESTAMP(3) WHERE id = ?', [rule.id])
    await pool.execute('INSERT INTO automation_logs (id, rule_id, user_id, status, summary) VALUES (?, ?, ?, ?, ?)', [randomUUID(), rule.id, rule.user_id, 'success', summary.slice(0, 1000)])
    return { status: 'success', summary }
  } catch (err) {
    const msg = String(err?.message || 'Thực thi rule thất bại.').slice(0, 1000)
    await pool.execute('INSERT INTO automation_logs (id, rule_id, user_id, status, summary) VALUES (?, ?, ?, ?, ?)', [randomUUID(), rule.id, rule.user_id, 'error', msg])
    return { status: 'error', summary: msg }
  }
}

/**
 * Khởi động Automation Scheduler nhẹ chạy chung trong process Node.js (chu kỳ 60 giây).
 * Lắng nghe thêm sự kiện video_job_done từ videoWorker.
 * @param {import('mysql2/promise').Pool} pool MySQL pool.
 * @param {{ notify?: () => void }} worker Video worker.
 * @returns {{ stop: () => void }} Điều khiển dừng scheduler.
 */
export function startAutomationScheduler(pool, worker) {
  let busy = false

  const onVideoJob = async (job) => {
    if (job.status !== 'done') return
    try {
      const [rules] = await pool.query("SELECT * FROM automation_rules WHERE user_id = ? AND enabled = 1 AND trigger_type = 'video_job_done'", [job.userId])
      for (const rule of rules) {
        await executeRuleAction(pool, rule, { title: `Video xong: ${job.sourceUrl.slice(0, 80)}`, url: job.sourceUrl }, worker)
      }
    } catch {
      // Bỏ qua lỗi nền để không ảnh hưởng worker chính.
    }
  }

  videoEvents.on('job', onVideoJob)

  const tick = async () => {
    if (busy) return
    busy = true
    try {
      const [rules] = await pool.query("SELECT * FROM automation_rules WHERE enabled = 1 AND trigger_type IN ('schedule', 'rss_feed')")
      const now = Date.now()
      for (const rule of rules) {
        const cfg = typeof rule.trigger_config === 'string' ? JSON.parse(rule.trigger_config) : (rule.trigger_config || {})
        const intervalMs = Math.max(5, Number(cfg.intervalMinutes || 60)) * 60 * 1000
        const lastMs = rule.last_run_at ? Date.parse(rule.last_run_at) : 0
        if (lastMs && now - lastMs < intervalMs) continue

        if (rule.trigger_type === 'schedule') {
          await executeRuleAction(pool, rule, {}, worker)
        } else if (rule.trigger_type === 'rss_feed') {
          const feedUrl = isSafeExternalUrl(cfg.feedUrl)
          if (!feedUrl) continue
          const res = await fetch(feedUrl, { signal: AbortSignal.timeout(8000) })
          if (!res.ok) continue
          const items = parseRssItems(await res.text())
          if (items.length && items[0].link !== cfg.lastItemUrl) {
            await executeRuleAction(pool, rule, { title: items[0].title, url: items[0].link }, worker)
            const nextCfg = { ...cfg, lastItemUrl: items[0].link }
            await pool.execute('UPDATE automation_rules SET trigger_config = ? WHERE id = ?', [JSON.stringify(nextCfg), rule.id])
          }
        }
      }
    } catch {
      // Giữ scheduler chạy ổn định 24/24.
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => void tick(), 60_000)
  timer.unref?.()

  return {
    stop: () => {
      clearInterval(timer)
      videoEvents.off('job', onVideoJob)
    },
  }
}

// #endregion

// #region Route Handlers

/**
 * Khởi tạo Express Router cho Mini Automation Hub (Phase 4).
 * @param {import('mysql2/promise').Pool} pool MySQL pool.
 * @param {{ notify?: () => void }} [worker] Video worker.
 * @returns {import('express').Router} Express Router.
 */
export function automationRouter(pool, worker = { notify: () => {} }) {
  const router = Router()
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Content-Type-Options', 'nosniff'); next() })
  router.use(guardWriteOrigin(), json({ limit: '32kb' }))
  router.use(requireSessionUser(pool))

  router.get('/rules', async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM automation_rules WHERE user_id = ? ORDER BY created_at DESC, id', [req.user.id])
    res.json({ items: rows.map(mapRuleRow) })
  })

  router.post('/rules', async (req, res) => {
    const parsed = parseRulePayload(req.body)
    if (!parsed) return res.status(400).json({ error: 'Cấu hình rule không hợp lệ.' })
    const id = randomUUID()
    await pool.execute(
      `INSERT INTO automation_rules (id, user_id, name, enabled, trigger_type, trigger_config, action_type, action_config)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, req.user.id, parsed.name, parsed.enabled ? 1 : 0, parsed.triggerType, JSON.stringify(parsed.triggerConfig), parsed.actionType, JSON.stringify(parsed.actionConfig)],
    )
    const [[row]] = await pool.query('SELECT * FROM automation_rules WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.status(201).json(mapRuleRow(row))
  })

  router.put('/rules/:id', async (req, res) => {
    const { id } = req.params
    const parsed = parseRulePayload(req.body)
    if (!isUuid(id) || !parsed) return res.status(400).json({ error: 'Dữ liệu cập nhật rule không hợp lệ.' })
    const [[existing]] = await pool.query('SELECT * FROM automation_rules WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!existing) return res.status(404).json({ error: 'Không tìm thấy rule.' })

    const oldActionCfg = typeof existing.action_config === 'string' ? JSON.parse(existing.action_config) : (existing.action_config || {})
    const nextActionCfg = { ...parsed.actionConfig }
    if (!nextActionCfg.botToken && oldActionCfg.botToken) nextActionCfg.botToken = oldActionCfg.botToken

    await pool.execute(
      `UPDATE automation_rules
       SET name = ?, enabled = ?, trigger_type = ?, trigger_config = ?, action_type = ?, action_config = ?
       WHERE id = ? AND user_id = ?`,
      [parsed.name, parsed.enabled ? 1 : 0, parsed.triggerType, JSON.stringify(parsed.triggerConfig), parsed.actionType, JSON.stringify(nextActionCfg), id, req.user.id],
    )
    const [[updated]] = await pool.query('SELECT * FROM automation_rules WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.json(mapRuleRow(updated))
  })

  router.patch('/rules/:id/toggle', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id) || typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Trạng thái bật/tắt không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('UPDATE automation_rules SET enabled = ? WHERE id = ? AND user_id = ?', [req.body.enabled ? 1 : 0, id, req.user.id])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy rule.' })
    const [[row]] = await pool.query('SELECT * FROM automation_rules WHERE id = ? AND user_id = ?', [id, req.user.id])
    res.json(mapRuleRow(row))
  })

  router.post('/rules/:id/run', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã rule không hợp lệ.' })
    const [[rule]] = await pool.query('SELECT * FROM automation_rules WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!rule) return res.status(404).json({ error: 'Không tìm thấy rule.' })
    const result = await executeRuleAction(pool, rule, { title: `Chạy thử: ${rule.name}` }, worker)
    res.json(result)
  })

  router.delete('/rules/:id', async (req, res) => {
    const { id } = req.params
    if (!isUuid(id)) return res.status(400).json({ error: 'Mã rule không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('DELETE FROM automation_rules WHERE id = ? AND user_id = ?', [id, req.user.id])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy rule.' })
    res.sendStatus(204)
  })

  router.get('/logs', async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM automation_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', [req.user.id])
    res.json({ items: rows.map(mapLogRow) })
  })

  return router
}

// #endregion
