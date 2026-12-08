import test from 'node:test'
import assert from 'node:assert/strict'
import { automationRouter, isSafeExternalUrl, parseRssItems, parseRulePayload } from '../automation.js'
import { newToken } from '../security.js'
import { createMockPool, startTestServer } from './mockPool.js'

test('Automation SSRF guard and rule/RSS parsers validate safely', () => {
  assert.equal(isSafeExternalUrl('https://youtube.com/feeds/videos.xml?channel_id=123'), 'https://youtube.com/feeds/videos.xml?channel_id=123')
  assert.equal(isSafeExternalUrl('http://127.0.0.1:3000/secret'), null)
  assert.equal(isSafeExternalUrl('http://192.168.1.1/admin'), null)
  assert.equal(isSafeExternalUrl('http://169.254.169.254/latest/meta-data/'), null)

  const rule = parseRulePayload({
    name: 'RSS -> Content',
    triggerType: 'rss_feed',
    triggerConfig: { feedUrl: 'https://example.com/rss.xml', intervalMinutes: 15 },
    actionType: 'create_content_card',
    actionConfig: {},
  })
  assert.equal(rule.name, 'RSS -> Content')
  assert.equal(parseRulePayload({ name: 'Bad', triggerType: 'rss_feed', triggerConfig: { feedUrl: 'http://localhost/rss' }, actionType: 'create_task' }), null)
  assert.equal(parseRulePayload({ name: 'Bad Discord', triggerType: 'schedule', actionType: 'notify_discord', actionConfig: { webhookUrl: 'https://evil.example/hook' } }), null)

  const rssXml = `<rss><channel><item><title><![CDATA[Video Mới]]></title><link>https://example.com/v1</link></item></channel></rss>`
  const items = parseRssItems(rssXml)
  assert.equal(items.length, 1)
  assert.equal(items[0].title, 'Video Mới')
  assert.equal(items[0].link, 'https://example.com/v1')
})

test('HTTP automation: /api/automation enforces auth, CRUD, toggle, manual run, logs and isolation', async () => {
  const token1 = newToken()
  const token2 = newToken()
  const pool = createMockPool({ sessions: [[token1, 'user-1'], [token2, 'user-2']] })
  const srv = await startTestServer('/api/automation', automationRouter(pool))
  try {
    const unauth = await srv.request('/api/automation/rules')
    assert.equal(unauth.status, 401)

    const h1 = { 'Content-Type': 'application/json', Cookie: `hamos_session=${token1}` }
    const h2 = { 'Content-Type': 'application/json', Cookie: `hamos_session=${token2}` }

    // 1. Create rule (video_job_done -> create_content_card) & mask botToken
    const cRes = await srv.request('/api/automation/rules', {
      method: 'POST', headers: h1,
      body: JSON.stringify({
        name: 'Tự tạo thẻ Content',
        triggerType: 'video_job_done',
        triggerConfig: {},
        actionType: 'create_content_card',
        actionConfig: { title: 'Video tự động', botToken: 'secret-token' },
      }),
    })
    assert.equal(cRes.status, 201)
    const rule = await cRes.json()
    assert.equal(rule.actionConfig.botToken, '••••••••')

    // 2. Toggle enabled
    const tRes = await srv.request(`/api/automation/rules/${rule.id}/toggle`, {
      method: 'PATCH', headers: h1, body: JSON.stringify({ enabled: false }),
    })
    assert.equal(tRes.status, 200)
    assert.equal((await tRes.json()).enabled, false)

    // 3. Manual run -> creates content_item + automation_log
    const runRes = await srv.request(`/api/automation/rules/${rule.id}/run`, {
      method: 'POST', headers: h1, body: '{}',
    })
    assert.equal(runRes.status, 200)
    assert.equal((await runRes.json()).status, 'success')
    assert.equal(pool.store.content_items.size, 1)

    const logsRes = await srv.request('/api/automation/logs', { headers: { Cookie: `hamos_session=${token1}` } })
    assert.equal(logsRes.status, 200)
    assert.equal((await logsRes.json()).items.length, 1)

    // 4. Cross-user isolation -> 404
    const crossDel = await srv.request(`/api/automation/rules/${rule.id}`, { method: 'DELETE', headers: h2 })
    assert.equal(crossDel.status, 404)

    // 5. Delete rule
    const delRes = await srv.request(`/api/automation/rules/${rule.id}`, { method: 'DELETE', headers: h1 })
    assert.equal(delRes.status, 204)
  } finally {
    await srv.close()
  }
})
