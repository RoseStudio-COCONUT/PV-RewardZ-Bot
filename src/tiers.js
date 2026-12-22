export const TIER_NAMES = Object.freeze({
    0: 'No Tier',
    1: 'Free Tier (Tier 1)',
    2: 'Booster Tier (Tier 2)',
    3: 'Premium Tier (Tier 3)',
});

export const REWARD_COMMAND_TIERS = Object.freeze({
    nfa: 1,
    'xbox-rc': 1,
    steam: 1,
    gen: 1,
    mcfa: 2,
    'mc-rc': 3,
    'nitro-links': 3,
    'mc-ban': 3,
    'mc-unban': 3,
});

export const REWARD_LABELS = Object.freeze({
    nfa: 'NFA',
    'xbox-rc': 'Xbox RC',
    steam: 'Steam',
    gen: '/gen',
    mcfa: 'MCFA',
    'mc-rc': 'MC RC',
    'nitro-links': 'Nitro Links',
    'mc-ban': 'MC Ban',
    'mc-unban': 'MC Unban',
});

export const TIER_REWARDS = Object.freeze({
    1: Object.freeze(['NFA', 'Xbox RC', 'Steam', '/gen']),
    2: Object.freeze(['MCFA', 'NFA', 'Xbox RC', 'Steam', '/gen']),
    3: Object.freeze([
        'MC RC',
        'Xbox RC',
        'Nitro Links',
        'MCFA',
        'NFA',
        'MC Ban',
        'MC Unban',
        'Steam',
        '/gen',
    ]),
});

export function checkCustomStatus(presence, requiredPhrase) {
    if (!presence) return 'presence_missing';
    if (!['online', 'idle', 'dnd'].includes(presence.status)) return 'presence_unavailable';
    if (!Array.isArray(presence.activities)) return 'activities_unavailable';

    const customStatuses = presence.activities.filter(activity => activity.type === 4);
    if (customStatuses.length === 0) return 'custom_status_missing';
    return customStatuses.some(activity =>
        typeof activity.state === 'string'
        && activity.state.toLocaleLowerCase('en-US') === requiredPhrase.toLocaleLowerCase('en-US'),
    ) ? 'verified' : 'custom_status_mismatch';
}

export function customStatusMatches(activities, requiredPhrase) {
    if (!Array.isArray(activities)) return false;
    const normalizedRequired = requiredPhrase.toLocaleLowerCase('en-US');
    return activities.some(activity =>
        activity.type === 4
        && typeof activity.state === 'string'
        && activity.state.toLocaleLowerCase('en-US') === normalizedRequired,
    );
}

export function presenceStatusMatches(presence, requiredPhrase) {
    return checkCustomStatus(presence, requiredPhrase) === 'verified';
}

export function determineTier({
    statusVerified,
    activeBoost,
    validInvites,
    inviteAdjustment = 0,
    verifiedExtraBoosts = 0,
    manualTier = 0,
}, config) {
    const inviteCount = validInvites + inviteAdjustment;
    const boostCount = verifiedExtraBoosts + Number(activeBoost);
    const eligible = {
        1: statusVerified || manualTier >= 1,
        2: activeBoost || manualTier >= 2,
        3: inviteCount >= config.inviteThreshold
            || boostCount >= config.boostThreshold
            || manualTier >= 3,
    };

    return {
        tier: eligible[3] ? 3 : eligible[2] ? 2 : eligible[1] ? 1 : 0,
        eligible,
        inviteCount,
        boostCount,
        inviteThreshold: config.inviteThreshold,
        boostThreshold: config.boostThreshold,
    };
}

export function requiredTierForReward(commandName) {
    return REWARD_COMMAND_TIERS[commandName.toLowerCase()] ?? null;
}

export function canUseReward(commandName, tier) {
    const requiredTier = requiredTierForReward(commandName);
    return requiredTier !== null && tier >= requiredTier;
}

export function tierRoleMap(config) {
    return {
        1: config.tier1RoleId,
        2: config.tier2RoleId,
        3: config.tier3RoleId,
    };
}

export function hasRequiredTierRole(member, config, requiredTier) {
    const roles = tierRoleMap(config);
    for (let tier = requiredTier; tier <= 3; tier += 1) {
        if (member.roles.cache.has(roles[tier])) return true;
    }
    return false;
}
