import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { openDatabase } from '../src/database.js';
import { readBaseConfig } from '../src/config.js';
import { handleInteraction, recordPresenceUpdate } from '../src/commands.js';

function makeInteraction(config) {
    return {
        commandName: 'cstatus',
        guildId: config.guildId,
        channelId: config.commandChannelId,
        user: { id: '123456789012345678' },
        guild: {
            presences: { cache: new Map() },
            members: { fetch: async () => {} },
        },
        deferred: false,
        replied: false,
        isChatInputCommand: () => true,
        async deferReply(payload) {
            this.deferred = true;
            this.response = payload;
        },
        async reply(payload) {
            this.replied = true;
            this.response = payload;
        },
        async editReply(payload) {
            this.replied = true;
            this.response = { ...this.response, ...payload };
        },
    };
}

test('cstatus is ephemeral, rate-limited, records unavailable presence, and permits retry after presence update', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());
    const config = readBaseConfig({});

    for (let attempt = 0; attempt < config.statusAttemptLimit; attempt += 1) {
        const interaction = makeInteraction(config);
        await handleInteraction(interaction, db, config);
        assert.equal(interaction.response.flags, MessageFlags.Ephemeral);
        assert.match(interaction.response.content, /has not sent your current presence/);
    }

    const limited = makeInteraction(config);
    await handleInteraction(limited, db, config);
    assert.match(limited.response.content, /rate-limited/);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM status_attempts
        WHERE guild_id = ? AND user_id = ? AND rate_limited = 0
    `).get(config.guildId, limited.user.id).count, config.statusAttemptLimit);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM status_verifications WHERE guild_id = ? AND user_id = ?
    `).get(config.guildId, limited.user.id).count, 0);

    recordPresenceUpdate(db, config.guildId, limited.user.id);
    const retried = makeInteraction(config);
    await handleInteraction(retried, db, config);
    assert.doesNotMatch(retried.response.content, /rate-limited/);
    assert.match(retried.response.content, /has not sent your current presence/);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM status_attempts
        WHERE guild_id = ? AND user_id = ? AND rate_limited = 0
    `).get(config.guildId, limited.user.id).count, config.statusAttemptLimit + 1);
});

test('cstatus grants Tier 1 and synchronizes its existing role when the exact live status is visible', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());
    const config = readBaseConfig({});
    const userId = '123456789012345678';
    const roles = new Map([
        [config.tier1RoleId, { id: config.tier1RoleId, name: 'Tier 1' }],
        [config.tier2RoleId, { id: config.tier2RoleId, name: 'Tier 2' }],
        [config.tier3RoleId, { id: config.tier3RoleId, name: 'Tier 3' }],
    ]);
    const member = {
        id: userId,
        user: { id: userId, bot: false },
        premiumSinceTimestamp: null,
        roles: {
            cache: new Map(),
            async add(roleId) {
                this.cache.set(roleId, roles.get(roleId));
            },
            async remove(roleIds) {
                for (const roleId of roleIds) this.cache.delete(roleId);
            },
        },
        send: async () => {},
    };
    let presenceFetchCount = 0;
    const guild = {
        id: config.guildId,
        presences: { cache: new Map() },
        roles: { cache: roles, fetch: async roleId => roles.get(roleId) },
        members: {
            cache: new Map([[userId, member]]),
            fetch: async options => {
                presenceFetchCount += 1;
                guild.presenceFetchOptions = options;
                guild.presences.cache.set(userId, {
                    status: 'online',
                    activities: [{ type: 4, state: config.statusPhrase.toUpperCase() }],
                });
                return member;
            },
            me: {
                permissions: { has: () => true },
                roles: { highest: { comparePositionTo: () => 1 } },
            },
        },
    };
    const interaction = makeInteraction(config);
    interaction.guild = guild;

    await handleInteraction(interaction, db, config);

    assert.match(interaction.response.content, /Custom status verified/);
    assert.equal(interaction.response.flags, MessageFlags.Ephemeral);
    assert.equal(member.roles.cache.has(config.tier1RoleId), true);
    assert.deepEqual(guild.presenceFetchOptions, {
        user: [userId],
        withPresences: true,
        time: 5_000,
    });
    const cachedRetry = makeInteraction(config);
    cachedRetry.guild = guild;
    await handleInteraction(cachedRetry, db, config);
    assert.match(cachedRetry.response.content, /Custom status verified/);
    assert.equal(presenceFetchCount, 1);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM status_verifications WHERE guild_id = ? AND user_id = ?
    `).get(config.guildId, userId).count, 1);
});

test('cstatus reports the activity types Discord actually supplied without exposing activity text', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());
    const config = readBaseConfig({});
    const interaction = makeInteraction(config);
    interaction.guild.presences.cache.set(interaction.user.id, {
        status: 'online',
        activities: [{ type: 0, name: 'Private game activity' }],
    });

    await handleInteraction(interaction, db, config);

    assert.match(interaction.response.content, /presence \*\*online\*\*; activities \*\*Playing\*\*/);
    assert.doesNotMatch(interaction.response.content, /Private game activity/);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM status_verifications WHERE guild_id = ? AND user_id = ?
    `).get(config.guildId, interaction.user.id).count, 0);
});
