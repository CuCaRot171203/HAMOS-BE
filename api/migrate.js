import { readFile } from 'node:fs/promises'
import { pool } from './db.js'

try {
  const db = await pool.getConnection()
  try {
    const [[{ locked }]] = await db.query("SELECT GET_LOCK('hamos-project-migrations', 10) AS locked")
    if (locked !== 1) throw new Error('Could not acquire the migration lock')
    await db.query('CREATE TABLE IF NOT EXISTS hamos_migrations (version integer PRIMARY KEY) ENGINE=InnoDB')
    await db.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id varchar(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        content json NOT NULL CHECK (JSON_TYPE(content) = 'OBJECT')
      ) ENGINE=InnoDB
    `)
    await db.query(`CREATE TABLE IF NOT EXISTS users (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      email varchar(254) NOT NULL UNIQUE,
      name varchar(100) NOT NULL,
      password_hash varchar(255) CHARACTER SET ascii NOT NULL,
      created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash char(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      expires_at datetime NOT NULL,
      INDEX (expires_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS personal_records (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      kind enum('tasks', 'events', 'transactions') NOT NULL,
      content json NOT NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      INDEX user_records (user_id, kind, created_at, id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS mmo_channels (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name varchar(120) NOT NULL,
      platform enum('tiktok', 'youtube', 'facebook', 'shopee', 'other') NOT NULL,
      handle varchar(120) NOT NULL DEFAULT '',
      niche varchar(120) NOT NULL DEFAULT '',
      status enum('active', 'warming', 'shadowban', 'dead') NOT NULL DEFAULT 'active',
      followers int unsigned NOT NULL DEFAULT 0,
      notes varchar(2500) NOT NULL DEFAULT '',
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      INDEX idx_mmo_channels_user (user_id, status, created_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS mmo_campaigns (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name varchar(160) NOT NULL,
      type enum('affiliate', 'adsense', 'creator_fund', 'booking', 'other') NOT NULL,
      status enum('planning', 'running', 'paused', 'ended') NOT NULL DEFAULT 'planning',
      budget_vnd bigint unsigned NOT NULL DEFAULT 0,
      target_revenue_vnd bigint unsigned NOT NULL DEFAULT 0,
      start_date varchar(10) NOT NULL DEFAULT '',
      end_date varchar(10) NOT NULL DEFAULT '',
      notes varchar(2500) NOT NULL DEFAULT '',
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      INDEX idx_mmo_campaigns_user (user_id, status, created_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS mmo_assets (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      channel_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
      kind enum('proxy', 'account', 'affiliate_link', 'prompt', 'api_key') NOT NULL,
      label varchar(160) NOT NULL,
      public_meta json NOT NULL,
      secret_enc text NOT NULL,
      status enum('live', 'expired', 'banned') NOT NULL DEFAULT 'live',
      expires_at varchar(10) NOT NULL DEFAULT '',
      notes varchar(2500) NOT NULL DEFAULT '',
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      INDEX idx_mmo_assets_user (user_id, kind, status, created_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (channel_id) REFERENCES mmo_channels(id) ON DELETE SET NULL
    ) ENGINE=InnoDB`)
    await db.beginTransaction()
    const [applied] = await db.query('SELECT 1 FROM hamos_migrations WHERE version = 1')
    if (!applied.length) {
      const seed = JSON.parse(await readFile(new URL('./projects.seed.json', import.meta.url), 'utf8'))
      for (const { id, ...content } of seed) {
        await db.execute('INSERT INTO projects (id, content) VALUES (?, ?)', [id, JSON.stringify(content)])
      }
      await db.query('INSERT INTO hamos_migrations (version) VALUES (1)')
    }
    await db.commit()
    console.log('MySQL migration complete')
  } catch (error) {
    await db.rollback()
    throw error
  } finally {
    db.destroy()
  }
} catch (error) {
  const reason = error.code || error.message
  console.error('MySQL migration failed:', reason.replace(/mysql:\/\/\S+/gi, '[database URL]'))
  process.exitCode = 1
} finally {
  await pool.end()
}
