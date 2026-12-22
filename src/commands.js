import {
    ActionRowBuilder,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    SlashCommandBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { loadGuildConfig, saveConfigSetting, transaction, writeAudit } from './database.js';
import { inviterStats } from './invites.js';
import { getGuildMember, getMemberTierState, reconcileMember } from './reconcile.js';
import { parseConfigUpdate, statusPhraseFingerprint, validateGuildConfig } from './config.js';
import {
    getStockCounts,
    insertStockItems,
    parseStockItems,
} from './inventory.js';
import {
    REWARD_COMMAND_TIERS,
    REWARD_LABELS,
    TIER_NAMES,
    TIER_REWARDS,
    checkCustomStatus,
    hasRequiredTierRole,
    requiredTierForReward,
} from './tiers.js';

const rewardHandlers = new Map();

export function registerRewardHandler(commandName, handler) {
    const normalizedName = commandName.toLowerCase();
    if (requiredTierForReward(normalizedName) === null) {
        throw new Error(`No tier policy is defined for reward command /${normalizedName}.`);
    }
    if (typeof handler !== 'function') {
        throw new TypeError('Reward command handlers must be functions.');
    }
    rewardHandlers.set(normalizedName, handler);
}

const TIER_CHOICES = [
    { name: 'Free Tier (Tier 1)', value: 1 },
    { name: 'Booster Tier (Tier 2)', value: 2 },
    { name: 'Premium Tier (Tier 3)', value: 3 },
];
const CONFIG_CHOICES = [
    ['commandChannelId', 'Member command channel'],
    ['auditLogChannelId', 'Audit log channel (use none to disable)'],
    ['statusPhrase', 'Required custom status'],
    ['inviteThreshold', 'Valid invite threshold'],
    ['boostThreshold', 'Tier 3 boost threshold'],
    ['statusAttemptLimit', 'Status attempts per window'],
    ['statusAttemptWindowSeconds', 'Status attempt window seconds'],
    ['tier1RoleId', 'Tier 1 role ID'],
    ['tier2RoleId', 'Tier 2 role ID'],
    ['tier3RoleId', 'Tier 3 role ID'],
].map(([value, name]) => ({ name, value }));
const REWARD_CHOICES = Object.entries(REWARD_LABELS)
    .map(([value, name]) => ({ name, value }));

function command(name, description) {
    return new SlashCommandBuilder().setName(name).setDescription(description);
}

function describePresenceActivities(presence) {
    if (!Array.isArray(presence?.activities)) return 'activity data unavailable';
    const typeNames = {
        0: 'Playing',
        1: 'Streaming',
        2: 'Listening',
        3: 'Watching',
        4: 'Custom Status',
        5: 'Competing',
    };
    const names = [...new Set(presence.activities.map(activity =>
        typeNames[activity.type] ?? `activity type ${activity.type}`,
    ))];
    return names.length > 0 ? names.join(', ') : 'none';
}

function createAdminCommand() {
    const builder = command('tieradmin', 'Manage member tier qualifications and configuration');
    builder.addSubcommand(sub => sub
        .setName('check')
        .setDescription('View a member tier profile')
        .addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('set')
        .setDescription('Grant an audited manual tier qualification')
        .addUserOption(option => option.setName('user').setDescription('Member').setRequired(true))
        .addIntegerOption(option => option.setName('tier').setDescription('Tier to grant').setChoices(...TIER_CHOICES).setRequired(true))
        .addStringOption(option => option.setName('reason').setDescription('Reason for this grant').setMinLength(8).setMaxLength(300).setRequired(true))
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm this manual grant').setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('remove')
        .setDescription('Remove an audited qualification; automatic eligibility may still apply')
        .addUserOption(option => option.setName('user').setDescription('Member').setRequired(true))
        .addIntegerOption(option => option.setName('tier').setDescription('Qualification to remove').setChoices(...TIER_CHOICES).setRequired(true))
        .addStringOption(option => option.setName('reason').setDescription('Reason for removal').setMinLength(8).setMaxLength(300).setRequired(true))
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm this removal').setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('sync')
        .setDescription('Reconcile tier roles for one member or the whole server')
        .addUserOption(option => option.setName('user').setDescription('Member (omit to sync all)').setRequired(false)));
    builder.addSubcommand(sub => sub
        .setName('invites')
        .setDescription('Set an audited, verified invite-count correction')
        .addUserOption(option => option.setName('user').setDescription('Member whose invite total is corrected').setRequired(true))
        .addIntegerOption(option => option.setName('count').setDescription('Verified extra active human invite count').setMinValue(0).setMaxValue(10000).setRequired(true))
        .addStringOption(option => option.setName('reason').setDescription('Evidence/reason for correction').setMinLength(8).setMaxLength(300).setRequired(true))
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm this invite-count correction').setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('boosts')
        .setDescription('Set manually verified extra boost units (excludes the current active boost)')
        .addUserOption(option => option.setName('user').setDescription('Member').setRequired(true))
        .addIntegerOption(option => option.setName('count').setDescription('Verified extra boosts').setMinValue(0).setMaxValue(100).setRequired(true))
        .addStringOption(option => option.setName('reason').setDescription('Evidence/reason for adjustment').setMinLength(8).setMaxLength(300).setRequired(true))
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm this boost adjustment').setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('config')
        .setDescription('Update operational tier configuration without editing source')
        .addStringOption(option => option.setName('key').setDescription('Setting').addChoices(...CONFIG_CHOICES).setRequired(true))
        .addStringOption(option => option.setName('value').setDescription('New value').setMinLength(1).setMaxLength(300).setRequired(true))
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm this server configuration change').setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('reset')
        .setDescription('Clear manual grants and corrections; preserve observed invite history')
        .addUserOption(option => option.setName('user').setDescription('Member').setRequired(true))
        .addStringOption(option => option.setName('reason').setDescription('Reason for reset').setMinLength(8).setMaxLength(300).setRequired(true))
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm this destructive reset').setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('stock-add')
        .setDescription('Open a private form to add encrypted reward stock')
        .addStringOption(option => option.setName('reward').setDescription('Reward type').addChoices(...REWARD_CHOICES).setRequired(true)));
    builder.addSubcommand(sub => sub
        .setName('stock-count')
        .setDescription('View available reward stock counts')
        .addStringOption(option => option.setName('reward').setDescription('Reward type (omit for all)').addChoices(...REWARD_CHOICES).setRequired(false)));
    return builder;
}

export const commandDefinitions = [
    command('cstatus', 'Verify your exact Discord custom status for Tier 1').toJSON(),
    command('tier', 'View your tier, qualification, progress, and reward commands').toJSON(),
    command('tierprogress', 'View detailed invite and boost progress').toJSON(),
    command('tierrewards', 'View tier rewards and command requirements').toJSON(),
    ...Object.entries(REWARD_LABELS).map(([name, label]) =>
        command(name, `Claim one ${label} reward from available stock`).toJSON()),
    createAdminCommand().toJSON(),
];

export async function registerCommands(guild) {
    const existing = await guild.commands.fetch();
    for (const definition of commandDefinitions) {
        const found = existing.find(item => item.name === definition.name);
        if (found) {
            await guild.commands.edit(found.id, definition);
        } else {
            await guild.commands.create(definition);
        }
    }
}

function tierEmbed(title, state, member, config) {
    const inviteData = inviterStats(member.client.db, member.guild.id, member.id);
    const joinAttribution = member.client.db.prepare(`
        SELECT inviter_id, confidence, active FROM invite_members
        WHERE guild_id = ? AND user_id = ?
    `).get(member.guild.id, member.id);
    const boosts = state.boostCount;
    const ownJoin = !joinAttribution || joinAttribution.active !== 1
        ? 'Not captured (for example, joined before tracking began)'
        : joinAttribution.confidence === 'verified'
            ? `Verified inviter: <@${joinAttribution.inviter_id}>`
            : 'Unverifiable; does not count toward an inviter';
    const embed = new EmbedBuilder()
        .setColor(state.tier === 3 ? 0x9b59b6 : state.tier === 2 ? 0x5865f2 : state.tier === 1 ? 0x57f287 : 0x747f8d)
        .setTitle(title)
        .setDescription(`${member} is currently **${TIER_NAMES[state.tier]}**.`)
        .addFields(
            { name: 'Free Tier (Tier 1)', value: state.statusVerified ? 'Custom status verified' : 'Not verified', inline: true },
            { name: 'Booster Tier (Tier 2)', value: state.activeBoost ? 'Active server boost' : 'No active server boost', inline: true },
            { name: 'Premium Tier (Tier 3)', value: 'Invite or boost threshold', inline: true },
            { name: 'Valid active invites', value: `${inviteData.valid + inviteData.adjustment}/${config.inviteThreshold}`, inline: true },
            { name: 'Verified boost units', value: `${boosts}/${config.boostThreshold}`, inline: true },
            { name: 'Unverifiable active joins', value: String(inviteData.unverifiable), inline: true },
            { name: 'Your join attribution', value: ownJoin, inline: false },
            { name: 'Invite qualification', value: state.eligible[3] && inviteData.valid + inviteData.adjustment >= config.inviteThreshold ? 'Qualified' : 'Not qualified', inline: true },
            { name: 'Boost qualification', value: state.eligible[3] && boosts >= config.boostThreshold ? 'Qualified' : 'Not qualified', inline: true },
            { name: 'Admin grant', value: state.manualTier ? `Tier ${state.manualTier}` : 'None', inline: true },
        )
        .setFooter({ text: 'Roles are reconciled to the highest currently eligible tier.' });
    return embed;
}

function progressEmbed(state, member, config) {
    const activeInvites = state.validInvites + state.inviteAdjustment;
    const boostProgress = state.boostCount;
    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Tier progress')
        .setDescription(`Progress for ${member}.`)
        .addFields(
            { name: 'Free Tier — custom status', value: state.statusVerified ? 'Complete' : `Set your Custom Status exactly to \`${config.statusPhrase}\`, then use /cstatus in <#${config.commandChannelId}>.` },
            { name: 'Booster Tier — active boost', value: state.activeBoost ? 'Complete — active server boost detected.' : 'Not complete — boost the server to qualify.' },
            { name: 'Premium Tier — valid human invites', value: `${activeInvites}/${config.inviteThreshold}` },
            { name: 'Premium Tier — qualifying boosts', value: `${boostProgress}/${config.boostThreshold} (one active boost is detectable; additional units require administrator verification)` },
        )
        .setFooter({ text: 'Unverifiable joins and bots never count toward the automatic invite total.' });
}

function rewardsEmbed(state, member) {
    const rewardCommandNames = {
        NFA: 'nfa',
        'Xbox RC': 'xbox-rc',
        Steam: 'steam',
        '/gen': 'gen',
        MCFA: 'mcfa',
        'MC RC': 'mc-rc',
        'Nitro Links': 'nitro-links',
        'MC Ban': 'mc-ban',
        'MC Unban': 'mc-unban',
    };
    const grouped = [1, 2, 3].map(tier => {
        const items = TIER_REWARDS[tier].map(item => {
            if (item.startsWith('Everything in ')) return `• ${item}`;
            const commandName = rewardCommandNames[item];
            const requiredTier = requiredTierForReward(commandName);
            const available = state.tier >= tier;
            return `• ${item} — ${available ? 'available' : `requires Tier ${requiredTier ?? tier}`}`;
        }).join('\n');
        const tierLabel = {
            1: 'Free Tier (Tier 1)',
            2: 'Booster Tier (Tier 2)',
            3: 'Premium Tier (Tier 3)',
        }[tier];
        return { name: tierLabel, value: items };
    });
    return new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle('Tier rewards and command requirements')
        .setDescription(`${member} is **${TIER_NAMES[state.tier]}**. Reward access is checked against your current qualification when a reward command executes.`)
        .addFields(grouped)
        .setFooter({ text: `Centralized reward policy covers: ${Object.keys(REWARD_COMMAND_TIERS).map(name => `/${name}`).join(', ')}` });
}

async function deferEphemeral(interaction) {
    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
}

async function respond(interaction, content, embeds = []) {
    if (interaction.deferred || interaction.replied) {
        return interaction.editReply({ content, embeds });
    }
    return interaction.reply({ content, embeds, flags: MessageFlags.Ephemeral });
}

function isAdmin(interaction) {
    return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
}

async function writeAdminAudit(db, interaction, action, targetId, details, baseConfig, mutation = () => {}) {
    const result = transaction(db, () => {
        const mutationResult = mutation();
        writeAudit(db, {
            guildId: interaction.guildId,
            actorId: interaction.user.id,
            targetId,
            action,
            details,
        });
        return mutationResult;
    });

    const config = loadGuildConfig(db, interaction.guildId, baseConfig);
    if (!config.auditLogChannelId) return result;
    try {
        const channel = await interaction.guild.channels.fetch(config.auditLogChannelId);
        if (!channel?.isTextBased()) {
            throw new Error('Configured audit channel is not a text channel.');
        }
        const embed = new EmbedBuilder()
            .setColor(0xe67e22)
            .setTitle(`Tier administration: ${action}`)
            .addFields(
                { name: 'Administrator', value: `<@${interaction.user.id}>`, inline: true },
                { name: 'Target', value: targetId ? `<@${targetId}>` : 'Server', inline: true },
                { name: 'Details', value: JSON.stringify(details).slice(0, 1000) },
            )
            .setTimestamp();
        await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    } catch (error) {
        console.error(`Audit log channel delivery failed for ${action}:`, error);
    }
    return result;
}

async function reconcileAfterAdminChange(interaction, db, member, baseConfig) {
    try {
        return await reconcileMember(db, interaction.guild, member, baseConfig);
    } catch (error) {
        await respond(
            interaction,
            `The qualification change was saved and audited, but role synchronization failed: ${error.message}. Correct the bot permissions/role hierarchy and run \`/tieradmin sync\`.`,
        );
        return null;
    }
}

async function handleStatus(interaction, db, baseConfig) {
    const config = loadGuildConfig(db, interaction.guildId, baseConfig);
    if (interaction.channelId !== config.commandChannelId) {
        await respond(interaction, `Use this command only in <#${config.commandChannelId}>.`);
        return;
    }

    const now = Date.now();
    const presenceRevision = db.prepare(`
        SELECT revision FROM presence_state WHERE guild_id = ? AND user_id = ?
    `).get(interaction.guildId, interaction.user.id)?.revision ?? 0;
    const windowStart = now - config.statusAttemptWindowSeconds * 1000;
    const recent = db.prepare(`
        SELECT COUNT(*) AS count, MIN(attempted_at) AS oldest_at
        FROM status_attempts
        WHERE guild_id = ? AND user_id = ? AND attempted_at >= ? AND rate_limited = 0
    `).get(interaction.guildId, interaction.user.id, windowStart);
    const lastAttempt = db.prepare(`
        SELECT presence_revision FROM status_attempts
        WHERE guild_id = ? AND user_id = ? AND attempted_at >= ? AND rate_limited = 0
        ORDER BY attempted_at DESC LIMIT 1
    `).get(interaction.guildId, interaction.user.id, windowStart);

    if (recent.count >= config.statusAttemptLimit
        && lastAttempt
        && presenceRevision <= lastAttempt.presence_revision) {
        const seconds = Math.max(1, Math.ceil((recent.oldest_at + config.statusAttemptWindowSeconds * 1000 - now) / 1000));
        db.prepare(`
            INSERT INTO status_attempts
                (guild_id, user_id, attempted_at, passed, presence_revision, rate_limited)
            VALUES (?, ?, ?, 0, ?, 1)
        `).run(interaction.guildId, interaction.user.id, now, presenceRevision);
        await respond(interaction, `Status checks are rate-limited. Update your Discord custom status to retry now, or wait about ${seconds} seconds.`);
        return;
    }

    await deferEphemeral(interaction);
    let presence = interaction.guild.presences.cache.get(interaction.user.id);
    let presenceCheck = checkCustomStatus(presence, config.statusPhrase);
    if (presenceCheck !== 'verified') {
        try {
            await interaction.guild.members.fetch({
                user: [interaction.user.id],
                withPresences: true,
                time: 5_000,
            });
        } catch (error) {
            console.warn(`Could not refresh presence for ${interaction.user.id}:`, error.message);
        }
        presence = interaction.guild.presences.cache.get(interaction.user.id) ?? presence;
        presenceCheck = checkCustomStatus(presence, config.statusPhrase);
    }
    const passed = presenceCheck === 'verified';
    db.prepare(`
        INSERT INTO status_attempts (guild_id, user_id, attempted_at, passed, presence_revision)
        VALUES (?, ?, ?, ?, ?)
    `).run(interaction.guildId, interaction.user.id, now, Number(passed), presenceRevision);

    if (!passed) {
        const explanation = {
            presence_missing: 'Discord has not sent your current presence to the bot. Confirm that Presence Intent and Server Members Intent are enabled for the application matching this bot token, set your Discord status to Online, Idle, or Do Not Disturb, then change your custom status and wait a few seconds.',
            presence_unavailable: 'Discord currently reports your presence as offline or invisible. Set your status to Online, Idle, or Do Not Disturb so Discord can share your custom status with the server.',
            activities_unavailable: 'Discord did not provide activity data for your presence. Confirm the application has Presence Intent enabled, then update your custom status and retry.',
            custom_status_missing: 'I can see your presence, but Discord did not include a Custom Status activity. Set this in Discord’s Custom Status control; About Me, your username, and your profile bio do not count.',
            custom_status_mismatch: 'I can see a Custom Status activity, but its text does not exactly match the required phrase. Matching ignores letter case, but not extra or missing characters.',
        }[presenceCheck] ?? 'Discord did not provide a verifiable Custom Status activity.';
        const received = presenceCheck === 'custom_status_missing'
            ? `\n\nDiscord data received: presence **${presence.status}**; activities **${describePresenceActivities(presence)}**.`
            : '';
        await respond(interaction, `${explanation}${received}\n\nRequired Custom Status:\n\`${config.statusPhrase}\``);
        return;
    }

    db.prepare(`
        INSERT INTO status_verifications
            (guild_id, user_id, verified_at, verified_by, phrase_hash)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (guild_id, user_id) DO UPDATE SET
            verified_at = excluded.verified_at,
            verified_by = excluded.verified_by,
            phrase_hash = excluded.phrase_hash
    `).run(
        interaction.guildId,
        interaction.user.id,
        now,
        interaction.user.id,
        statusPhraseFingerprint(config.statusPhrase),
    );

    const member = await getGuildMember(interaction.guild, interaction.user.id);
    let updated;
    try {
        updated = await reconcileMember(db, interaction.guild, member, baseConfig);
    } catch (error) {
        await respond(interaction, `Your status was verified and saved, but role synchronization failed: ${error.message}. Ask an administrator to run \`/tieradmin sync\`.`);
        return;
    }
    await respond(interaction, `Custom status verified. Your current tier is **${TIER_NAMES[updated.tier]}**.`);
}

async function handleAdmin(interaction, db, baseConfig) {
    if (!isAdmin(interaction)) {
        transaction(db, () => writeAudit(db, {
            guildId: interaction.guildId,
            actorId: interaction.user.id,
            action: 'admin_command_denied',
            details: { subcommand: interaction.options.getSubcommand() },
        }));
        await respond(interaction, 'This command is restricted to server administrators.');
        return;
    }

    const subcommand = interaction.options.getSubcommand();
    const target = interaction.options.getUser('user');
    const targetId = target?.id ?? null;

    if (subcommand === 'check') {
        await deferEphemeral(interaction);
        const member = await getGuildMember(interaction.guild, targetId);
        await writeAdminAudit(db, interaction, 'member_tier_check', targetId, {}, baseConfig);
        const config = loadGuildConfig(db, interaction.guildId, baseConfig);
        const state = getMemberTierState(db, interaction.guildId, member, config);
        await respond(interaction, '', [tierEmbed(`Tier profile — ${member.user.tag}`, state, member, config)]);
        return;
    }

    if (subcommand === 'set') {
        const tier = interaction.options.getInteger('tier', true);
        const reason = interaction.options.getString('reason', true);
        if (!interaction.options.getBoolean('confirm', true)) {
            await respond(interaction, 'No change made. Set `confirm` to true to apply the manual grant.');
            return;
        }
        await deferEphemeral(interaction);
        await getGuildMember(interaction.guild, targetId);
        await writeAdminAudit(db, interaction, 'manual_tier_grant', targetId, { tier, reason }, baseConfig, () => {
            db.prepare(`
                INSERT INTO qualifications
                    (guild_id, user_id, tier, source, reason, granted_by, created_at)
                VALUES (?, ?, ?, 'admin', ?, ?, ?)
                ON CONFLICT (guild_id, user_id, tier) DO UPDATE SET
                    source = 'admin',
                    reason = excluded.reason,
                    granted_by = excluded.granted_by,
                    created_at = excluded.created_at
            `).run(interaction.guildId, targetId, tier, reason, interaction.user.id, Date.now());
        });
        const member = await getGuildMember(interaction.guild, targetId);
        const updated = await reconcileAfterAdminChange(interaction, db, member, baseConfig);
        if (!updated) return;
        await respond(interaction, `Manual Tier ${tier} qualification saved for ${target}. Current tier: **${TIER_NAMES[updated.tier]}**.`);
        return;
    }

    if (subcommand === 'remove') {
        const tier = interaction.options.getInteger('tier', true);
        const reason = interaction.options.getString('reason', true);
        if (!interaction.options.getBoolean('confirm', true)) {
            await respond(interaction, 'No change made. Set `confirm` to true to apply the removal.');
            return;
        }
        await deferEphemeral(interaction);
        await getGuildMember(interaction.guild, targetId);
        await writeAdminAudit(db, interaction, 'qualification_removed', targetId, { tier, reason }, baseConfig, () => {
            db.prepare('DELETE FROM qualifications WHERE guild_id = ? AND user_id = ? AND tier = ?')
                .run(interaction.guildId, targetId, tier);
            if (tier === 1) {
                db.prepare('DELETE FROM status_verifications WHERE guild_id = ? AND user_id = ?')
                    .run(interaction.guildId, targetId);
            }
        });
        const member = await getGuildMember(interaction.guild, targetId);
        const updated = await reconcileAfterAdminChange(interaction, db, member, baseConfig);
        if (!updated) return;
        await respond(interaction, `Tier ${tier} manual qualification removed for ${target}. Current tier: **${TIER_NAMES[updated.tier]}**. Other automatic qualifications were preserved.`);
        return;
    }

    if (subcommand === 'sync') {
        await deferEphemeral(interaction);
        const user = interaction.options.getUser('user');
        if (user) {
            const member = await getGuildMember(interaction.guild, user.id);
            await writeAdminAudit(db, interaction, 'member_tier_sync_requested', user.id, {}, baseConfig);
            const updated = await reconcileMember(db, interaction.guild, member, baseConfig);
            await writeAdminAudit(db, interaction, 'member_tier_sync_completed', user.id, {
                tier: updated.tier,
            }, baseConfig);
            await respond(interaction, `Synchronized ${member}. Current tier: **${TIER_NAMES[updated.tier]}**.`);
            return;
        }

        await writeAdminAudit(db, interaction, 'server_tier_sync_requested', null, {}, baseConfig);
        const members = await interaction.guild.members.fetch();
        let synchronized = 0;
        const failures = [];
        for (const member of members.values()) {
            if (member.user.bot) continue;
            try {
                await reconcileMember(db, interaction.guild, member, baseConfig, { notify: false });
                synchronized += 1;
            } catch (error) {
                failures.push(`${member.id}: ${error.message}`);
            }
        }
        await writeAdminAudit(db, interaction, 'server_tier_sync_completed', null, {
            synchronized,
            failures: failures.length,
        }, baseConfig);
        await respond(interaction, `Synchronized ${synchronized} member(s). ${failures.length} failure(s)${failures.length ? `:\n${failures.slice(0, 5).join('\n')}` : '.'}`);
        return;
    }

    if (subcommand === 'invites') {
        const count = interaction.options.getInteger('count', true);
        const reason = interaction.options.getString('reason', true);
        if (!interaction.options.getBoolean('confirm', true)) {
            await respond(interaction, 'No change made. Set `confirm` to true to apply the invite-count correction.');
            return;
        }
        await deferEphemeral(interaction);
        await getGuildMember(interaction.guild, targetId);
        await writeAdminAudit(db, interaction, 'verified_invite_adjustment', targetId, { count, reason }, baseConfig, () => {
            db.prepare(`
                INSERT INTO invite_adjustments (guild_id, user_id, amount, reason, updated_by, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (guild_id, user_id) DO UPDATE SET
                    amount = excluded.amount,
                    reason = excluded.reason,
                    updated_by = excluded.updated_by,
                    updated_at = excluded.updated_at
            `).run(interaction.guildId, targetId, count, reason, interaction.user.id, Date.now());
        });
        const member = await getGuildMember(interaction.guild, targetId);
        const updated = await reconcileAfterAdminChange(interaction, db, member, baseConfig);
        if (!updated) return;
        await respond(interaction, `Recorded ${count} verified extra active invite(s) for ${target}. Current tier: **${TIER_NAMES[updated.tier]}**.`);
        return;
    }

    if (subcommand === 'boosts') {
        const count = interaction.options.getInteger('count', true);
        const reason = interaction.options.getString('reason', true);
        if (!interaction.options.getBoolean('confirm', true)) {
            await respond(interaction, 'No change made. Set `confirm` to true to apply the boost adjustment.');
            return;
        }
        await deferEphemeral(interaction);
        await getGuildMember(interaction.guild, targetId);
        await writeAdminAudit(db, interaction, 'verified_boost_adjustment', targetId, { count, reason }, baseConfig, () => {
            if (count === 0) {
                db.prepare('DELETE FROM verified_boosts WHERE guild_id = ? AND user_id = ?')
                    .run(interaction.guildId, targetId);
            } else {
                db.prepare(`
                    INSERT INTO verified_boosts
                        (guild_id, user_id, extra_units, reason, updated_by, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT (guild_id, user_id) DO UPDATE SET
                        extra_units = excluded.extra_units,
                        reason = excluded.reason,
                        updated_by = excluded.updated_by,
                        updated_at = excluded.updated_at
                `).run(interaction.guildId, targetId, count, reason, interaction.user.id, Date.now());
            }
        });
        const member = await getGuildMember(interaction.guild, targetId);
        const updated = await reconcileAfterAdminChange(interaction, db, member, baseConfig);
        if (!updated) return;
        await respond(interaction, `Recorded ${count} extra verified boost unit(s) for ${target}. The API-detectable active boost is counted separately. Current tier: **${TIER_NAMES[updated.tier]}**.`);
        return;
    }

    if (subcommand === 'config') {
        const key = interaction.options.getString('key', true);
        const value = interaction.options.getString('value', true);
        if (!interaction.options.getBoolean('confirm', true)) {
            await respond(interaction, 'No change made. Set `confirm` to true to apply the configuration change.');
            return;
        }
        const base = loadGuildConfig(db, interaction.guildId, baseConfig);
        const parsed = parseConfigUpdate(key, value);
        const candidate = validateGuildConfig({ ...base, [key]: parsed });
        if (key.endsWith('RoleId')) {
            const role = await interaction.guild.roles.fetch(parsed);
            if (!role) throw new Error(`Role ${parsed} does not exist. Existing tier roles are never created or duplicated.`);
            const botMember = interaction.guild.members.me ?? await interaction.guild.members.fetchMe();
            if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)
                || botMember.roles.highest.comparePositionTo(role) <= 0) {
                throw new Error('The bot needs Manage Roles and its highest role must be above the configured tier role.');
            }
        }
        if (key === 'commandChannelId' || key === 'auditLogChannelId') {
            const channel = parsed ? await interaction.guild.channels.fetch(parsed) : null;
            if (parsed && !channel?.isTextBased()) throw new Error('Choose an existing text channel.');
        }
        await deferEphemeral(interaction);
        const oldRoleIds = [base.tier1RoleId, base.tier2RoleId, base.tier3RoleId];
        await writeAdminAudit(db, interaction, 'configuration_changed', null, { key, value: candidate[key] }, baseConfig, () => {
            saveConfigSetting(db, interaction.guildId, key, candidate[key], interaction.user.id);
        });
        const syncRequired = [
            'statusPhrase',
            'inviteThreshold',
            'boostThreshold',
            'tier1RoleId',
            'tier2RoleId',
            'tier3RoleId',
        ].includes(key);
        let syncSummary = '';
        if (syncRequired) {
            let synchronized = 0;
            const failures = [];
            try {
                const members = await interaction.guild.members.fetch();
                const newRoleIds = new Set([candidate.tier1RoleId, candidate.tier2RoleId, candidate.tier3RoleId]);
                const staleRoleIds = oldRoleIds.filter(roleId => !newRoleIds.has(roleId));
                for (const member of members.values()) {
                    if (member.user.bot) continue;
                    try {
                        if (staleRoleIds.length > 0) {
                            const heldStale = staleRoleIds.filter(roleId => member.roles.cache.has(roleId));
                            if (heldStale.length > 0) {
                                await member.roles.remove(heldStale, 'Tier role configuration updated');
                            }
                        }
                        await reconcileMember(db, interaction.guild, member, baseConfig, { notify: false });
                        synchronized += 1;
                    } catch (error) {
                        failures.push(`${member.id}: ${error.message}`);
                    }
                }
            } catch (error) {
                failures.push(`server sync: ${error.message}`);
            }
            syncSummary = ` Reconciled ${synchronized} member(s); ${failures.length} failure(s).`;
            if (failures.length > 0) {
                syncSummary += ` First failures: ${failures.slice(0, 3).join('; ')}`;
            }
        }
        await respond(interaction, `Updated \`${key}\`.${syncSummary}`);
        return;
    }

    if (subcommand === 'reset') {
        const reason = interaction.options.getString('reason', true);
        if (!interaction.options.getBoolean('confirm', true)) {
            await respond(interaction, 'No change made. Set `confirm` to true to apply this destructive reset.');
            return;
        }
        await deferEphemeral(interaction);
        await getGuildMember(interaction.guild, targetId);
        await writeAdminAudit(db, interaction, 'member_qualification_reset', targetId, {
            reason,
            inviteHistoryPreserved: true,
        }, baseConfig, () => {
            db.prepare('DELETE FROM qualifications WHERE guild_id = ? AND user_id = ?')
                .run(interaction.guildId, targetId);
            db.prepare('DELETE FROM status_verifications WHERE guild_id = ? AND user_id = ?')
                .run(interaction.guildId, targetId);
            db.prepare('DELETE FROM invite_adjustments WHERE guild_id = ? AND user_id = ?')
                .run(interaction.guildId, targetId);
            db.prepare('DELETE FROM verified_boosts WHERE guild_id = ? AND user_id = ?')
                .run(interaction.guildId, targetId);
        });
        const member = await getGuildMember(interaction.guild, targetId);
        const updated = await reconcileAfterAdminChange(interaction, db, member, baseConfig);
        if (!updated) return;
        await respond(interaction, `Reset manual grants, status verification, and corrections for ${target}. Observed invite history was preserved. Current tier: **${TIER_NAMES[updated.tier]}**.`);
        return;
    }

    if (subcommand === 'stock-add') {
        const rewardKey = interaction.options.getString('reward', true);
        if (!Object.hasOwn(REWARD_COMMAND_TIERS, rewardKey)) {
            throw new Error('Choose a supported reward type.');
        }
        const modal = new ModalBuilder()
            .setCustomId(`tieradmin:stock-add:${rewardKey}`)
            .setTitle(`Add ${REWARD_LABELS[rewardKey]} stock`)
            .addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('items')
                        .setLabel('One reward item per line')
                        .setStyle(TextInputStyle.Paragraph)
                        .setMinLength(1)
                        .setMaxLength(4000)
                        .setRequired(true),
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('reason')
                        .setLabel('Reason or source')
                        .setStyle(TextInputStyle.Short)
                        .setMinLength(8)
                        .setMaxLength(300)
                        .setRequired(true),
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('confirm')
                        .setLabel('Type ADD to confirm this stock import')
                        .setStyle(TextInputStyle.Short)
                        .setMinLength(3)
                        .setMaxLength(3)
                        .setRequired(true),
                ),
            );
        await interaction.showModal(modal);
        return;
    }

    if (subcommand === 'stock-count') {
        await deferEphemeral(interaction);
        const rewardKey = interaction.options.getString('reward');
        const counts = getStockCounts(db, interaction.guildId);
        await writeAdminAudit(db, interaction, 'reward_stock_count_viewed', null, {
            reward: rewardKey ?? 'all',
        }, baseConfig);
        const rows = rewardKey
            ? [[REWARD_LABELS[rewardKey], counts[rewardKey]]]
            : Object.entries(counts).map(([key, count]) => [REWARD_LABELS[key], count]);
        await respond(interaction, `Available reward stock:\n${rows.map(([label, count]) => `• ${label}: **${count}**`).join('\n')}`);
    }
}

