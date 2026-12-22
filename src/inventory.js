import {
    createCipheriv,
    createDecipheriv,
    createHmac,
    hkdfSync,
    randomBytes,
} from 'node:crypto';
import { transaction, writeAudit } from './database.js';
import { REWARD_COMMAND_TIERS, REWARD_LABELS } from './tiers.js';

const KEY_SALT = Buffer.from('pv-rewardz-stock-v1');

function deriveKeys(encodedKey) {
    if (typeof encodedKey !== 'string' || encodedKey.length === 0) {
        throw new Error('Set STOCK_ENCRYPTION_KEY before adding or claiming rewards.');
    }

    const masterKey = Buffer.from(encodedKey.trim(), 'base64');
    if (masterKey.length !== 32 || masterKey.toString('base64') !== encodedKey.trim()) {
        throw new Error('STOCK_ENCRYPTION_KEY must be a canonical base64-encoded 32-byte key.');
    }

    return {
        encryptionKey: Buffer.from(hkdfSync(
            'sha256',
            masterKey,
            KEY_SALT,
            Buffer.from('aes-256-gcm'),
            32,
        )),
        fingerprintKey: Buffer.from(hkdfSync(
            'sha256',
            masterKey,
            KEY_SALT,
            Buffer.from('hmac-sha256-deduplication'),
            32,
        )),
    };
}

export function parseStockItems(input) {
    if (typeof input !== 'string') throw new Error('Enter one stock item per line.');
    const items = input.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    if (items.length < 1 || items.length > 20) {
        throw new Error('Add between 1 and 20 non-empty items per command.');
    }
    if (items.some(item => item.length > 1000)) {
        throw new Error('Each stock item must be 1,000 characters or fewer.');
    }
    if (items.join('\n').length > 4000) {
        throw new Error('The combined stock input must be 4,000 characters or fewer.');
    }
    if (new Set(items).size !== items.length) {
        throw new Error('The input contains duplicate items. Remove duplicates and try again.');
    }
    return items;
}

function encryptItem(value, keys) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keys.encryptionKey, nonce);
    const ciphertext = Buffer.concat([
        cipher.update(value, 'utf8'),
        cipher.final(),
    ]);
    return {
        ciphertext,
        nonce,
        authTag: cipher.getAuthTag(),
        fingerprint: createHmac('sha256', keys.fingerprintKey).update(value, 'utf8').digest(),
    };
}

function decryptItem(row, keys) {
    const decipher = createDecipheriv(
        'aes-256-gcm',
        keys.encryptionKey,
        Buffer.from(row.nonce),
    );
    decipher.setAuthTag(Buffer.from(row.auth_tag));
    return Buffer.concat([
        decipher.update(Buffer.from(row.ciphertext)),
        decipher.final(),
    ]).toString('utf8');
}

export function insertStockItems(db, {
    guildId,
    rewardKey,
    items,
    addedBy,
    encryptionKey,
}) {
    if (!Object.hasOwn(REWARD_COMMAND_TIERS, rewardKey)) {
        throw new Error('Choose a supported reward type.');
    }
    const keys = deriveKeys(encryptionKey);
    const insert = db.prepare(`
        INSERT INTO inventory_items
            (guild_id, reward_key, ciphertext, nonce, auth_tag, fingerprint, added_by, added_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (guild_id, reward_key, fingerprint) DO NOTHING
    `);
    let added = 0;
    let duplicates = 0;

    for (const value of items) {
        const encrypted = encryptItem(value, keys);
        const result = insert.run(
            guildId,
            rewardKey,
            encrypted.ciphertext,
            encrypted.nonce,
            encrypted.authTag,
            encrypted.fingerprint,
            addedBy,
            Date.now(),
        );
        if (result.changes === 1) added += 1;
        else duplicates += 1;
    }

    return { added, duplicates };
}

export function getStockCounts(db, guildId) {
    const rows = db.prepare(`
        SELECT reward_key, COUNT(*) AS available
        FROM inventory_items
        WHERE guild_id = ? AND claimed_by IS NULL
        GROUP BY reward_key
    `).all(guildId);
    const counts = Object.fromEntries(
        Object.keys(REWARD_COMMAND_TIERS).map(key => [key, 0]),
    );
    for (const row of rows) counts[row.reward_key] = row.available;
    return counts;
}

export function claimStockItem(db, {
    guildId,
    rewardKey,
    userId,
    encryptionKey,
}) {
    if (!Object.hasOwn(REWARD_COMMAND_TIERS, rewardKey)) {
        throw new Error('Choose a supported reward type.');
    }
    const keys = deriveKeys(encryptionKey);

    return transaction(db, () => {
        const row = db.prepare(`
            SELECT id, ciphertext, nonce, auth_tag
            FROM inventory_items
            WHERE guild_id = ? AND reward_key = ? AND claimed_by IS NULL
            ORDER BY id
            LIMIT 1
        `).get(guildId, rewardKey);
        if (!row) return null;

        const value = decryptItem(row, keys);
        const update = db.prepare(`
            UPDATE inventory_items SET claimed_by = ?, claimed_at = ?
            WHERE id = ? AND claimed_by IS NULL
        `).run(userId, Date.now(), row.id);
        if (update.changes !== 1) {
            throw new Error('The stock item was claimed concurrently. Please retry once.');
        }

        writeAudit(db, {
            guildId,
            actorId: userId,
            targetId: userId,
            action: 'reward_claimed',
            details: { reward: rewardKey, inventoryItemId: row.id },
        });
        return { id: row.id, value, label: REWARD_LABELS[rewardKey] };
    });
}

export function createRewardClaimHandler(rewardKey, encryptionKey) {
    return async (interaction, { db }) => {
        try {
            const claimed = claimStockItem(db, {
                guildId: interaction.guildId,
                rewardKey,
                userId: interaction.user.id,
                encryptionKey,
            });
            if (!claimed) {
                await interaction.editReply({
                    content: `There is currently no ${REWARD_LABELS[rewardKey]} stock available. Please check back later.`,
                    allowedMentions: { parse: [] },
                });
                return;
            }
            await interaction.editReply({
                content: `Your ${claimed.label} reward:\n${claimed.value}`,
                allowedMentions: { parse: [] },
            });
        } catch (error) {
            console.error(`Reward inventory claim failed for /${rewardKey}:`, error.message);
            await interaction.editReply({
                content: 'The reward inventory is unavailable. Please contact a server administrator.',
                allowedMentions: { parse: [] },
            });
        }
    };
}

