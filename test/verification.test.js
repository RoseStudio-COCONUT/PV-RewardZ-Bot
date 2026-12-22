import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.js';
import { statusPhraseFingerprint } from '../src/config.js';
import { getMemberTierState } from '../src/reconcile.js';

test('a status verification only qualifies against the phrase that was verified', t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());
    const originalPhrase = 'Best MCFA Gen - https://discord.gg/Ezzy9ntzv9';
    const config = { inviteThreshold: 50, boostThreshold: 5, statusPhrase: originalPhrase };
    db.prepare(`
        INSERT INTO status_verifications
            (guild_id, user_id, verified_at, verified_by, phrase_hash)
        VALUES ('guild', 'user', 1, 'user', ?)
    `).run(statusPhraseFingerprint(originalPhrase));
    const member = { id: 'user', premiumSinceTimestamp: null };

    assert.equal(getMemberTierState(db, 'guild', member, config).tier, 1);
    assert.equal(getMemberTierState(db, 'guild', member, {
        ...config,
        statusPhrase: 'Different status phrase',
    }).tier, 0);
});