async function handlePublicTierCommand(interaction, db, baseConfig) {
    const config = loadGuildConfig(db, interaction.guildId, baseConfig);
    if (interaction.channelId !== config.commandChannelId) {
        await respond(interaction, `Use tier commands only in <#${config.commandChannelId}>.`);
        return;
    }
    await deferEphemeral(interaction);
    const member = await getGuildMember(interaction.guild, interaction.user.id);
    const state = getMemberTierState(db, interaction.guildId, member, config);

    if (interaction.commandName === 'tier') {
        await respond(interaction, '', [tierEmbed('Your tier profile', state, member, config)]);
    } else if (interaction.commandName === 'tierprogress') {
        await respond(interaction, '', [progressEmbed(state, member, config)]);
    } else {
        await respond(interaction, '', [rewardsEmbed(state, member)]);
    }
}

export async function handleInteraction(interaction, db, baseConfig) {
    if (typeof interaction.isModalSubmit === 'function' && interaction.isModalSubmit()) {
        await handleStockAddModal(interaction, db, baseConfig);
        return;
    }
    if (!interaction.isChatInputCommand() || interaction.guildId !== baseConfig.guildId) return;

    if (interaction.commandName === 'cstatus') {
        await handleStatus(interaction, db, baseConfig);
        return;
    }
    if (interaction.commandName === 'tieradmin') {
        await handleAdmin(interaction, db, baseConfig);
        return;
    }
    if (['tier', 'tierprogress', 'tierrewards'].includes(interaction.commandName)) {
        await handlePublicTierCommand(interaction, db, baseConfig);
        return;
    }

    const requiredTier = requiredTierForReward(interaction.commandName);
    if (requiredTier !== null) {
        const config = loadGuildConfig(db, interaction.guildId, baseConfig);
        if (interaction.channelId !== config.commandChannelId) {
            await respond(interaction, `Use reward commands only in <#${config.commandChannelId}>.`);
            return;
        }
        await deferEphemeral(interaction);
        const member = await getGuildMember(interaction.guild, interaction.user.id);
        const state = getMemberTierState(db, interaction.guildId, member, config);
        if (state.tier < requiredTier) {
            await respond(interaction, `This reward command requires Tier ${requiredTier}. Your current tier is ${TIER_NAMES[state.tier]}.`);
            return;
        }
        if (!hasRequiredTierRole(member, config, requiredTier)) {
            await respond(interaction, `You qualify for Tier ${state.tier}, but your tier role is not synchronized yet. Ask an administrator to run \`/tieradmin sync\`.`);
            return;
        }
        const handler = rewardHandlers.get(interaction.commandName);
        if (!handler) {
            await respond(interaction, `/${interaction.commandName} has a tier policy but no reward handler is installed in this repository.`);
            return;
        }
        await handler(interaction, { db, member, tierState: state, config });
    }
}

