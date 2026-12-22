import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionFlagsBits } from 'discord.js';
import { readBaseConfig, statusPhraseFingerprint } from '../src/config.js';
import { openDatabase } from '../src/database.js';
import { reconcileMember } from '../src/reconcile.js';

function makeGuild(config) {
    const roleIds = [config.tier1RoleId, config.tier2RoleId, config.tier3RoleId];
    const roles = new Map(roleIds.map((id, index) => [id, {
        id,
        name: `Tier ${index + 1}`,
    }]));
    const botMember = {
        permissions: { has: permission => permission === PermissionFlagsBits.ManageRoles },
        roles: {
            highest: {
                comparePositionTo: () => 1,
            },
        },
    };
    return {
        id: config.guildId,
        roles: {
            cache: roles,
            fetch: async id => roles.get(id) ?? null,
        },
        members: {
            me: botMember,
            fetchMe: async () => botMember,
        },
    };
}

function makeMember(id) {
    const assigned = new Map();
    const messages = [];
    return {
        id,
        premiumSinceTimestamp: null,
        roles: {
            cache: assigned,
            add: async roleId => assigned.set(roleId, { id: roleId }),
            remove: async roleIds => roleIds.forEach(roleId => assigned.delete(roleId)),
        },
        send: async message => messages.push(message),
        messages,
    };
}

test('role reconciliation gives only the highest eligible role and preserves lower qualifications', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());
    const config = readBaseConfig({});
    const guild = makeGuild(config);
    const member = makeMember('123456789012345678');
    db.prepare(`
        INSERT INTO status_verifications
            (guild_id, user_id, verified_at, verified_by, phrase_hash)
        VALUES (?, ?, ?, ?, ?)
    `).run(config.guildId, member.id, 1, member.id, statusPhraseFingerprint(config.statusPhrase));

    await reconcileMember(db, guild, member, config, { notify: false });
    assert.deepEqual([...member.roles.cache.keys()], [config.tier1RoleId]);

    member.premiumSinceTimestamp = 1000;
    await reconcileMember(db, guild, member, config);
    assert.deepEqual([...member.roles.cache.keys()], [config.tier2RoleId]);
    assert.equal(member.messages.length, 1);

    member.premiumSinceTimestamp = null;
    await reconcileMember(db, guild, member, config);
    assert.deepEqual([...member.roles.cache.keys()], [config.tier1RoleId]);
    assert.equal(member.messages.length, 2);

    for (let index = 0; index < config.inviteThreshold; index += 1) {
        db.prepare(`
            INSERT INTO invite_members
                (guild_id, user_id, inviter_id, joined_at, active, confidence)
            VALUES (?, ?, ?, ?, 1, 'verified')
        `).run(config.guildId, `invitee-${index}`, member.id, index + 10);
    }
    await reconcileMember(db, guild, member, config);
    assert.deepEqual([...member.roles.cache.keys()], [config.tier3RoleId]);

    db.prepare(`
        UPDATE invite_members SET active = 0 WHERE guild_id = ? AND inviter_id = ?
    `).run(config.guildId, member.id);
    await reconcileMember(db, guild, member, config);
    assert.deepEqual([...member.roles.cache.keys()], [config.tier1RoleId]);
});
