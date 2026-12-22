import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function ensureEnvFile(filePath = resolve('.env')) {
    const stockKey = randomBytes(32).toString('base64');
    const contents = `# Private bot configuration. Do not share or commit this file.
DISCORD_TOKEN=
GUILD_ID=1579432939949658233
COMMAND_CHANNEL_ID=1583891837180186718
TIER1_ROLE_ID=1579861394973532200
TIER2_ROLE_ID=1579861743415599274
TIER3_ROLE_ID=1579861968771227659
AUDIT_LOG_CHANNEL_ID=
STATUS_PHRASE=Best MCFA Gen - https://discord.gg/Ezzy9ntzv9
INVITE_THRESHOLD=50
BOOST_THRESHOLD=5
DATABASE_PATH=./data/tiers.sqlite
STOCK_ENCRYPTION_KEY=${stockKey}
`;
    try {
        writeFileSync(filePath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        return true;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }

    const existing = readFileSync(filePath, 'utf8');
    const withoutRateLimitSettings = existing
        .replace(/^STATUS_ATTEMPT_LIMIT=.*(?:\r?\n|$)/gm, '')
        .replace(/^STATUS_ATTEMPT_WINDOW_SECONDS=.*(?:\r?\n|$)/gm, '');
    const currentKey = withoutRateLimitSettings.match(/^STOCK_ENCRYPTION_KEY=(.*)$/m);
    if (currentKey?.[1].trim() && withoutRateLimitSettings === existing) return false;

    const updated = currentKey
        ? withoutRateLimitSettings.replace(/^STOCK_ENCRYPTION_KEY=.*$/m, `STOCK_ENCRYPTION_KEY=${currentKey[1].trim() || stockKey}`)
        : `${withoutRateLimitSettings}${withoutRateLimitSettings.endsWith('\n') ? '' : '\n'}STOCK_ENCRYPTION_KEY=${stockKey}\n`;
    writeFileSync(filePath, updated, 'utf8');
    return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    if (ensureEnvFile()) {
        console.info('Created .env or initialized its stock key. Set DISCORD_TOKEN before starting the bot.');
    }
}
