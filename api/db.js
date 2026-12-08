import mysql from 'mysql2/promise'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')

const databaseUrl = new URL(process.env.DATABASE_URL)
if (databaseUrl.protocol !== 'mysql:') throw new Error('DATABASE_URL must use mysql://')

export const pool = mysql.createPool({
  uri: databaseUrl.href,
  connectionLimit: 5,
  connectTimeout: 10000,
  charset: 'utf8mb4',
  timezone: 'Z',
})
