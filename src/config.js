import { isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const DISCORD_ID = /^\d{17,20}$/;

function readPositiveInteger(value, name) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`${name} must be a positive whole number.`);
    }
    return parsed;
}

function readDiscordId(value, name) {
    if (!DISCORD_ID.test(value ?? '')) {
        throw new Error(`${name} must be a Discord snowflake ID.`);
    }
    return value;
}

export function readBaseConfig(env = process.env) {
    const databasePath = env.DATABASE_PATH || './data/tiers.sqlite';

    return validateGuildConfig({
        token: env.DISCORD_TOKEN,
        stockEncryptionKey: env.STOCK_ENCRYPTION_KEY || '',
        guildId: readDiscordId(env.GUILD_ID || '1579432939949658233', 'GUILD_ID'),
        commandChannelId: readDiscordId(
            env.COMMAND_CHANNEL_ID || '1583891837180186718',
            'COMMAND_CHANNEL_ID',
        ),
        tier1RoleId: readDiscordId(
            env.TIER1_ROLE_ID || '1579861394973532200',
            'TIER1_ROLE_ID',
        ),
        tier2RoleId: readDiscordId(
            env.TIER2_ROLE_ID || '1579861743415599274',
            'TIER2_ROLE_ID',
        ),
        tier3RoleId: readDiscordId(
            env.TIER3_ROLE_ID || '1579861968771227659',
            'TIER3_ROLE_ID',
        ),
        auditLogChannelId: env.AUDIT_LOG_CHANNEL_ID || '',
        statusPhrase: env.STATUS_PHRASE || 'Best MCFA Gen - https://discord.gg/Ezzy9ntzv9',
        inviteThreshold: readPositiveInteger(env.INVITE_THRESHOLD || '50', 'INVITE_THRESHOLD'),
        boostThreshold: readPositiveInteger(env.BOOST_THRESHOLD || '5', 'BOOST_THRESHOLD'),
        statusAttemptLimit: readPositiveInteger(
            env.STATUS_ATTEMPT_LIMIT || '3',
            'STATUS_ATTEMPT_LIMIT',
        ),
        statusAttemptWindowSeconds: readPositiveInteger(
            env.STATUS_ATTEMPT_WINDOW_SECONDS || '600',
            'STATUS_ATTEMPT_WINDOW_SECONDS',
        ),
        databasePath: isAbsolute(databasePath) ? databasePath : resolve(databasePath),
    });
}

const CONFIG_KEYS = new Set([
    'commandChannelId',
    'auditLogChannelId',
    'statusPhrase',
    'inviteThreshold',
    'boostThreshold',
    'statusAttemptLimit',
    'statusAttemptWindowSeconds',
    'tier1RoleId',
    'tier2RoleId',
    'tier3RoleId',
]);

export function parseConfigUpdate(key, value) {
    if (!CONFIG_KEYS.has(key)) {
        throw new Error('That setting cannot be changed with this command.');
    }

    if (key === 'auditLogChannelId' && value.toLowerCase() === 'none') {
        return '';
    }
    if (key.endsWith('RoleId') || key === 'commandChannelId' || key === 'auditLogChannelId') {
        return value === '' && key === 'auditLogChannelId'
            ? ''
            : readDiscordId(value, key);
    }
    if (key === 'statusPhrase') {
        const phrase = value.trim();
        if (phrase.length < 5 || phrase.length > 200) {
            throw new Error('The status phrase must be between 5 and 200 characters.');
        }
        return phrase;
    }
    return readPositiveInteger(value, key);
}

export function validateGuildConfig(config) {
    for (const key of ['commandChannelId', 'tier1RoleId', 'tier2RoleId', 'tier3RoleId']) {
        readDiscordId(config[key], key);
    }
    for (const key of [
        'inviteThreshold',
        'boostThreshold',
        'statusAttemptLimit',
        'statusAttemptWindowSeconds',
    ]) {
        readPositiveInteger(config[key], key);
    }
    if (typeof config.statusPhrase !== 'string'
        || config.statusPhrase.length < 5
        || config.statusPhrase.length > 200) {
        throw new Error('The required custom status phrase must be between 5 and 200 characters.');
    }
    const roleIds = [config.tier1RoleId, config.tier2RoleId, config.tier3RoleId];
    if (new Set(roleIds).size !== roleIds.length) {
        throw new Error('Tier 1, Tier 2, and Tier 3 must use three different existing role IDs.');
    }
    if (config.auditLogChannelId && !DISCORD_ID.test(config.auditLogChannelId)) {
        throw new Error('The audit log channel ID is invalid.');
    }
    return config;
}

export function statusPhraseFingerprint(phrase) {
    return createHash('sha256')
        .update(phrase.toLocaleLowerCase('en-US'))
        .digest('hex');
}
