import { PermissionFlagsBits } from 'discord.js';
import { inviterStats } from './invites.js';
import { loadGuildConfig } from './database.js';
import { determineTier, tierRoleMap } from './tiers.js';
import { statusPhraseFingerprint } from './config.js';

export function getMemberTierState(db, guildId, member, config) {
    const verification = db.prepare(`
        SELECT phrase_hash FROM status_verifications WHERE guild_id = ? AND user_id = ?
    `).get(guildId, member.id);
    const statusVerified = verification?.phrase_hash === statusPhraseFingerprint(config.statusPhrase);
    const manualTier = db.prepare(`
        SELECT MAX(tier) AS tier FROM qualifications WHERE guild_id = ? AND user_id = ?
    `).get(guildId, member.id)?.tier ?? 0;
    const inviteData = inviterStats(db, guildId, member.id);
    const boosts = db.prepare(`
        SELECT extra_units FROM verified_boosts WHERE guild_id = ? AND user_id = ?
    `).get(guildId, member.id)?.extra_units ?? 0;

    return {
        ...determineTier({
            statusVerified,
            activeBoost: member.premiumSinceTimestamp !== null
                && member.premiumSinceTimestamp !== undefined,
            validInvites: inviteData.valid,
            inviteAdjustment: inviteData.adjustment,
            verifiedExtraBoosts: boosts,
            manualTier,
        }, config),
        statusVerified,
        activeBoost: member.premiumSinceTimestamp !== null
            && member.premiumSinceTimestamp !== undefined,
        validInvites: inviteData.valid,
        inviteAdjustment: inviteData.adjustment,
        unverifiableInvites: inviteData.unverifiable,
        verifiedExtraBoosts: boosts,
        manualTier,
    };
}

function tierFromMemberRoles(member, roleMap) {
    let tier = 0;
    for (const [rank, roleId] of Object.entries(roleMap)) {
        if (member.roles.cache.has(roleId)) tier = Math.max(tier, Number(rank));
    }
    return tier;
}

async function getTierRoles(guild, config) {
    const roleMap = tierRoleMap(config);
    const roles = new Map();
    for (const roleId of Object.values(roleMap)) {
        const role = guild.roles.cache.get(roleId) ?? await guild.roles.fetch(roleId);
        if (!role) {
            throw new Error(`Configured tier role ${roleId} does not exist. Update it with /tieradmin config.`);
        }
        roles.set(roleId, role);
    }
    const botMember = guild.members.me ?? await guild.members.fetchMe();
    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
        throw new Error('The bot needs the Manage Roles permission to synchronize tier roles.');
    }
    for (const role of roles.values()) {
        if (botMember.roles.highest.comparePositionTo(role) <= 0) {
            throw new Error(`Move the bot role above the configured tier role ${role.name}.`);
        }
    }
    return { roleMap, roles };
}

export async function reconcileMember(db, guild, member, baseConfig, { notify = true } = {}) {
    const config = loadGuildConfig(db, guild.id, baseConfig);
    const state = getMemberTierState(db, guild.id, member, config);
    const { roleMap } = await getTierRoles(guild, config);
    const currentTier = tierFromMemberRoles(member, roleMap);
    const desiredRoleId = roleMap[state.tier] ?? null;
    const rolesToRemove = Object.entries(roleMap)
        .filter(([tier, roleId]) => Number(tier) !== state.tier && member.roles.cache.has(roleId))
        .map(([, roleId]) => roleId);

    if (desiredRoleId && !member.roles.cache.has(desiredRoleId)) {
        await member.roles.add(desiredRoleId, 'Automated tier qualification reconciliation');
    }
    if (rolesToRemove.length > 0) {
        await member.roles.remove(rolesToRemove, 'Automated tier qualification reconciliation');
    }

    const previousState = db.prepare(`
        SELECT last_tier FROM member_tier_state WHERE guild_id = ? AND user_id = ?
    `).get(guild.id, member.id);
    db.prepare(`
        INSERT INTO member_tier_state (guild_id, user_id, last_tier, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (guild_id, user_id) DO UPDATE SET
            last_tier = excluded.last_tier,
            updated_at = excluded.updated_at
    `).run(guild.id, member.id, state.tier, Date.now());

    if (notify && previousState && previousState.last_tier !== state.tier) {
        try {
            const tierName = state.tier === 0 ? 'No Tier' : `Tier ${state.tier}`;
            await member.send(`Your server tier is now **${tierName}**.`);
        } catch (error) {
            console.warn(`Tier-change DM could not be delivered to ${member.id}:`, error.message);
        }
    }

    return {
        ...state,
        previousTier: previousState?.last_tier ?? currentTier,
        changed: currentTier !== state.tier,
    };
}

export async function getGuildMember(guild, userId) {
    return guild.members.cache.get(userId) ?? guild.members.fetch(userId);
}
