import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
    Client,
    EmbedBuilder,
    Events,
    GatewayIntentBits,
    MessageFlags,
} from 'discord.js';
import { readBaseConfig, validateGuildConfig } from './config.js';
import { loadGuildConfig, openDatabase, transaction, writeAudit } from './database.js';
import {
    fetchInviteSnapshot,
    findUnambiguousInviteIncrease,
    loadInviteSnapshot,
    recordHumanJoin,
    recordMemberLeave,
    reconcileInviteMembers,
} from './invites.js';
import {
    handleInteraction,
    recordPresenceUpdate,
    registerCommands,
    registerRewardHandler,
} from './commands.js';
import { createRewardClaimHandler } from './inventory.js';
import { reconcileMember } from './reconcile.js';
import { REWARD_COMMAND_TIERS } from './tiers.js';

try {
    process.loadEnvFile();
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}

const config = readBaseConfig();
if (!config.token) throw new Error('Set DISCORD_TOKEN in the generated .env file, then run npm start again.');
mkdirSync(dirname(config.databasePath), { recursive: true });
const db = openDatabase(config.databasePath);
for (const rewardKey of Object.keys(REWARD_COMMAND_TIERS)) {
    registerRewardHandler(rewardKey, createRewardClaimHandler(rewardKey, config.stockEncryptionKey));
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildPresences,
        GatewayIntentBits.GuildInvites,
    ],
});
client.db = db;

const memberQueues = new Map();
const inviteQueues = new Map();

function enqueueMemberTask(key, task) {
    const previous = memberQueues.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    memberQueues.set(key, current);
    current.finally(() => {
        if (memberQueues.get(key) === current) memberQueues.delete(key);
    }).catch(() => {});
    return current;
}

