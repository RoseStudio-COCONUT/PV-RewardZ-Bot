import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureEnvFile } from '../src/setup-env.js';

test('first setup creates a private .env with a random inventory key and preserves existing settings', t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-env-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const envPath = join(directory, '.env');

    assert.equal(ensureEnvFile(envPath), true);
    const generated = readFileSync(envPath, 'utf8');
    assert.match(generated, /^DISCORD_TOKEN=$/m);
    assert.match(generated, /^GUILD_ID=1579432939949658233$/m);
    const encryptionKey = generated.match(/^STOCK_ENCRYPTION_KEY=(.+)$/m)?.[1];
    assert.equal(Buffer.from(encryptionKey, 'base64').length, 32);

    writeFileSync(envPath, 'DISCORD_TOKEN=locally-configured-token\n', 'utf8');
    assert.equal(ensureEnvFile(envPath), true);
    const updated = readFileSync(envPath, 'utf8');
    assert.match(updated, /^DISCORD_TOKEN=locally-configured-token$/m);
    assert.match(updated, /^STOCK_ENCRYPTION_KEY=[A-Za-z0-9+/]{43}=$/m);
    assert.equal(ensureEnvFile(envPath), false);
});

test('setup adds a stock key, removes obsolete throttle settings, and preserves other .env settings', t => {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-env-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const envPath = join(directory, '.env');
    const existing = 'DISCORD_TOKEN=local-value\nSTATUS_PHRASE=custom status\nSTATUS_ATTEMPT_LIMIT=3\nSTATUS_ATTEMPT_WINDOW_SECONDS=600\nSTOCK_ENCRYPTION_KEY=\n';
    writeFileSync(envPath, existing, 'utf8');

    assert.equal(ensureEnvFile(envPath), true);
    const updated = readFileSync(envPath, 'utf8');
    assert.match(updated, /^DISCORD_TOKEN=local-value$/m);
    assert.match(updated, /^STATUS_PHRASE=custom status$/m);
    assert.match(updated, /^STOCK_ENCRYPTION_KEY=[A-Za-z0-9+/]{43}=$/m);
    assert.doesNotMatch(updated, /STATUS_ATTEMPT_(LIMIT|WINDOW_SECONDS)/);
});
