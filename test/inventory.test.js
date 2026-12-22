import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandDefinitions } from '../src/commands.js';
import { claimStockItem, getStockCounts, insertStockItems, parseStockItems } from '../src/inventory.js';
import { openDatabase, transaction, writeAudit } from '../src/database.js';

const encryptionKey = randomBytes(32).toString('base64');

function createTestDatabase(t) {
    const directory = mkdtempSync(join(tmpdir(), 'pv-rewardz-stock-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const db = openDatabase(join(directory, 'tiers.sqlite'));
    t.after(() => db.close());
    return db;
}

test('stock input is split safely and rejects blank, oversized, or repeated items', () => {
    assert.deepEqual(parseStockItems(' first \r\n\nsecond\n'), ['first', 'second']);
    assert.throws(() => parseStockItems('\n \n'), /between 1 and 20/);
    assert.throws(() => parseStockItems('same\nsame'), /duplicate items/);
    assert.throws(() => parseStockItems('x'.repeat(1001)), /1,000 characters/);
    assert.throws(() => parseStockItems(`${'x'.repeat(1000)}\n${'y'.repeat(1000)}\n${'z'.repeat(1000)}\n${'a'.repeat(1000)}\n${'b'}`), /4,000 characters/);
});

test('stock is encrypted, deduplicated, audited without contents, and claimed once per item', t => {
    const db = createTestDatabase(t);
    const secretOne = 'unique-sensitive-reward-account-1@example.invalid:very-secret-password-1';
    const secretTwo = 'unique-sensitive-reward-account-2@example.invalid:very-secret-password-2';

    const result = insertStockItems(db, {
        guildId: 'guild',
        rewardKey: 'nfa',
        items: [secretOne, secretTwo],
        addedBy: 'admin',
        encryptionKey,
    });
    assert.deepEqual(result, { added: 2, duplicates: 0 });
    assert.deepEqual(insertStockItems(db, {
        guildId: 'guild',
        rewardKey: 'nfa',
        items: [secretOne],
        addedBy: 'admin',
        encryptionKey,
    }), { added: 0, duplicates: 1 });
    assert.equal(getStockCounts(db, 'guild').nfa, 2);

    const stored = db.prepare('SELECT ciphertext FROM inventory_items ORDER BY id').all();
    assert.equal(stored.some(row => Buffer.from(row.ciphertext).toString('utf8').includes('unique-sensitive-reward-account')), false);

    transaction(db, () => writeAudit(db, {
        guildId: 'guild',
        actorId: 'admin',
        action: 'reward_stock_added',
        details: { reward: 'nfa', itemCount: result.added, reason: 'test stock import' },
    }));
    const auditText = db.prepare('SELECT details FROM audit_log').get().details;
    assert.equal(auditText.includes(secretOne), false);

    assert.throws(() => claimStockItem(db, {
        guildId: 'guild',
        rewardKey: 'nfa',
        userId: 'member',
        encryptionKey: randomBytes(32).toString('base64'),
    }));
    assert.equal(getStockCounts(db, 'guild').nfa, 2);

    const first = claimStockItem(db, {
        guildId: 'guild',
        rewardKey: 'nfa',
        userId: 'member-one',
        encryptionKey,
    });
    const second = claimStockItem(db, {
        guildId: 'guild',
        rewardKey: 'nfa',
        userId: 'member-two',
        encryptionKey,
    });
    assert.notEqual(first.value, second.value);
    assert.deepEqual([first.value, second.value].sort(), [secretOne, secretTwo].sort());
    assert.equal(getStockCounts(db, 'guild').nfa, 0);
    assert.equal(claimStockItem(db, {
        guildId: 'guild',
        rewardKey: 'nfa',
        userId: 'member-three',
        encryptionKey,
    }), null);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'reward_claimed'").get().count, 2);
});

test('stock encryption key validation rejects missing and invalid keys', t => {
    const db = createTestDatabase(t);
    for (const invalidKey of ['', 'not-base64', randomBytes(16).toString('base64')]) {
        assert.throws(() => insertStockItems(db, {
            guildId: 'guild',
            rewardKey: 'nfa',
            items: ['private-item'],
            addedBy: 'admin',
            encryptionKey: invalidKey,
        }), /STOCK_ENCRYPTION_KEY/);
    }
    assert.equal(getStockCounts(db, 'guild').nfa, 0);
});

test('slash commands expose every policy-backed stock reward and keep stock values out of command options', () => {
    const definitions = new Map(commandDefinitions.map(definition => [definition.name, definition]));
    for (const rewardName of ['nfa', 'xbox-rc', 'steam', 'gen', 'mcfa', 'mc-rc', 'nitro-links', 'mc-ban', 'mc-unban']) {
        assert.ok(definitions.has(rewardName), `missing /${rewardName}`);
    }

    const stockAdd = definitions.get('tieradmin').options.find(option =>
        option.name === 'stock-add');
    const stockAddOptions = stockAdd.options;
    assert.deepEqual(stockAddOptions.map(option => option.name), ['reward']);
});
