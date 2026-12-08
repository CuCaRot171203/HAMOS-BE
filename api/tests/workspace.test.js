import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { hashPassword, verifyPassword } from '../security.js'
import { validRecord } from '../workspace.js'

test('Passwords use unique salted hashes and reject incorrect credentials', async () => {
  const password = 'test-only-password-123!'
  const first = await hashPassword(password)
  const second = await hashPassword(password)
  assert.notEqual(first, second)
  assert.equal(await verifyPassword(password, first), true)
  assert.equal(await verifyPassword('incorrect', first), false)
  assert.equal(await verifyPassword(password, 'bad hash'), false)
  await assert.rejects(hashPassword('short'))
})

test('Record validation rejects impossible dates, fractional money, invalid statuses and backwards events', () => {
  const task = { title: 'Test', notes: '', status: 'todo', priority: 'medium', dueDate: '2026-11-23' }
  assert.equal(validRecord('tasks', task), true)
  assert.equal(validRecord('tasks', { ...task, dueDate: '2026-02-30' }), false)
  assert.equal(validRecord('tasks', { ...task, status: 'admin' }), false)
  assert.equal(validRecord('tasks', { ...task, user_id: 'other-user' }), false)
  const transaction = { title: 'Salary', notes: '', type: 'income', amount: 10000000, category: 'Lương', date: '2026-11-23' }
  assert.equal(validRecord('transactions', transaction), true)
  for (const amount of [-1, 0, 1.5, '100', 1000000000001]) assert.equal(validRecord('transactions', { ...transaction, amount }), false)
  assert.equal(validRecord('events', { title: 'Meeting', notes: '', startsAt: '2026-11-23T12:00:00Z', endsAt: '2026-11-23T11:00:00Z' }), false)
  assert.equal(validRecord('toString', {}), false)
})

test('MySQL integration: login, protected CRUD, ownership, session revocation, CSRF and rate limiting', async () => {
  const { app } = await import('../server.js')
  const { pool } = await import('../db.js')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const root = `http://127.0.0.1:${server.address().port}/api`
  const ids = [randomUUID(), randomUUID()]
  const email = `test-${ids[0]}@example.test`
  const email2 = `test-${ids[1]}@example.test`
  const password = `Test-${randomUUID()}`
  const request = (path, method = 'GET', body, cookie = '', extra = {}) => fetch(`${root}${path}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) })
  try {
    const hash = await hashPassword(password)
    for (const [index, address] of [email, email2].entries()) await pool.execute('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)', [ids[index], address, 'Disposable test account', hash])
    assert.equal((await request('/workspace/tasks')).status, 401)
    assert.equal((await request('/auth/login', 'POST', { email, password: 'wrong' })).status, 401)
    const login = await request('/auth/login', 'POST', { email: email.toUpperCase(), password })
    assert.equal(login.status, 200)
    const header = login.headers.get('set-cookie')
    assert.match(header, /HttpOnly/)
    assert.match(header, /SameSite=Lax/)
    assert.match(header, /Path=\/api/)
    const cookie = header.split(';')[0]
    assert.equal((await (await request('/auth/me', 'GET', undefined, cookie)).json()).user.id, ids[0])
    const login2 = await request('/auth/login', 'POST', { email: email2, password })
    const cookie2 = login2.headers.get('set-cookie').split(';')[0]
    const task = { title: 'Integration task', notes: 'Disposable', status: 'todo', priority: 'high', dueDate: '2026-11-23' }
    const created = await request('/workspace/tasks', 'POST', task, cookie)
    assert.equal(created.status, 201)
    const record = await created.json()
    assert.equal((await (await request('/workspace/tasks', 'GET', undefined, cookie2)).json()).items.length, 0)
    assert.equal((await request(`/workspace/tasks/${record.id}`, 'PUT', task, cookie2)).status, 404)
    assert.equal((await request(`/workspace/tasks/${record.id}`, 'DELETE', undefined, cookie2)).status, 404)
    assert.equal((await request(`/workspace/tasks/${record.id}`, 'PUT', { ...task, status: 'done' }, cookie)).status, 200)
    assert.equal((await (await request('/workspace/tasks', 'GET', undefined, cookie)).json()).items[0].status, 'done')
    assert.equal((await request('/workspace/tasks', 'POST', task, cookie, { Origin: 'https://attacker.example' })).status, 403)
    assert.equal((await request('/workspace/tasks', 'POST', task, cookie, { Origin: 'http://localhost:8080' })).status, 201)
    assert.equal((await request('/workspace/tasks', 'POST', task, cookie, { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await request('/workspace/tasks', 'POST', { ...task, user_id: ids[1] }, cookie)).status, 400)
    assert.equal((await request('/workspace/tasks?offset=-1', 'GET', undefined, cookie)).status, 400)
    for (const [kind, content] of [
      ['events', { title: 'Meeting', notes: '', startsAt: '2026-11-23T12:00:00Z', endsAt: '2026-11-23T13:00:00Z' }],
      ['transactions', { title: 'Income', notes: '', type: 'income', amount: 12500000, date: '2026-11-23', category: 'Lương' }],
    ]) {
      const response = await request(`/workspace/${kind}`, 'POST', content, cookie)
      assert.equal(response.status, 201)
      const entry = await response.json()
      assert.equal((await request(`/workspace/${kind}/${entry.id}`, 'PUT', { ...content, title: 'Updated' }, cookie)).status, 200)
      assert.equal((await request(`/workspace/${kind}/${entry.id}`, 'DELETE', undefined, cookie)).status, 204)
    }
    const [[session]] = await pool.execute('SELECT expires_at FROM sessions WHERE user_id = ?', [ids[0]])
    assert.ok(Math.abs(session.expires_at.getTime() - Date.now() - 12 * 3600000) < 10000, 'session expiry uses UTC')
    assert.equal((await request('/auth/logout', 'POST', {}, cookie)).status, 204)
    assert.equal((await request('/auth/me', 'GET', undefined, cookie)).status, 401)
    await pool.execute('UPDATE sessions SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND) WHERE user_id = ?', [ids[1]])
    assert.equal((await request('/auth/me', 'GET', undefined, cookie2)).status, 401)
    for (let i = 0; i < 7; i++) await request('/auth/login', 'POST', { email, password: 'wrong' })
    const blocked = await request('/auth/login', 'POST', { email, password })
    assert.equal(blocked.status, 429)
    assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  } finally {
    for (const id of ids) await pool.execute('DELETE FROM users WHERE id = ?', [id])
    await new Promise((resolve) => server.close(resolve))
    await pool.end()
  }
})
