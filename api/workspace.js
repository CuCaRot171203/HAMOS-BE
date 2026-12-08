import { Router, json } from 'express'
import { randomUUID } from 'node:crypto'
import { hashPassword, verifyPassword, validEmail, normalizeEmail, newToken, tokenHash, sessionToken, sessionCookie, loginLimiter } from './security.js'

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value, max = 200) => typeof value === 'string' && value.trim().length > 0 && value.length <= max
const notes = (value) => typeof value === 'string' && value.length <= 2500
const day = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
const instant = (value) => typeof value === 'string' && value.length <= 30 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && day(value.slice(0, 10)) && Number.isFinite(Date.parse(value))
const uuid = (value) => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value || '')
const optionalUuid = (value) => value === undefined || value === null || value === '' || uuid(value)
const schemas = {
  tasks: { title: text, notes, status: (v) => ['todo', 'doing', 'done'].includes(v), priority: (v) => ['low', 'medium', 'high'].includes(v), dueDate: (v) => v === '' || day(v) },
  events: { title: text, notes, startsAt: instant, endsAt: instant },
  transactions: { title: text, notes, type: (v) => ['income', 'expense'].includes(v), amount: (v) => Number.isSafeInteger(v) && v > 0 && v <= 1000000000000, date: day, category: (v) => text(v, 80), channelId: optionalUuid, campaignId: optionalUuid },
}
const optionalFields = { transactions: new Set(['channelId', 'campaignId']) }

export function validRecord(kind, value) {
  const schema = Object.hasOwn(schemas, kind) ? schemas[kind] : null
  if (!schema || !object(value)) return false
  const optional = optionalFields[kind] || new Set()
  const keys = Object.keys(value)
  const requiredCount = Object.keys(schema).length - optional.size
  if (keys.length < requiredCount || keys.length > Object.keys(schema).length) return false
  if (!keys.every((key) => Object.hasOwn(schema, key))) return false
  return Object.entries(schema).every(([key, validate]) => validate(value[key])) &&
    (kind !== 'events' || Date.parse(value.endsAt) >= Date.parse(value.startsAt))
}

export function workspaceRouter(pool) {
  const router = Router()
  router.use((req, _res, next) => /^\/(?:auth|workspace)(?:\/|$)/.test(req.path) ? next() : next('router'))
  const allowed = new Set((process.env.CORS_ORIGINS || 'http://localhost:8080').split(',').map((v) => v.trim()))
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Content-Type-Options', 'nosniff'); next() })
  router.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
    const origin = req.get('origin')
    if ((origin && !allowed.has(origin) && origin !== `${req.protocol}://${req.get('host')}`) || req.get('sec-fetch-site') === 'cross-site') {
      return res.status(403).json({ error: 'Nguồn yêu cầu không được cho phép.' })
    }
    if (!/^application\/json(?:;|$)/i.test(req.get('content-type') || '')) return res.status(415).json({ error: 'Yêu cầu cần dùng application/json.' })
    next()
  }, json({ limit: '16kb' }))

  // A fixed valid hash ensures unknown accounts perform the same password work.
  const dummyHash = hashPassword(newToken())
  router.post('/auth/login', loginLimiter(), async (req, res) => {
    const { email, password } = req.body || {}
    if (!validEmail(email) || typeof password !== 'string' || !password || password.length > 256) {
      return res.status(400).json({ error: 'Vui lòng nhập email và mật khẩu hợp lệ.' })
    }
    const [[user]] = await pool.execute('SELECT id, email, name, password_hash FROM users WHERE email = ?', [normalizeEmail(email)])
    const verified = await verifyPassword(password, user?.password_hash || await dummyHash)
    if (!user || !verified) return res.status(401).json({ error: 'Email hoặc mật khẩu không chính xác.' })
    const token = newToken()
    const age = 12 * 60 * 60 * 1000
    await pool.execute('DELETE FROM sessions WHERE expires_at <= UTC_TIMESTAMP()', [])
    await pool.execute('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', [tokenHash(token), user.id, new Date(Date.now() + age)])
    sessionCookie(res, token, age)
    res.json({ user: { id: user.id, email: user.email, name: user.name } })
  })

  async function requireUser(req, res, next) {
    const token = sessionToken(req)
    if (!token) return res.status(401).json({ error: 'Vui lòng đăng nhập để tiếp tục.' })
    const [[user]] = await pool.execute(`SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()`, [tokenHash(token)])
    if (!user) return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' })
    req.user = user
    next()
  }
  router.get('/auth/me', requireUser, (req, res) => res.json({ user: req.user }))
  router.post('/auth/logout', async (req, res) => {
    const token = sessionToken(req)
    if (token) await pool.execute('DELETE FROM sessions WHERE token_hash = ?', [tokenHash(token)])
    sessionCookie(res, '', 0)
    res.sendStatus(204)
  })
  router.use('/workspace', requireUser)
  router.get('/workspace/:kind', async (req, res) => {
    const { kind } = req.params
    if (!Object.hasOwn(schemas, kind)) return res.status(404).json({ error: 'Không tìm thấy danh mục.' })
    const offset = Number(req.query.offset || 0)
    if (!Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Phân trang không hợp lệ.' })
    const [rows] = await pool.query('SELECT id, content, created_at FROM personal_records WHERE user_id = ? AND kind = ? ORDER BY created_at, id LIMIT 201 OFFSET ?', [req.user.id, kind, offset])
    res.json({ items: rows.slice(0, 200).map((row) => ({ ...row.content, id: row.id })), nextOffset: rows.length > 200 ? offset + 200 : null })
  })
  router.post('/workspace/:kind', async (req, res) => {
    const { kind } = req.params
    if (!validRecord(kind, req.body)) return res.status(400).json({ error: 'Dữ liệu không hợp lệ. Kiểm tra các trường và thời gian kết thúc.' })
    const id = randomUUID()
    await pool.execute('INSERT INTO personal_records (id, user_id, kind, content) VALUES (?, ?, ?, ?)', [id, req.user.id, kind, JSON.stringify(req.body)])
    res.status(201).json({ ...req.body, id })
  })
  router.put('/workspace/:kind/:id', async (req, res) => {
    const { kind, id } = req.params
    if (!uuid(id) || !validRecord(kind, req.body)) return res.status(400).json({ error: 'Dữ liệu cập nhật không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('UPDATE personal_records SET content = ? WHERE id = ? AND user_id = ? AND kind = ?', [JSON.stringify(req.body), id, req.user.id, kind])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy dữ liệu.' })
    res.json({ ...req.body, id })
  })
  router.delete('/workspace/:kind/:id', async (req, res) => {
    const { kind, id } = req.params
    if (!uuid(id) || !Object.hasOwn(schemas, kind)) return res.status(400).json({ error: 'Dữ liệu không hợp lệ.' })
    const [{ affectedRows }] = await pool.execute('DELETE FROM personal_records WHERE id = ? AND user_id = ? AND kind = ?', [id, req.user.id, kind])
    if (!affectedRows) return res.status(404).json({ error: 'Không tìm thấy dữ liệu.' })
    res.sendStatus(204)
  })
  return router
}
