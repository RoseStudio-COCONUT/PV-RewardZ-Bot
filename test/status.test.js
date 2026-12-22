import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.js';
import { readBaseConfig } from '../src/config.js';
import { handleInteraction, recordPresenceUpdate } from '../src/commands.js';

function makeInteraction(config) {
    return {
        commandName: 'cstatus',
        guildId: config.guildId,
        channelId: config.commandChannelId,
        user: { id: '123456789012345678' },
        guild: { presences: { cache: new Map() } },
        deferred: false,
        replied: false,
        isChatInputCommand: () => true,
        async reply(payload) {
            this.replied = true;
            this.response = payload;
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
        assert.equal(interaction.response.ephemeral, true);
        assert.match(interaction.response.content, /could not verify/);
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
    assert.match(retried.response.content, /could not verify/);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM status_attempts
        WHERE guild_id = ? AND user_id = ? AND rate_limited = 0
    `).get(config.guildId, limited.user.id).count, config.statusAttemptLimit + 1);
});
