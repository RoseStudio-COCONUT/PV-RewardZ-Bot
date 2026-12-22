import test from 'node:test';
import assert from 'node:assert/strict';
import { readBaseConfig, parseConfigUpdate, statusPhraseFingerprint, validateGuildConfig } from '../src/config.js';

test('server and role defaults match the requested Discord guild', () => {
    const config = readBaseConfig({});
    assert.equal(config.guildId, '1579432939949658233');
    assert.equal(config.commandChannelId, '1583891837180186718');
    assert.equal(config.tier1RoleId, '1579861394973532200');
    assert.equal(config.tier2RoleId, '1579861743415599274');
    assert.equal(config.tier3RoleId, '1579861968771227659');
});

test('runtime configuration validates channels, thresholds, and distinct tier roles', () => {
    assert.throws(() => parseConfigUpdate('inviteThreshold', '0'), /positive whole number/);
    assert.throws(() => parseConfigUpdate('commandChannelId', 'not-an-id'), /snowflake/);
    assert.throws(() => readBaseConfig({ STATUS_PHRASE: 'tiny', }), /between 5 and 200/);
    assert.equal(parseConfigUpdate('auditLogChannelId', 'none'), '');
    const config = readBaseConfig({});
    assert.throws(() => validateGuildConfig({
        ...config,
        tier2RoleId: config.tier1RoleId,
    }), /three different/);
});

test('status phrase fingerprint is case-insensitive', () => {
    assert.equal(
        statusPhraseFingerprint('Best MCFA Gen - https://discord.gg/Ezzy9ntzv9'),
        statusPhraseFingerprint('BEST MCFA GEN - HTTPS://DISCORD.GG/EZZY9NTZV9'),
    );
});
