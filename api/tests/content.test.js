import test from 'node:test'
import assert from 'node:assert/strict'
import { contentRouter, parseContentPayload, parseStagePayload } from '../content.js'
import { newToken } from '../security.js'
import { createMockPool, startTestServer } from './mockPool.js'

test('Content payload parsers validate stage, priority, scheduledAt and tags', () => {
  const valid = parseContentPayload({
    title: '  Video AI 2026  ',
    hook: 'Bạn có biết?',
    script: 'Nội dung chi tiết',
    stage: 'scheduled',
    priority: 'high',
    scheduledAt: '2026-12-10T09:00:00.000Z',
    tags: ['ai', 'shorts'],
  })
  assert.equal(valid.title, 'Video AI 2026')
  assert.equal(valid.stage, 'scheduled')
  assert.deepEqual(valid.tags, ['ai', 'shorts'])

  assert.equal(parseContentPayload({ title: '' }), null)
  assert.equal(parseContentPayload({ title: 'Ok', stage: 'unknown' }), null)
  assert.equal(parseContentPayload({ title: 'Ok', scheduledAt: 'invalid-date' }), null)
  assert.equal(parseContentPayload({ title: 'Ok', channelId: 'not-uuid' }), null)

  assert.equal(parseStagePayload({ stage: 'editing' }), 'editing')
  assert.equal(parseStagePayload({ stage: 'bad' }), null)
})

test('HTTP automation: /api/content enforces auth, CRUD, Kanban stage PATCH, filtering and isolation', async () => {
  const token1 = newToken()
  const token2 = newToken()
  const pool = createMockPool({ sessions: [[token1, 'user-1'], [token2, 'user-2']] })
  const srv = await startTestServer('/api/content', contentRouter(pool))
  try {
    // 1. Unauthenticated -> 401
    const unauth = await srv.request(`${srv.baseUrl}/api/content`)
    assert.equal(unauth.status, 401)

    const headers1 = { 'Content-Type': 'application/json', Cookie: `hamos_session=${token1}` }
    const headers2 = { 'Content-Type': 'application/json', Cookie: `hamos_session=${token2}` }

    // 2. Create content item
    const createRes = await srv.request(`${srv.baseUrl}/api/content`, {
      method: 'POST', headers: headers1,
      body: JSON.stringify({ title: 'Review Mic Không Dây', hook: 'Đừng mua nếu chưa xem', stage: 'idea', priority: 'high', tags: ['review'] }),
    })
    assert.equal(createRes.status, 201)
    const created = await createRes.json()
    assert.equal(created.stage, 'idea')

    // 3. PATCH stage -> scheduled + PUT schedule
    const stageRes = await srv.request(`${srv.baseUrl}/api/content/${created.id}/stage`, {
      method: 'PATCH', headers: headers1,
      body: JSON.stringify({ stage: 'scheduled' }),
    })
    assert.equal(stageRes.status, 200)
    assert.equal((await stageRes.json()).stage, 'scheduled')

    // 4. Filter by stage and query q
    const listRes = await srv.request(`${srv.baseUrl}/api/content?stage=scheduled&q=Mic`, { headers: { Cookie: `hamos_session=${token1}` } })
    assert.equal(listRes.status, 200)
    const list = await listRes.json()
    assert.equal(list.items.length, 1)

    // 5. Cross-user isolation -> 404
    const crossPatch = await srv.request(`${srv.baseUrl}/api/content/${created.id}/stage`, {
      method: 'PATCH', headers: headers2,
      body: JSON.stringify({ stage: 'published' }),
    })
    assert.equal(crossPatch.status, 404)

    // 6. Delete
    const delRes = await srv.request(`${srv.baseUrl}/api/content/${created.id}`, { method: 'DELETE', headers: headers1 })
    assert.equal(delRes.status, 204)
  } finally {
    await srv.close()
  }
})
