import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const derive = promisify(scrypt)
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
export const tokenHash = (value) => createHash('sha256').update(value).digest('hex')
export const newToken = () => randomBytes(32).toString('hex')
export const validEmail = (value) => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
export const normalizeEmail = (value) => value.trim().toLowerCase()

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw new Error('Mật khẩu cần từ 12 đến 256 ký tự.')
  }
  const salt = randomBytes(16).toString('hex')
  const key = await derive(password, salt, 64, options)
  return `scrypt:${salt}:${key.toString('hex')}`
}

export async function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || password.length > 256) return false
  const [algorithm, salt, hex] = (encoded || '').split(':')
  if (algorithm !== 'scrypt' || !/^[a-f0-9]{32}$/.test(salt || '') || !/^[a-f0-9]{128}$/.test(hex || '')) return false
  const actual = await derive(password, salt, 64, options)
  return timingSafeEqual(actual, Buffer.from(hex, 'hex'))
}

export function sessionToken(req) {
  const match = (req.headers.cookie || '').match(/(?:^|;\s*)hamos_session=([a-f0-9]{64})(?:;|$)/)
  return match?.[1] || ''
}

export function sessionCookie(res, token, age = 12 * 60 * 60 * 1000) {
  res.cookie('hamos_session', token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax', path: '/api', maxAge: age,
  })
}

// Reserve an attempt before password hashing to bound concurrent expensive work.
export function loginLimiter() {
  const attempts = new Map()
  return (req, res, next) => {
    const now = Date.now()
    for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key)
    const key = req.ip
    const entry = attempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 }
    if (entry.count >= 10 || (!attempts.has(key) && attempts.size >= 10000)) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.until - now) / 1000))))
      return res.status(429).json({ error: 'Bạn đã thử quá nhiều lần. Vui lòng thử lại sau 15 phút.' })
    }
    entry.count++
    attempts.set(key, entry)
    next()
  }
}

// #region Shared Auth, Origin & Secret Encryption Helpers

/**
 * Tạo middleware kiểm tra origin và Content-Type cho các request ghi dữ liệu.
 * @param {string} [originsEnv] Chuỗi CORS_ORIGINS phân tách bằng dấu phẩy.
 * @returns {import('express').RequestHandler} Express middleware.
 */
export function guardWriteOrigin(originsEnv = process.env.CORS_ORIGINS || 'http://localhost:8080') {
  const allowed = new Set(originsEnv.split(',').map((v) => v.trim()).filter(Boolean))
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
    const origin = req.get('origin')
    if ((origin && !allowed.has(origin) && origin !== `${req.protocol}://${req.get('host')}`) || req.get('sec-fetch-site') === 'cross-site') {
      return res.status(403).json({ error: 'Nguồn yêu cầu không được cho phép.' })
    }
    if (!/^application\/json(?:;|$)/i.test(req.get('content-type') || '')) {
      return res.status(415).json({ error: 'Yêu cầu cần dùng application/json.' })
    }
    next()
  }
}

/**
 * Tạo middleware xác thực phiên người dùng từ cookie hamos_session trong MySQL.
 * @param {import('mysql2/promise').Pool} pool MySQL connection pool.
 * @returns {import('express').RequestHandler} Express middleware gắn req.user.
 */
export function requireSessionUser(pool) {
  return async (req, res, next) => {
    const token = sessionToken(req)
    if (!token) return res.status(401).json({ error: 'Vui lòng đăng nhập để tiếp tục.' })
    const [[user]] = await pool.execute(
      'SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()',
      [tokenHash(token)],
    )
    if (!user) return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' })
    req.user = user
    next()
  }
}

/**
 * Lấy khóa AES-256 (32 bytes) từ biến môi trường ASSET_ENCRYPTION_KEY.
 * @returns {Buffer} Buffer khóa 32 bytes.
 */
function resolveAssetKey() {
  const raw = (process.env.ASSET_ENCRYPTION_KEY || '').trim()
  if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, 'hex')
  if (process.env.NODE_ENV === 'production') {
    throw new Error('ASSET_ENCRYPTION_KEY must be a 64-character hex string in production.')
  }
  return createHash('sha256').update('hamos-dev-asset-key').digest()
}

/**
 * Mã hóa chuỗi bí mật bằng AES-256-GCM.
 * @param {string} plaintext Chuỗi cần mã hóa.
 * @returns {string} Chuỗi mã hóa dạng v1:iv:tag:cipher (hex).
 */
export function encryptSecret(plaintext) {
  if (!plaintext) return ''
  const key = resolveAssetKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`
}

/**
 * Giải mã chuỗi bí mật đã mã hóa bằng AES-256-GCM.
 * @param {string} encoded Chuỗi dạng v1:iv:tag:cipher (hex).
 * @returns {string} Chuỗi gốc đã giải mã.
 */
export function decryptSecret(encoded) {
  if (!encoded) return ''
  const [version, ivHex, tagHex, dataHex] = String(encoded).split(':')
  if (version !== 'v1' || !ivHex || !tagHex || !dataHex) throw new Error('Invalid encrypted secret format')
  const key = resolveAssetKey()
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()])
  return decrypted.toString('utf8')
}

// #endregion
