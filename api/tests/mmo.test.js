import test from 'node:test'
import assert from 'node:assert/strict'
import { decryptSecret, encryptSecret } from '../security.js'
import { validRecord } from '../workspace.js'
import { calculatePnl, parseAssetPayload, parseCampaignPayload, parseChannelPayload } from '../mmo.js'

test('AES-256-GCM secret encryption roundtrips and rejects tampered payload', () => {
  const secret = 'socks5://user:pass@127.0.0.1:1080'
  const encrypted = encryptSecret(secret)
  assert.ok(encrypted.startsWith('v1:'))
  assert.notEqual(encrypted, secret)
  assert.equal(decryptSecret(encrypted), secret)
  assert.equal(decryptSecret(''), '')
  const parts = encrypted.split(':')
  parts[3] = '00'.repeat(parts[3].length / 2)
  assert.throws(() => decryptSecret(parts.join(':')))
})

test('MMO payload parsers validate required fields, enums and dates', () => {
  const channel = parseChannelPayload({ name: '  Kênh Review  ', platform: 'tiktok', handle: '@review', niche: 'Tech', followers: 1200, notes: '' })
  assert.deepEqual(channel, { name: 'Kênh Review', platform: 'tiktok', handle: '@review', niche: 'Tech', status: 'active', followers: 1200, notes: '' })
  assert.equal(parseChannelPayload({ name: '', platform: 'tiktok' }), null)
  assert.equal(parseChannelPayload({ name: 'A', platform: 'invalid' }), null)

  const campaign = parseCampaignPayload({ name: 'Shopee 12.12', type: 'affiliate', status: 'running', budgetVnd: 500000, targetRevenueVnd: 2000000, startDate: '2026-12-01', endDate: '2026-12-12' })
  assert.equal(campaign.budgetVnd, 500000)
  assert.equal(parseCampaignPayload({ name: 'X', type: 'affiliate', startDate: '2026-12-10', endDate: '2026-12-01' }), null)

  const asset = parseAssetPayload({ label: 'Proxy US #1', kind: 'proxy', publicMeta: { host: '1.2.3.4', port: 8080 }, secret: 'u:p' })
  assert.equal(asset.kind, 'proxy')
  assert.equal(asset.publicMeta.port, 8080)
  assert.equal(parseAssetPayload({ label: 'Bad', kind: 'proxy', channelId: 'not-uuid' }), null)
})

test('Transactions support optional channelId and campaignId without breaking legacy payloads', () => {
  const legacy = { title: 'Lương', notes: '', type: 'income', amount: 1000000, date: '2026-12-01', category: 'Lương' }
  assert.equal(validRecord('transactions', legacy), true)
  const linked = { ...legacy, channelId: '11111111-1111-1111-1111-111111111111', campaignId: '' }
  assert.equal(validRecord('transactions', linked), true)
  assert.equal(validRecord('transactions', { ...legacy, channelId: 'bad-id' }), false)
})

test('calculatePnl computes summary, per-channel and per-campaign ROI accurately', () => {
  const ch1 = '11111111-1111-1111-1111-111111111111'
  const cp1 = '22222222-2222-2222-2222-222222222222'
  const txs = [
    { type: 'expense', amount: 200000, date: '2026-12-02', channelId: ch1, campaignId: cp1 },
    { type: 'income', amount: 500000, date: '2026-12-05', channelId: ch1, campaignId: cp1 },
    { type: 'income', amount: 100000, date: '2026-11-20', channelId: ch1 },
  ]
  const dec = calculatePnl(txs, { month: '2026-12' })
  assert.deepEqual(dec.summary, { income: 500000, expense: 200000, net: 300000, roiPercent: 150, count: 2 })
  assert.equal(dec.byChannel[ch1].net, 300000)
  assert.equal(dec.byCampaign[cp1].roiPercent, 150)
})
