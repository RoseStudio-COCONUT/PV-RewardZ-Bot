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
    assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version, 2);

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
    `);
    legacyDb.close();

    const db = openDatabase(path);
    t.after(() => db.close());
    assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version, 2);
    assert.ok(db.prepare(`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inventory_items'
    `).get());
});
