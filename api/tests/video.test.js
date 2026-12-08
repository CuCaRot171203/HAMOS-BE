import test from 'node:test'
import assert from 'node:assert/strict'
import { newToken } from '../security.js'
import { buildFfmpegArgs } from '../videoWorker.js'
import { getIntegrationStatuses, parseBatchPayload, parsePresetPayload, parseVideoUrl, videoRouter } from '../video.js'
import { createMockPool, startTestServer } from './mockPool.js'

test('Video URL, options, batch and preset validators reject unsafe URLs and invalid ranges', () => {
  assert.equal(parseVideoUrl('https://www.tiktok.com/@demo/video/123'), 'https://www.tiktok.com/@demo/video/123')
  assert.equal(parseVideoUrl('file:///etc/passwd'), null)
  assert.equal(parseVideoUrl('javascript:alert(1)'), null)

  const batch = parseBatchPayload({
    urls: ['https://youtube.com/shorts/abc', 'https://tiktok.com/@a/video/1'],
    options: { aspectRatio: '9:16', speed: 1.1, muteOriginal: false },
  })
  assert.equal(batch.urls.length, 2)
  assert.equal(batch.options.aspectRatio, '9:16')
  assert.equal(parseBatchPayload({ urls: [] }), null)
  assert.equal(parseBatchPayload({ urls: Array.from({ length: 21 }, () => 'https://example.com/v.mp4') }), null)

  const preset = parsePresetPayload({ name: 'Shorts 9:16', options: { aspectRatio: '9:16', speed: 1 } })
  assert.equal(preset.name, 'Shorts 9:16')
  assert.equal(parsePresetPayload({ name: '' }), null)
})

test('buildFfmpegArgs uses stream copy for original and low-RAM threads/veryfast for 9:16', () => {
  const copyArgs = buildFfmpegArgs('in.mp4', 'out.mp4', { aspectRatio: 'original', speed: 1, muteOriginal: false })
  assert.ok(copyArgs.includes('-c') && copyArgs.includes('copy'))

  const cropArgs = buildFfmpegArgs('in.mp4', 'out.mp4', { aspectRatio: '9:16', speed: 1.2, muteOriginal: true })
  assert.ok(cropArgs.includes('-threads'))
  assert.ok(cropArgs.includes('veryfast'))
  assert.ok(cropArgs.includes('-an'))
})

test('getIntegrationStatuses exposes API key slot statuses without leaking secret values', () => {
  const items = getIntegrationStatuses()
  const names = items.map((i) => i.envName)
  assert.ok(names.includes('OPENAI_API_KEY'))
  assert.ok(names.includes('ELEVENLABS_API_KEY'))
  assert.ok(names.includes('RAPIDAPI_KEY'))
  for (const item of items) {
    assert.equal(typeof item.configured, 'boolean')
    assert.equal('value' in item, false)
  }
})

test('HTTP automation: /api/video enforces auth, batch queue, cancel/retry, presets, integrations, to-content and isolation', async () => {
  const token1 = newToken()
  const token2 = newToken()
  let notified = 0
  const pool = createMockPool({ sessions: [[token1, 'user-1'], [token2, 'user-2']] })
  const srv = await startTestServer('/api/video', videoRouter(pool, { notify: () => { notified += 1 } }))
  try {
    const unauth = await srv.request('/api/video/jobs')
    assert.equal(unauth.status, 401)

    const h1 = { 'Content-Type': 'application/json', Cookie: `hamos_session=${token1}` }
    const h2 = { 'Content-Type': 'application/json', Cookie: `hamos_session=${token2}` }

    // 1. Integrations check
    const intRes = await srv.request('/api/video/integrations', { headers: { Cookie: `hamos_session=${token1}` } })
    assert.equal(intRes.status, 200)
    assert.ok((await intRes.json()).items.some((i) => i.envName === 'OPENAI_API_KEY'))

    // 2. Preset CRUD
    const pRes = await srv.request('/api/video/presets', {
      method: 'POST', headers: h1,
      body: JSON.stringify({ name: 'TikTok 9:16', options: { aspectRatio: '9:16', speed: 1.1, muteOriginal: false } }),
    })
    assert.equal(pRes.status, 201)
    const preset = await pRes.json()

    // 3. Batch create -> wakes worker
    const bRes = await srv.request('/api/video/jobs/batch', {
      method: 'POST', headers: h1,
      body: JSON.stringify({ urls: ['https://tiktok.com/@a/video/1', 'https://youtube.com/shorts/2'], presetId: preset.id, options: preset.options }),
    })
    assert.equal(bRes.status, 201)
    const { items: jobs } = await bRes.json()
    assert.equal(jobs.length, 2)
    assert.equal(notified, 1)

    // 4. Cancel & Retry
    const cRes = await srv.request(`/api/video/jobs/${jobs[0].id}/cancel`, { method: 'POST', headers: h1, body: '{}' })
    assert.equal(cRes.status, 200)
    assert.equal((await cRes.json()).status, 'canceled')

    const rRes = await srv.request(`/api/video/jobs/${jobs[0].id}/retry`, { method: 'POST', headers: h1, body: '{}' })
    assert.equal(rRes.status, 200)
    assert.equal((await rRes.json()).status, 'queued')
    assert.equal(notified, 2)

    // 5. Push to Content Board
    const tcRes = await srv.request(`/api/video/jobs/${jobs[0].id}/to-content`, { method: 'POST', headers: h1, body: '{}' })
    assert.equal(tcRes.status, 201)
    const { contentItemId } = await tcRes.json()
    assert.ok(pool.store.content_items.has(contentItemId))

    // 6. Cross-user isolation -> 404
    const crossDel = await srv.request(`/api/video/jobs/${jobs[0].id}`, { method: 'DELETE', headers: h2 })
    assert.equal(crossDel.status, 404)

    // 7. Delete job
    const delRes = await srv.request(`/api/video/jobs/${jobs[0].id}`, { method: 'DELETE', headers: h1 })
    assert.equal(delRes.status, 204)
  } finally {
    await srv.close()
  }
})
