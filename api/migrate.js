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
    await db.query(`CREATE TABLE IF NOT EXISTS content_items (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      channel_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
      campaign_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
      title varchar(200) NOT NULL,
      hook varchar(500) NOT NULL DEFAULT '',
      script text NOT NULL,
      source_url varchar(1000) NOT NULL DEFAULT '',
      output_url varchar(1000) NOT NULL DEFAULT '',
      stage enum('idea', 'sourcing', 'editing', 'scheduled', 'published') NOT NULL DEFAULT 'idea',
      priority enum('low', 'medium', 'high') NOT NULL DEFAULT 'medium',
      scheduled_at varchar(30) NOT NULL DEFAULT '',
      published_url varchar(1000) NOT NULL DEFAULT '',
      tags json NOT NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      INDEX idx_content_user_stage (user_id, stage, created_at),
      INDEX idx_content_schedule (user_id, scheduled_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (channel_id) REFERENCES mmo_channels(id) ON DELETE SET NULL,
      FOREIGN KEY (campaign_id) REFERENCES mmo_campaigns(id) ON DELETE SET NULL
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS video_presets (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name varchar(120) NOT NULL,
      options json NOT NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      INDEX idx_video_presets_user (user_id, created_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS video_jobs (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      content_item_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
      preset_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
      source_url varchar(1000) NOT NULL,
      options json NOT NULL,
      status enum('queued', 'downloading', 'processing', 'done', 'failed', 'canceled', 'expired') NOT NULL DEFAULT 'queued',
      progress tinyint unsigned NOT NULL DEFAULT 0,
      attempts tinyint unsigned NOT NULL DEFAULT 0,
      max_attempts tinyint unsigned NOT NULL DEFAULT 2,
      output_path varchar(500) NOT NULL DEFAULT '',
      output_meta json NOT NULL,
      error_message varchar(1000) NOT NULL DEFAULT '',
      expires_at timestamp(3) NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      INDEX idx_video_jobs_user (user_id, created_at),
      INDEX idx_video_jobs_queue (status, updated_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (content_item_id) REFERENCES content_items(id) ON DELETE SET NULL,
      FOREIGN KEY (preset_id) REFERENCES video_presets(id) ON DELETE SET NULL
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS automation_rules (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name varchar(160) NOT NULL,
      enabled tinyint(1) NOT NULL DEFAULT 1,
      trigger_type enum('rss_feed', 'schedule', 'video_job_done', 'webhook') NOT NULL,
      trigger_config json NOT NULL,
      action_type enum('create_video_job', 'create_content_card', 'create_task', 'notify_telegram', 'notify_discord') NOT NULL,
      action_config json NOT NULL,
      last_run_at timestamp(3) NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      INDEX idx_automation_user (user_id, enabled, created_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`)
    await db.query(`CREATE TABLE IF NOT EXISTS automation_logs (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      rule_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      user_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      status enum('success', 'error') NOT NULL,
      summary varchar(1000) NOT NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      INDEX idx_automation_logs_user (user_id, created_at),
      FOREIGN KEY (rule_id) REFERENCES automation_rules(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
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
