import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateGuildConfig } from './config.js';

export function openDatabase(path) {
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at INTEGER NOT NULL
        );
    `);

    let currentVersion = db.prepare(`
        SELECT MAX(version) AS version FROM schema_migrations
    `).get().version ?? 0;
    if (currentVersion < 1) {
        transaction(db, () => {
            db.exec(`
        CREATE TABLE IF NOT EXISTS guild_settings (
            guild_id TEXT NOT NULL,
            setting_key TEXT NOT NULL,
            setting_value TEXT NOT NULL,
            updated_by TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, setting_key)
        );

        CREATE TABLE IF NOT EXISTS qualifications (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            tier INTEGER NOT NULL CHECK (tier BETWEEN 1 AND 3),
            source TEXT NOT NULL,
            reason TEXT NOT NULL,
            granted_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id, tier)
        );

        CREATE TABLE IF NOT EXISTS status_verifications (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            verified_at INTEGER NOT NULL,
            verified_by TEXT NOT NULL,
            phrase_hash TEXT NOT NULL,
            PRIMARY KEY (guild_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS status_attempts (
            id INTEGER PRIMARY KEY,
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            attempted_at INTEGER NOT NULL,
            passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
            presence_revision INTEGER NOT NULL,
            rate_limited INTEGER NOT NULL DEFAULT 0 CHECK (rate_limited IN (0, 1))
        );
        CREATE INDEX IF NOT EXISTS status_attempts_recent
            ON status_attempts (guild_id, user_id, attempted_at DESC);

        CREATE TABLE IF NOT EXISTS presence_state (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS invite_snapshots (
            guild_id TEXT NOT NULL,
            invite_code TEXT NOT NULL,
            uses INTEGER,
            inviter_id TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, invite_code)
        );

        CREATE TABLE IF NOT EXISTS invite_members (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            invite_code TEXT,
            inviter_id TEXT,
            joined_at INTEGER NOT NULL,
            left_at INTEGER,
            active INTEGER NOT NULL CHECK (active IN (0, 1)),
            confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'unverifiable')),
            PRIMARY KEY (guild_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS invite_members_active_inviter
            ON invite_members (guild_id, inviter_id, active, confidence);

        CREATE TABLE IF NOT EXISTS invite_join_history (
            id INTEGER PRIMARY KEY,
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            event_type TEXT NOT NULL CHECK (event_type IN ('join', 'leave')),
            invite_code TEXT,
            inviter_id TEXT,
            confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'unverifiable')),
            occurred_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS invite_join_history_member
            ON invite_join_history (guild_id, user_id, occurred_at);

        CREATE TABLE IF NOT EXISTS invite_adjustments (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            amount INTEGER NOT NULL CHECK (amount >= 0),
            reason TEXT NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS verified_boosts (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            extra_units INTEGER NOT NULL CHECK (extra_units >= 0),
            reason TEXT NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS member_tier_state (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            last_tier INTEGER NOT NULL CHECK (last_tier BETWEEN 0 AND 3),
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS audit_log (
            id INTEGER PRIMARY KEY,
            guild_id TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            target_id TEXT,
            action TEXT NOT NULL,
            details TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS audit_log_recent
            ON audit_log (guild_id, created_at DESC);
            `);
            db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)')
                .run(Date.now());
        });
        currentVersion = 1;
    }

    if (currentVersion < 2) {
        transaction(db, () => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS inventory_items (
                    id INTEGER PRIMARY KEY,
                    guild_id TEXT NOT NULL,
                    reward_key TEXT NOT NULL,
                    ciphertext BLOB NOT NULL,
                    nonce BLOB NOT NULL,
                    auth_tag BLOB NOT NULL,
                    fingerprint BLOB NOT NULL,
                    added_by TEXT NOT NULL,
                    added_at INTEGER NOT NULL,
                    claimed_by TEXT,
                    claimed_at INTEGER,
                    UNIQUE (guild_id, reward_key, fingerprint)
                );
                CREATE INDEX IF NOT EXISTS inventory_available
                    ON inventory_items (guild_id, reward_key, id)
                    WHERE claimed_by IS NULL;
            `);
            db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?)')
                .run(Date.now());
        });
        currentVersion = 2;
    }

    if (currentVersion < 3) {
        transaction(db, () => {
            db.exec(`
                CREATE TABLE status_attempts_new (
                    id INTEGER PRIMARY KEY,
                    guild_id TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    attempted_at INTEGER NOT NULL,
                    passed INTEGER NOT NULL CHECK (passed IN (0, 1))
                );
                INSERT INTO status_attempts_new (id, guild_id, user_id, attempted_at, passed)
                    SELECT id, guild_id, user_id, attempted_at, passed
                    FROM status_attempts
                    WHERE rate_limited = 0;
                DROP TABLE status_attempts;
                ALTER TABLE status_attempts_new RENAME TO status_attempts;
                CREATE INDEX status_attempts_recent
                    ON status_attempts (guild_id, user_id, attempted_at DESC);
                DROP TABLE IF EXISTS presence_state;
            `);
            db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (3, ?)')
                .run(Date.now());
        });
    }

    return db;
}

export function transaction(db, callback) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = callback();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

export function loadGuildConfig(db, guildId, baseConfig) {
    const rows = db.prepare(
        'SELECT setting_key, setting_value FROM guild_settings WHERE guild_id = ?',
    ).all(guildId);
    const config = { ...baseConfig };
    for (const row of rows) {
        if (Object.hasOwn(config, row.setting_key)) {
            const base = config[row.setting_key];
            config[row.setting_key] = typeof base === 'number'
                ? Number(row.setting_value)
                : row.setting_value;
        }
    }
    return validateGuildConfig(config);
}

export function writeAudit(db, { guildId, actorId, targetId = null, action, details }) {
    db.prepare(`
        INSERT INTO audit_log (guild_id, actor_id, target_id, action, details, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(guildId, actorId, targetId, action, JSON.stringify(details), Date.now());
}

export function saveConfigSetting(db, guildId, key, value, actorId) {
    db.prepare(`
        INSERT INTO guild_settings (guild_id, setting_key, setting_value, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (guild_id, setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_by = excluded.updated_by,
            updated_at = excluded.updated_at
    `).run(guildId, key, String(value), actorId, Date.now());
}
