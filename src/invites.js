import { transaction } from './database.js';

export function inviteUses(invite) {
    return Number.isSafeInteger(invite.uses) && invite.uses >= 0 ? invite.uses : null;
}

export function findUnambiguousInviteIncrease(previous, current) {
    const changes = [];
    for (const [code, invite] of current) {
        const before = previous.get(code);
        const afterUses = inviteUses(invite);
        if (!before || before.uses === null || afterUses === null) continue;
        const increase = afterUses - before.uses;
        if (increase > 0) changes.push({ code, invite, increase });
    }
    if (changes.length === 1 && changes[0].increase === 1) {
        return { code: changes[0].code, inviterId: changes[0].invite.inviterId ?? null };
    }
    return null;
}

export async function fetchInviteSnapshot(guild, db) {
    const fetched = await guild.invites.fetch();
    const snapshot = new Map();
    const timestamp = Date.now();
    transaction(db, () => {
        for (const invite of fetched.values()) {
            const item = {
                uses: inviteUses(invite),
                inviterId: invite.inviter?.id ?? null,
            };
            snapshot.set(invite.code, item);
            db.prepare(`
                INSERT INTO invite_snapshots (guild_id, invite_code, uses, inviter_id, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (guild_id, invite_code) DO UPDATE SET
                    uses = excluded.uses,
                    inviter_id = excluded.inviter_id,
                    updated_at = excluded.updated_at
            `).run(guild.id, invite.code, item.uses, item.inviterId, timestamp);
        }
        const codes = [...snapshot.keys()];
        if (codes.length === 0) {
            db.prepare('DELETE FROM invite_snapshots WHERE guild_id = ?').run(guild.id);
        } else {
            const placeholders = codes.map(() => '?').join(', ');
            db.prepare(`
                DELETE FROM invite_snapshots
                WHERE guild_id = ? AND invite_code NOT IN (${placeholders})
            `).run(guild.id, ...codes);
        }
    });
    return snapshot;
}

export function loadInviteSnapshot(db, guildId) {
    const rows = db.prepare(`
        SELECT invite_code, uses, inviter_id
        FROM invite_snapshots WHERE guild_id = ?
    `).all(guildId);
    return new Map(rows.map(row => [
        row.invite_code,
        { uses: row.uses, inviterId: row.inviter_id },
    ]));
}

export function recordHumanJoin(db, guildId, userId, attribution, now = Date.now()) {
    const current = db.prepare(`
        SELECT active FROM invite_members WHERE guild_id = ? AND user_id = ?
    `).get(guildId, userId);
    if (current?.active === 1) return false;

    const confidence = attribution?.inviterId ? 'verified' : 'unverifiable';
    transaction(db, () => {
        db.prepare(`
            INSERT INTO invite_members
                (guild_id, user_id, invite_code, inviter_id, joined_at, left_at, active, confidence)
            VALUES (?, ?, ?, ?, ?, NULL, 1, ?)
            ON CONFLICT (guild_id, user_id) DO UPDATE SET
                invite_code = excluded.invite_code,
                inviter_id = excluded.inviter_id,
                joined_at = excluded.joined_at,
                left_at = NULL,
                active = 1,
                confidence = excluded.confidence
        `).run(
            guildId,
            userId,
            attribution?.code ?? null,
            attribution?.inviterId ?? null,
            now,
            confidence,
        );
        db.prepare(`
            INSERT INTO invite_join_history
                (guild_id, user_id, event_type, invite_code, inviter_id, confidence, occurred_at)
            VALUES (?, ?, 'join', ?, ?, ?, ?)
        `).run(
            guildId,
            userId,
            attribution?.code ?? null,
            attribution?.inviterId ?? null,
            confidence,
            now,
        );
    });
    return true;
}

export function recordMemberLeave(db, guildId, userId, now = Date.now()) {
    const member = db.prepare(`
        SELECT invite_code, inviter_id, confidence, active
        FROM invite_members WHERE guild_id = ? AND user_id = ?
    `).get(guildId, userId);
    if (!member || member.active !== 1) return false;

    transaction(db, () => {
        db.prepare(`
            UPDATE invite_members SET active = 0, left_at = ?
            WHERE guild_id = ? AND user_id = ?
        `).run(now, guildId, userId);
        db.prepare(`
            INSERT INTO invite_join_history
                (guild_id, user_id, event_type, invite_code, inviter_id, confidence, occurred_at)
            VALUES (?, ?, 'leave', ?, ?, ?, ?)
        `).run(guildId, userId, member.invite_code, member.inviter_id, member.confidence, now);
    });
    return true;
}

export function reconcileInviteMembers(db, guildId, currentHumanMemberIds, now = Date.now()) {
    const currentIds = new Set(currentHumanMemberIds);
    const activeRows = db.prepare(`
        SELECT user_id, invite_code, inviter_id, confidence
        FROM invite_members WHERE guild_id = ? AND active = 1
    `).all(guildId);
    const departed = activeRows.filter(row => !currentIds.has(row.user_id));
    if (departed.length === 0) return 0;

    transaction(db, () => {
        for (const row of departed) {
            db.prepare(`
                UPDATE invite_members SET active = 0, left_at = ?
                WHERE guild_id = ? AND user_id = ? AND active = 1
            `).run(now, guildId, row.user_id);
            db.prepare(`
                INSERT INTO invite_join_history
                    (guild_id, user_id, event_type, invite_code, inviter_id, confidence, occurred_at)
                VALUES (?, ?, 'leave', ?, ?, ?, ?)
            `).run(
                guildId,
                row.user_id,
                row.invite_code,
                row.inviter_id,
                row.confidence,
                now,
            );
        }
    });
    return departed.length;
}

export function inviterStats(db, guildId, userId) {
    const valid = db.prepare(`
        SELECT COUNT(*) AS count FROM invite_members
        WHERE guild_id = ? AND inviter_id = ? AND active = 1 AND confidence = 'verified'
    `).get(guildId, userId).count;
    const unverifiable = db.prepare(`
        SELECT COUNT(*) AS count FROM invite_members
        WHERE guild_id = ? AND inviter_id = ? AND active = 1 AND confidence = 'unverifiable'
    `).get(guildId, userId).count;
    const adjustment = db.prepare(`
        SELECT amount FROM invite_adjustments WHERE guild_id = ? AND user_id = ?
    `).get(guildId, userId)?.amount ?? 0;
    return { valid, unverifiable, adjustment };
}
