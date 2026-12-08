import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { pool } from './db.js'
import { hashPassword, normalizeEmail, validEmail } from './security.js'

// No password in shell arguments, command history, logs, or tracked files.
let muted = false
const output = new Writable({ write(chunk, _encoding, callback) { if (!muted) process.stdout.write(chunk); callback() } })
const terminal = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) })
try {
  const email = normalizeEmail(await terminal.question('Email: '))
  const name = (await terminal.question('Tên hiển thị: ')).trim()
  if (!validEmail(email) || !name || name.length > 100) throw new Error('Email hoặc tên không hợp lệ.')
  process.stdout.write('Mật khẩu (12–256 ký tự, không hiển thị): ')
  muted = true
  const password = await terminal.question('')
  muted = false
  process.stdout.write('\n')
  const hash = await hashPassword(password)
  await pool.execute('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)', [randomUUID(), email, name, hash])
  console.log('Đã tạo tài khoản. Đăng nhập tại http://localhost:8080/login')
} catch (error) {
  muted = false
  console.error(error.code === 'ER_DUP_ENTRY' ? 'Email đã được sử dụng.' : error.code || error.message)
  process.exitCode = 1
} finally {
  terminal.close()
  await pool.end()
}
