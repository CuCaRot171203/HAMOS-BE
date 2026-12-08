import express from 'express'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tokenHash } from '../security.js'

// #region Base Helpers

/**
 * Tạo một MySQL mock pool nhẹ trong bộ nhớ để chạy automation test cho Express Router.
 * Hỗ trợ sessions, mmo_channels, mmo_campaigns, mmo_assets, content_items và personal_records.
 * @param {object} [seed] Dữ liệu khởi tạo tùy chọn.
 * @returns {object} Mock pool có query/execute và store nội bộ.
 */
export function createMockPool(seed = {}) {
  const store = {
    users: new Map(seed.users || [['user-1', { id: 'user-1', email: 'u1@test.local', name: 'User 1' }], ['user-2', { id: 'user-2', email: 'u2@test.local', name: 'User 2' }]]),
    sessions: new Map(),
    mmo_channels: new Map(),
    mmo_campaigns: new Map(),
    mmo_assets: new Map(),
    content_items: new Map(),
    video_presets: new Map(),
    video_jobs: new Map(),
    automation_rules: new Map(),
    automation_logs: new Map(),
    personal_records: new Map(),
  }

  for (const [token, userId] of seed.sessions || []) {
    store.sessions.set(tokenHash(token), userId)
  }

  async function runSql(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim()

    if (q.startsWith('SELECT u.id, u.email, u.name FROM sessions')) {
      const userId = store.sessions.get(params[0])
      const user = userId ? store.users.get(userId) : null
      return [user ? [user] : []]
    }

    if (q.startsWith('SELECT id FROM mmo_channels WHERE id = ? AND user_id = ?')) {
      const row = store.mmo_channels.get(params[0])
      return [row && row.user_id === params[1] ? [{ id: row.id }] : []]
    }
    if (q.startsWith('SELECT id FROM mmo_campaigns WHERE id = ? AND user_id = ?')) {
      const row = store.mmo_campaigns.get(params[0])
      return [row && row.user_id === params[1] ? [{ id: row.id }] : []]
    }

    // mmo_channels
    if (q.startsWith('SELECT * FROM mmo_channels WHERE user_id = ? ORDER BY')) {
      return [[...store.mmo_channels.values()].filter((r) => r.user_id === params[0])]
    }
    if (q.startsWith('SELECT * FROM mmo_channels WHERE id = ? AND user_id = ?')) {
      const row = store.mmo_channels.get(params[0])
      return [row && row.user_id === params[1] ? [row] : []]
    }
    if (q.startsWith('INSERT INTO mmo_channels')) {
      const [id, user_id, name, platform, handle, niche, status, followers, notes] = params
      store.mmo_channels.set(id, { id, user_id, name, platform, handle, niche, status, followers, notes, created_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE mmo_channels SET')) {
      const [name, platform, handle, niche, status, followers, notes, id, user_id] = params
      const cur = store.mmo_channels.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.mmo_channels.set(id, { ...cur, name, platform, handle, niche, status, followers, notes })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('DELETE FROM mmo_channels WHERE id = ? AND user_id = ?')) {
      const cur = store.mmo_channels.get(params[0])
      if (!cur || cur.user_id !== params[1]) return [{ affectedRows: 0 }]
      store.mmo_channels.delete(params[0])
      return [{ affectedRows: 1 }]
    }

    // mmo_campaigns
    if (q.startsWith('SELECT * FROM mmo_campaigns WHERE user_id = ? ORDER BY')) {
      return [[...store.mmo_campaigns.values()].filter((r) => r.user_id === params[0])]
    }
    if (q.startsWith('SELECT * FROM mmo_campaigns WHERE id = ? AND user_id = ?')) {
      const row = store.mmo_campaigns.get(params[0])
      return [row && row.user_id === params[1] ? [row] : []]
    }
    if (q.startsWith('INSERT INTO mmo_campaigns')) {
      const [id, user_id, name, type, status, budget_vnd, target_revenue_vnd, start_date, end_date, notes] = params
      store.mmo_campaigns.set(id, { id, user_id, name, type, status, budget_vnd, target_revenue_vnd, start_date, end_date, notes, created_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE mmo_campaigns SET')) {
      const [name, type, status, budget_vnd, target_revenue_vnd, start_date, end_date, notes, id, user_id] = params
      const cur = store.mmo_campaigns.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.mmo_campaigns.set(id, { ...cur, name, type, status, budget_vnd, target_revenue_vnd, start_date, end_date, notes })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('DELETE FROM mmo_campaigns WHERE id = ? AND user_id = ?')) {
      const cur = store.mmo_campaigns.get(params[0])
      if (!cur || cur.user_id !== params[1]) return [{ affectedRows: 0 }]
      store.mmo_campaigns.delete(params[0])
      return [{ affectedRows: 1 }]
    }

    // mmo_assets
    if (q.startsWith('SELECT * FROM mmo_assets WHERE user_id = ? ORDER BY')) {
      return [[...store.mmo_assets.values()].filter((r) => r.user_id === params[0])]
    }
    if (q.startsWith('SELECT * FROM mmo_assets WHERE id = ? AND user_id = ?')) {
      const row = store.mmo_assets.get(params[0])
      return [row && row.user_id === params[1] ? [row] : []]
    }
    if (q.startsWith('SELECT secret_enc FROM mmo_assets WHERE id = ? AND user_id = ?')) {
      const row = store.mmo_assets.get(params[0])
      return [row && row.user_id === params[1] ? [{ secret_enc: row.secret_enc }] : []]
    }
    if (q.startsWith('INSERT INTO mmo_assets')) {
      const [id, user_id, channel_id, kind, label, public_meta, secret_enc, status, expires_at, notes] = params
      store.mmo_assets.set(id, { id, user_id, channel_id, kind, label, public_meta, secret_enc, status, expires_at, notes, created_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE mmo_assets SET')) {
      const [channel_id, kind, label, public_meta, secret_enc, status, expires_at, notes, id, user_id] = params
      const cur = store.mmo_assets.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.mmo_assets.set(id, { ...cur, channel_id, kind, label, public_meta, secret_enc, status, expires_at, notes })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('DELETE FROM mmo_assets WHERE id = ? AND user_id = ?')) {
      const cur = store.mmo_assets.get(params[0])
      if (!cur || cur.user_id !== params[1]) return [{ affectedRows: 0 }]
      store.mmo_assets.delete(params[0])
      return [{ affectedRows: 1 }]
    }

    // personal_records (transactions for PnL)
    if (q.startsWith("SELECT content FROM personal_records WHERE user_id = ? AND kind = 'transactions'")) {
      return [[...store.personal_records.values()].filter((r) => r.user_id === params[0] && r.kind === 'transactions').map((r) => ({ content: r.content }))]
    }
    if (q.startsWith("INSERT INTO personal_records (id, user_id, kind, content)")) {
      const [id, user_id, content] = params
      store.personal_records.set(id, { id, user_id, kind: 'tasks', content: JSON.parse(content) })
      return [{ affectedRows: 1 }]
    }

    // content_items
    if (q.startsWith('SELECT * FROM content_items WHERE user_id = ?')) {
      let rows = [...store.content_items.values()].filter((r) => r.user_id === params[0])
      let idx = 1
      if (q.includes('channel_id = ?')) { rows = rows.filter((r) => r.channel_id === params[idx++]) }
      if (q.includes('campaign_id = ?')) { rows = rows.filter((r) => r.campaign_id === params[idx++]) }
      if (q.includes('stage = ?')) { rows = rows.filter((r) => r.stage === params[idx++]) }
      if (q.includes('title LIKE ?')) {
        const needle = params[idx++].replace(/%/g, '').toLowerCase()
        idx++
        rows = rows.filter((r) => r.title.toLowerCase().includes(needle) || r.hook.toLowerCase().includes(needle))
      }
      return [rows]
    }
    if (q.startsWith('SELECT id FROM content_items WHERE id = ? AND user_id = ?')) {
      const row = store.content_items.get(params[0])
      return [row && row.user_id === params[1] ? [{ id: row.id }] : []]
    }
    if (q.startsWith('SELECT * FROM content_items WHERE id = ? AND user_id = ?')) {
      const row = store.content_items.get(params[0])
      return [row && row.user_id === params[1] ? [row] : []]
    }
    if (q.startsWith('INSERT INTO content_items')) {
      const [id, user_id, channel_id, campaign_id, title, hook, script, source_url, output_url, stage, priority, scheduled_at, published_url, tags] = params
      store.content_items.set(id, { id, user_id, channel_id, campaign_id, title, hook, script, source_url, output_url, stage, priority, scheduled_at, published_url, tags, created_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE content_items SET channel_id = ?')) {
      const [channel_id, campaign_id, title, hook, script, source_url, output_url, stage, priority, scheduled_at, published_url, tags, id, user_id] = params
      const cur = store.content_items.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.content_items.set(id, { ...cur, channel_id, campaign_id, title, hook, script, source_url, output_url, stage, priority, scheduled_at, published_url, tags })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE content_items SET stage = ? WHERE id = ? AND user_id = ?')) {
      const [stage, id, user_id] = params
      const cur = store.content_items.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.content_items.set(id, { ...cur, stage })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('DELETE FROM content_items WHERE id = ? AND user_id = ?')) {
      const cur = store.content_items.get(params[0])
      if (!cur || cur.user_id !== params[1]) return [{ affectedRows: 0 }]
      store.content_items.delete(params[0])
      return [{ affectedRows: 1 }]
    }

    // video_presets
    if (q.startsWith('SELECT * FROM video_presets WHERE user_id = ? ORDER BY')) {
      return [[...store.video_presets.values()].filter((r) => r.user_id === params[0])]
    }
    if (q.startsWith('SELECT id FROM video_presets WHERE id = ? AND user_id = ?')) {
      const row = store.video_presets.get(params[0])
      return [row && row.user_id === params[1] ? [{ id: row.id }] : []]
    }
    if (q.startsWith('SELECT * FROM video_presets WHERE id = ? AND user_id = ?')) {
      const row = store.video_presets.get(params[0])
      return [row && row.user_id === params[1] ? [row] : []]
    }
    if (q.startsWith('INSERT INTO video_presets')) {
      const [id, user_id, name, options] = params
      store.video_presets.set(id, { id, user_id, name, options, created_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE video_presets SET name = ?, options = ? WHERE id = ? AND user_id = ?')) {
      const [name, options, id, user_id] = params
      const cur = store.video_presets.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.video_presets.set(id, { ...cur, name, options })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('DELETE FROM video_presets WHERE id = ? AND user_id = ?')) {
      const cur = store.video_presets.get(params[0])
      if (!cur || cur.user_id !== params[1]) return [{ affectedRows: 0 }]
      store.video_presets.delete(params[0])
      return [{ affectedRows: 1 }]
    }

    // video_jobs
    if (q.startsWith('SELECT * FROM video_jobs WHERE user_id = ? ORDER BY')) {
      return [[...store.video_jobs.values()].filter((r) => r.user_id === params[0])]
    }
    if (q.startsWith('SELECT * FROM video_jobs WHERE id = ? AND user_id = ?')) {
      const row = store.video_jobs.get(params[0])
      return [row && row.user_id === params[1] ? [row] : []]
    }
    if (q.startsWith('SELECT output_path FROM video_jobs WHERE id = ? AND user_id = ?')) {
      const row = store.video_jobs.get(params[0])
      return [row && row.user_id === params[1] ? [{ output_path: row.output_path }] : []]
    }
    if (q.startsWith('INSERT INTO video_jobs')) {
      const [id, user_id, preset_id, source_url, options, output_meta] = params
      store.video_jobs.set(id, { id, user_id, content_item_id: null, preset_id, source_url, options, status: 'queued', progress: 0, attempts: 0, max_attempts: 2, output_path: '', output_meta, error_message: '', expires_at: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith("UPDATE video_jobs SET status = 'canceled'")) {
      const [id, user_id] = params
      const cur = store.video_jobs.get(id)
      if (!cur || cur.user_id !== user_id || cur.status !== 'queued') return [{ affectedRows: 0 }]
      store.video_jobs.set(id, { ...cur, status: 'canceled', progress: 0 })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith("UPDATE video_jobs SET status = 'queued'")) {
      const [id, user_id] = params
      const cur = store.video_jobs.get(id)
      if (!cur || cur.user_id !== user_id || !['failed', 'canceled'].includes(cur.status)) return [{ affectedRows: 0 }]
      store.video_jobs.set(id, { ...cur, status: 'queued', progress: 0, attempts: 0, error_message: '' })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE video_jobs SET content_item_id = ? WHERE id = ? AND user_id = ?')) {
      const [content_item_id, id, user_id] = params
      const cur = store.video_jobs.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.video_jobs.set(id, { ...cur, content_item_id })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('DELETE FROM video_jobs WHERE id = ? AND user_id = ?')) {
      const cur = store.video_jobs.get(params[0])
      if (!cur || cur.user_id !== params[1]) return [{ affectedRows: 0 }]
      store.video_jobs.delete(params[0])
      return [{ affectedRows: 1 }]
    }

    // automation_rules & automation_logs
    if (q.startsWith('SELECT * FROM automation_rules WHERE user_id = ? ORDER BY')) {
      return [[...store.automation_rules.values()].filter((r) => r.user_id === params[0])]
    }
    if (q.startsWith('SELECT * FROM automation_rules WHERE id = ? AND user_id = ?')) {
      const row = store.automation_rules.get(params[0])
      return [row && row.user_id === params[1] ? [row] : []]
    }
    if (q.startsWith('INSERT INTO automation_rules')) {
      const [id, user_id, name, enabled, trigger_type, trigger_config, action_type, action_config] = params
      store.automation_rules.set(id, { id, user_id, name, enabled, trigger_type, trigger_config, action_type, action_config, last_run_at: null, created_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE automation_rules SET name = ?')) {
      const [name, enabled, trigger_type, trigger_config, action_type, action_config, id, user_id] = params
      const cur = store.automation_rules.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.automation_rules.set(id, { ...cur, name, enabled, trigger_type, trigger_config, action_type, action_config })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE automation_rules SET enabled = ? WHERE id = ? AND user_id = ?')) {
      const [enabled, id, user_id] = params
      const cur = store.automation_rules.get(id)
      if (!cur || cur.user_id !== user_id) return [{ affectedRows: 0 }]
      store.automation_rules.set(id, { ...cur, enabled })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('UPDATE automation_rules SET last_run_at = UTC_TIMESTAMP(3) WHERE id = ?')) {
      const cur = store.automation_rules.get(params[0])
      if (cur) store.automation_rules.set(params[0], { ...cur, last_run_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('DELETE FROM automation_rules WHERE id = ? AND user_id = ?')) {
      const cur = store.automation_rules.get(params[0])
      if (!cur || cur.user_id !== params[1]) return [{ affectedRows: 0 }]
      store.automation_rules.delete(params[0])
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('SELECT * FROM automation_logs WHERE user_id = ? ORDER BY')) {
      return [[...store.automation_logs.values()].filter((r) => r.user_id === params[0])]
    }
    if (q.startsWith('INSERT INTO automation_logs')) {
      const [id, rule_id, user_id, status, summary] = params
      store.automation_logs.set(id, { id, rule_id, user_id, status, summary, created_at: new Date().toISOString() })
      return [{ affectedRows: 1 }]
    }

    throw new Error(`Unhandled mock SQL: ${q}`)
  }

  return { store, query: runSql, execute: runSql }
}

/**
 * Tạo client kiểm thử Express trong bộ nhớ (không cần mở cổng TCP),
 * mô phỏng đầy đủ request/response, headers, cookies và JSON body.
 * @param {string} mountPath Đường dẫn mount router.
 * @param {import('express').Router} router Express Router cần test.
 * @returns {{ request: (url: string, init?: object) => Promise<{ status: number, json: () => Promise<any> }>, close: () => Promise<void> }} Test client.
 */
export async function startTestServer(mountPath, router) {
  const app = express()
  app.use(mountPath, router)

  async function request(path, init = {}) {
    const url = path.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')
    const method = (init.method || 'GET').toUpperCase()
    const rawHeaders = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]))
    const bodyText = typeof init.body === 'string' ? init.body : ''

    const sock = Object.assign(new PassThrough(), { remoteAddress: '127.0.0.1' })
    const req = new PassThrough()
    Object.assign(req, {
      url,
      originalUrl: url,
      method,
      headers: { host: 'localhost:3000', ...rawHeaders, 'content-length': String(Buffer.byteLength(bodyText)) },
      socket: sock,
      connection: sock,
      httpVersion: '1.1',
    })
    if (bodyText) req.end(bodyText)
    else req.end()

    return new Promise((resolve, reject) => {
      const chunks = []
      const resHeaders = {}
      const res = new EventEmitter()
      Object.assign(res, {
        statusCode: 200,
        headersSent: false,
        setHeader(name, val) { resHeaders[name.toLowerCase()] = val },
        getHeader(name) { return resHeaders[name.toLowerCase()] },
        getHeaders() { return resHeaders },
        removeHeader(name) { delete resHeaders[name.toLowerCase()] },
        writeHead(code, hdrs = {}) {
          res.statusCode = code
          for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v
          res.headersSent = true
        },
        write(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true },
        end(chunk) {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          res.headersSent = true
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode,
            headers: resHeaders,
            json: async () => (text ? JSON.parse(text) : null),
          })
        },
      })
      app.handle(req, res, (err) => (err ? reject(err) : res.end()))
    })
  }

  return {
    baseUrl: '',
    request,
    close: async () => {},
  }
}

// #endregion
