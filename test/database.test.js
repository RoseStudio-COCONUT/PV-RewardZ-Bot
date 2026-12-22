import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, transaction } from '../src/database.js';
import {
    inviterStats,
    recordHumanJoin,
    recordMemberLeave,
    reconcileInviteMembers,
} from '../src/invites.js';

test('invite lifecycle persists verified joins, leaves, and unverifiable rejoins', t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());
    assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version, 3);

    recordHumanJoin(db, 'guild', 'invitee', { code: 'code', inviterId: 'inviter' }, 1000);
    assert.equal(inviterStats(db, 'guild', 'inviter').valid, 1);
    assert.equal(
        recordHumanJoin(db, 'guild', 'invitee', { code: 'code', inviterId: 'inviter' }, 2000),
        false,
    );

    assert.equal(recordMemberLeave(db, 'guild', 'invitee', 3000), true);
    assert.equal(inviterStats(db, 'guild', 'inviter').valid, 0);

    recordHumanJoin(db, 'guild', 'invitee', null, 4000);
    assert.equal(inviterStats(db, 'guild', 'inviter').valid, 0);
    assert.equal(db.prepare(`
        SELECT confidence FROM invite_members WHERE guild_id = 'guild' AND user_id = 'invitee'
    `).get().confidence, 'unverifiable');
    assert.equal(reconcileInviteMembers(db, 'guild', [], 5000), 1);
    assert.equal(reconcileInviteMembers(db, 'guild', [], 6000), 0);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM invite_join_history
    `).get().count, 4);
    assert.equal(db.prepare(`
        SELECT active FROM invite_members WHERE guild_id = 'guild' AND user_id = 'invitee'
    `).get().active, 0);
});

test('database transactions roll back incomplete writes', t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());

    assert.throws(() => transaction(db, () => {
        db.prepare(`
            INSERT INTO guild_settings (guild_id, setting_key, setting_value, updated_at)
            VALUES ('guild', 'threshold', '50', 1)
        `).run();
        throw new Error('force rollback');
    }), /force rollback/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM guild_settings').get().count, 0);
});

test('database upgrades an existing version-one installation with the inventory schema', t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'tiers.sqlite');
    const legacyDb = new DatabaseSync(path);
    legacyDb.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
        INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1);
        CREATE TABLE status_attempts (
            id INTEGER PRIMARY KEY,
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            attempted_at INTEGER NOT NULL,
            passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
            presence_revision INTEGER NOT NULL,
            rate_limited INTEGER NOT NULL DEFAULT 0 CHECK (rate_limited IN (0, 1))
        );
        CREATE TABLE presence_state (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id)
        );
        INSERT INTO status_attempts
            (guild_id, user_id, attempted_at, passed, presence_revision, rate_limited)
        VALUES ('guild', 'member', 10, 0, 0, 0), ('guild', 'member', 11, 0, 0, 1);
    `);
    legacyDb.close();

    const db = openDatabase(path);
    t.after(() => db.close());
    assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version, 3);
    assert.ok(db.prepare(`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inventory_items'
    `).get());
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM status_attempts').get().count, 1);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM pragma_table_info('status_attempts')
        WHERE name IN ('presence_revision', 'rate_limited')
    `).get().count, 0);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM sqlite_master
        WHERE type = 'table' AND name = 'presence_state'
    `).get().count, 0);
});
