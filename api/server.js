import { createHash, timingSafeEqual } from 'node:crypto'
import cors from 'cors'
import express from 'express'
import { pool } from './db.js'
import { workspaceRouter } from './workspace.js'
import { mmoRouter } from './mmo.js'
import { contentRouter } from './content.js'
import { videoRouter } from './video.js'
import { startVideoWorker } from './videoWorker.js'
import { automationRouter, startAutomationScheduler } from './automation.js'
import { fileURLToPath } from 'node:url'

export const app = express()
const origins = (process.env.CORS_ORIGINS || 'http://localhost:8080').split(',').map((origin) => origin.trim())
const slug = /^[a-z0-9]+(-[a-z0-9]+)*$/
const isId = (value) => typeof value === 'string' && value.length <= 64 && slug.test(value)
const isText = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 2500
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = (value) => createHash('sha256').update(value).digest()
const admin = process.env.ADMIN_TOKEN
const adminDigest = admin ? digest(`Bearer ${admin}`) : null
const fields = {
  position: (value) => Number.isInteger(value) && value >= 1 && value <= 9999,
  artwork: (value) => ['form', 'matcha', 'orbit'].includes(value),
  featured: (value) => typeof value === 'boolean',
  technologies: (value) => Array.isArray(value) && value.length <= 20 && value.every(isText),
  translations: (value) => isObject(value) && ['vi', 'en'].every((locale) =>
    isObject(value[locale]) && ['title', 'category', 'description', 'scope'].every((key) => isText(value[locale][key])),
  ),
}

function validContent(content, partial = false) {
  const keys = Object.keys(content)
  return (partial ? keys.length > 0 : keys.length === Object.keys(fields).length) &&
    keys.every((key) => Object.hasOwn(fields, key) && fields[key](content[key]))
}

function requireAdmin(req, res, next) {
  if (!adminDigest || !timingSafeEqual(adminDigest, digest(req.get('authorization') || ''))) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  next()
}

const toProject = ({ id, content }) => ({ ...content, id })
const json = express.json({ limit: '32kb' })

app.disable('x-powered-by')
app.use(cors({ credentials: true, origin: (origin, done) => done(null, Boolean(origin && origins.includes(origin))) }))
app.get('/health', (_req, res) => res.json({ status: 'ok' }))
const isMain = process.argv[1] === fileURLToPath(import.meta.url)
const videoWorker = isMain ? startVideoWorker(pool) : { notify: () => {} }
if (isMain) startAutomationScheduler(pool, videoWorker)
app.use('/api/mmo', mmoRouter(pool))
app.use('/api/content', contentRouter(pool))
app.use('/api/video', videoRouter(pool, videoWorker))
app.use('/api/automation', automationRouter(pool, videoWorker))
app.use('/api', workspaceRouter(pool))

app.get('/api/projects', async (_req, res) => {
  const [rows] = await pool.query("SELECT id, content FROM projects ORDER BY CAST(content->>'$.position' AS UNSIGNED), id")
  res.json(rows.map(toProject))
})

app.post('/api/projects', requireAdmin, json, async (req, res) => {
  if (!isObject(req.body)) return res.status(400).json({ error: 'Expected a JSON object' })
  const { id, ...content } = req.body
  if (!isId(id) || !validContent(content)) return res.status(400).json({ error: 'Invalid project' })
  try {
    await pool.execute('INSERT INTO projects (id, content) VALUES (?, ?)', [id, JSON.stringify(content)])
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Project ID already exists' })
    throw error
  }
  res.status(201).json(toProject({ id, content }))
})

app.patch('/api/projects/:id', requireAdmin, json, async (req, res) => {
  if (!isId(req.params.id) || !isObject(req.body) || !validContent(req.body, true)) {
    return res.status(400).json({ error: 'Invalid project update' })
  }
  const db = await pool.getConnection()
  const { id } = req.params
  try {
    await db.beginTransaction()
    const [[project]] = await db.execute('SELECT content FROM projects WHERE id = ? FOR UPDATE', [id])
    if (!project) {
      await db.rollback()
      return res.status(404).json({ error: 'Project not found' })
    }
    const content = { ...project.content, ...req.body }
    await db.execute('UPDATE projects SET content = ? WHERE id = ?', [JSON.stringify(content), id])
    await db.commit()
    res.json(toProject({ id, content }))
  } catch (error) {
    await db.rollback()
    throw error
  } finally {
    db.release()
  }
})

app.delete('/api/projects/:id', requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid project ID' })
  const [{ affectedRows }] = await pool.execute('DELETE FROM projects WHERE id = ?', [req.params.id])
  if (!affectedRows) return res.status(404).json({ error: 'Project not found' })
  res.sendStatus(204)
})

app.use((_req, res) => res.status(404).json({ error: 'Route not found' }))
app.use((error, _req, res, _next) => {
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' })
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' })
  console.error('Request failed:', error.code || error.name)
  res.status(500).json({ error: 'Internal server error' })
})

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000)
  const server = app.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`HAMOS API listening on port ${port}`))
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => server.close(() => void pool.end()))
  }
}