async function handleStockAddModal(interaction, db, baseConfig) {
    const match = /^tieradmin:stock-add:([a-z0-9-]+)$/.exec(interaction.customId);
    if (!match || interaction.guildId !== baseConfig.guildId) return;
    const rewardKey = match[1];
    if (!Object.hasOwn(REWARD_COMMAND_TIERS, rewardKey)) return;
    if (!isAdmin(interaction)) {
        transaction(db, () => writeAudit(db, {
            guildId: interaction.guildId,
            actorId: interaction.user.id,
            action: 'admin_command_denied',
            details: { subcommand: 'stock-add-modal' },
        }));
        await interaction.reply({
            content: 'This action is restricted to server administrators.',
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    if (interaction.fields.getTextInputValue('confirm') !== 'ADD') {
        await interaction.reply({
            content: 'No stock was added. The confirmation field must contain exactly `ADD`.',
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    const items = parseStockItems(interaction.fields.getTextInputValue('items'));
    const reason = interaction.fields.getTextInputValue('reason');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let result;
    await writeAdminAudit(
        db,
        interaction,
        'reward_stock_added',
        null,
        { reward: rewardKey, itemCount: items.length, reason },
        baseConfig,
        () => {
            result = insertStockItems(db, {
                guildId: interaction.guildId,
                rewardKey,
                items,
                addedBy: interaction.user.id,
                encryptionKey: baseConfig.stockEncryptionKey,
            });
        },
    );
    await interaction.editReply(
        `Added ${result.added} ${REWARD_LABELS[rewardKey]} item(s) to encrypted stock. ${result.duplicates} duplicate item(s) were skipped.`,
    );
}

export function recordPresenceUpdate(db, guildId, userId) {
    db.prepare(`
        INSERT INTO presence_state (guild_id, user_id, revision, updated_at)
        VALUES (?, ?, 1, ?)
        ON CONFLICT (guild_id, user_id) DO UPDATE SET
            revision = presence_state.revision + 1,
            updated_at = excluded.updated_at
    `).run(guildId, userId, Date.now());
}