function enqueueInviteTask(guildId, task) {
    const previous = inviteQueues.get(guildId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    inviteQueues.set(guildId, current);
    current.finally(() => {
        if (inviteQueues.get(guildId) === current) inviteQueues.delete(guildId);
    }).catch(() => {});
    return current;
}

async function safely(label, task) {
    try {
        await task();
    } catch (error) {
        console.error(`${label} failed:`, error);
    }
}

async function synchronizeMember(guild, member, notify = true) {
    const key = `${guild.id}:${member.id}`;
    return enqueueMemberTask(key, () =>
        reconcileMember(db, guild, member, config, { notify }));
}

async function logUnverifiableInvite(guild, member, reason) {
    const details = { reason };
    transaction(db, () => writeAudit(db, {
        guildId: guild.id,
        actorId: client.user.id,
        targetId: member.id,
        action: 'invite_join_unverifiable',
        details,
    }));
    console.warn(`Unverifiable human invite join for ${member.id}: ${reason}`);

    const auditChannelId = loadGuildConfig(db, guild.id, config).auditLogChannelId;
    if (!auditChannelId) return;
    try {
        const channel = await guild.channels.fetch(auditChannelId);
        if (!channel?.isTextBased()) {
            throw new Error('Configured audit channel is not a text channel.');
        }
        await channel.send({
            embeds: [new EmbedBuilder()
                .setColor(0xe67e22)
                .setTitle('Unverifiable invite join')
                .setDescription(`Member <@${member.id}> joined, but no unique invite could be confirmed.`)
                .addFields({ name: 'Reason', value: reason })
                .setTimestamp()],
            allowedMentions: { parse: [] },
        });
    } catch (error) {
        console.error(`Unverifiable-invite audit notification failed for ${member.id}:`, error);
    }
}

client.once(Events.ClientReady, readyClient => safely('Startup reconciliation', async () => {
    console.info(`Logged in as ${readyClient.user.tag}.`);
    const guild = readyClient.guilds.cache.get(config.guildId)
        ?? await readyClient.guilds.fetch(config.guildId);
    validateGuildConfig(config);
    await registerCommands(guild);
    console.info(`Registered tier commands in guild ${guild.id}.`);

    try {
        await enqueueInviteTask(guild.id, () => fetchInviteSnapshot(guild, db));
        console.info(`Loaded ${guild.invites.cache.size} invite snapshot(s).`);
    } catch (error) {
        console.error('Invite tracking is unavailable until the bot has View Audit Log/Manage Guild invite access:', error);
    }

    const members = await guild.members.fetch();
    const departedInvitees = await enqueueInviteTask(guild.id, () => {
        const activeHumans = new Set([...guild.members.cache.values()]
            .filter(member => !member.user.bot)
            .map(member => member.id));
        return reconcileInviteMembers(db, guild.id, activeHumans);
    });
    if (departedInvitees > 0) {
        console.info(`Reconciled ${departedInvitees} tracked invitee(s) who left while the bot was offline.`);
    }
    db.prepare('DELETE FROM status_attempts WHERE attempted_at < ?')
        .run(Date.now() - 90 * 24 * 60 * 60 * 1000);
    let synchronized = 0;
    for (const member of members.values()) {
        if (member.user.bot) continue;
        try {
            await synchronizeMember(guild, member, false);
            synchronized += 1;
        } catch (error) {
            console.error(`Startup role sync failed for ${member.id}:`, error);
        }
    }
    console.info(`Startup role reconciliation completed for ${synchronized} member(s).`);
}));

client.on(Events.InteractionCreate, async interaction => {
    try {
        await handleInteraction(interaction, db, config);
    } catch (error) {
        console.error('Slash command failed:', error);
        if (!interaction.isRepliable()) return;
        const content = `The command could not be completed: ${error.message}`;
        try {
            if (interaction.deferred || interaction.replied) {
                await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
            } else {
                await interaction.reply({ content, flags: MessageFlags.Ephemeral });
            }
        } catch (replyError) {
            console.error('Could not report slash command failure to the member:', replyError);
        }
    }
});

client.on(Events.GuildMemberAdd, member => safely('Member join tracking', async () => {
    if (member.user.bot || member.guild.id !== config.guildId) return;
    let unverifiableReason = null;
    await enqueueInviteTask(member.guild.id, async () => {
        const previousInviterId = db.prepare(`
            SELECT inviter_id FROM invite_members WHERE guild_id = ? AND user_id = ?
        `).get(member.guild.id, member.id)?.inviter_id ?? null;
        let attribution = null;
        let attributionFailure = 'no_unique_single_invite_use_increase';
        try {
            const previous = loadInviteSnapshot(db, member.guild.id);
            const current = await fetchInviteSnapshot(member.guild, db);
            attribution = findUnambiguousInviteIncrease(previous, current);
        } catch (error) {
            attributionFailure = 'invite_fetch_failed';
            console.error(`Could not verify invite for joining member ${member.id}:`, error);
        }
        const changed = recordHumanJoin(db, member.guild.id, member.id, attribution);
        if (changed && !attribution?.inviterId) {
            unverifiableReason = attributionFailure;
        }
        if (changed) {
            const currentInviterId = db.prepare(`
                SELECT inviter_id FROM invite_members WHERE guild_id = ? AND user_id = ?
            `).get(member.guild.id, member.id)?.inviter_id ?? null;
            for (const inviterId of new Set([previousInviterId, currentInviterId])) {
                if (!inviterId || inviterId === member.id) continue;
                try {
                    const inviter = await member.guild.members.fetch(inviterId);
                    await synchronizeMember(member.guild, inviter);
                } catch (error) {
                    console.error(`Could not reconcile inviter ${inviterId} after join ${member.id}:`, error);
                }
            }
        }
    });
    if (unverifiableReason) {
        await logUnverifiableInvite(member.guild, member, unverifiableReason);
    }
    await synchronizeMember(member.guild, member);
}));

client.on(Events.GuildMemberRemove, member => safely('Member leave tracking', async () => {
    if (member.guild.id !== config.guildId || member.user.bot) return;
    const inviterId = await enqueueInviteTask(member.guild.id, async () => {
        recordMemberLeave(db, member.guild.id, member.id);
        return db.prepare(`
            SELECT inviter_id FROM invite_members WHERE guild_id = ? AND user_id = ?
        `).get(member.guild.id, member.id)?.inviter_id;
    });
    if (!inviterId) return;
    const inviter = await member.guild.members.fetch(inviterId);
    if (inviter) await synchronizeMember(member.guild, inviter);
}));

client.on(Events.GuildMemberUpdate, (_oldMember, newMember) => safely('Member qualification update', async () => {
    if (newMember.guild.id === config.guildId && !newMember.user.bot) {
        await synchronizeMember(newMember.guild, newMember);
    }
}));

client.on(Events.PresenceUpdate, (oldPresence, newPresence) => safely('Presence tracking', async () => {
    const guildId = newPresence?.guild?.id ?? oldPresence?.guild?.id;
    const userId = newPresence?.userId ?? oldPresence?.userId;
    if (!guildId || guildId !== config.guildId || !userId) return;
    recordPresenceUpdate(db, guildId, userId);
}));

client.on(Events.InviteCreate, invite => safely('Invite create snapshot', async () => {
    if (invite.guild?.id !== config.guildId) return;
    const uses = Number.isSafeInteger(invite.uses) ? invite.uses : null;
    db.prepare(`
        INSERT INTO invite_snapshots (guild_id, invite_code, uses, inviter_id, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (guild_id, invite_code) DO UPDATE SET
            uses = excluded.uses,
            inviter_id = excluded.inviter_id,
            updated_at = excluded.updated_at
    `).run(invite.guild.id, invite.code, uses, invite.inviter?.id ?? null, Date.now());
}));

client.on(Events.InviteDelete, invite => safely('Invite delete snapshot', async () => {
    if (invite.guild?.id !== config.guildId) return;
    db.prepare('DELETE FROM invite_snapshots WHERE guild_id = ? AND invite_code = ?')
        .run(invite.guild.id, invite.code);
}));

client.on(Events.Error, error => console.error('Discord client error:', error));

process.once('SIGINT', () => {
    client.destroy();
    db.close();
    process.exit(0);
});
process.once('SIGTERM', () => {
    client.destroy();
    db.close();
    process.exit(0);
});

await client.login(config.token);
