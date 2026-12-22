import test from 'node:test';
import assert from 'node:assert/strict';
import {
    canUseReward,
    checkCustomStatus,
    customStatusMatches,
    determineTier,
    hasRequiredTierRole,
    presenceStatusMatches,
    requiredTierForReward,
    TIER_REWARDS,
} from '../src/tiers.js';
import { findUnambiguousInviteIncrease } from '../src/invites.js';

const config = { inviteThreshold: 50, boostThreshold: 5 };

test('custom status requires the exact custom status phrase, ignoring case only', () => {
    const phrase = 'Best MCFA Gen - https://discord.gg/Ezzy9ntzv9';
    assert.equal(checkCustomStatus(null, phrase), 'presence_missing');
    assert.equal(checkCustomStatus({ status: 'offline', activities: [] }, phrase), 'presence_unavailable');
    assert.equal(checkCustomStatus({ status: 'invisible', activities: [] }, phrase), 'presence_unavailable');
    assert.equal(checkCustomStatus({ status: 'online', activities: [] }, phrase), 'custom_status_missing');
    assert.equal(checkCustomStatus({ status: 'online', activities: [{ type: 4, state: `${phrase} extra` }] }, phrase), 'custom_status_mismatch');
    assert.equal(checkCustomStatus({ status: 'online', activities: [{ type: 4, state: phrase.toUpperCase() }] }, phrase), 'verified');
    assert.equal(customStatusMatches([{ type: 4, state: phrase.toUpperCase() }], phrase), true);
    assert.equal(customStatusMatches([{ type: 0, state: phrase }], phrase), false);
    assert.equal(customStatusMatches([{ type: 4, state: `${phrase} extra` }], phrase), false);
    assert.equal(customStatusMatches([{ type: 4, state: ` ${phrase}` }], phrase), false);
    assert.equal(customStatusMatches([], phrase), false);
    assert.equal(customStatusMatches(null, phrase), false);
    assert.equal(presenceStatusMatches({ status: 'offline', activities: [{ type: 4, state: phrase }] }, phrase), false);
    assert.equal(presenceStatusMatches({ status: 'online', activities: [{ type: 4, state: phrase }] }, phrase), true);
    assert.equal(presenceStatusMatches(null, phrase), false);
});

test('boost status is independent of Tier 1 status and dropping it preserves Tier 1', () => {
    assert.equal(determineTier({
        statusVerified: false,
        activeBoost: true,
        validInvites: 0,
    }, config).tier, 2);
    assert.equal(determineTier({
        statusVerified: true,
        activeBoost: false,
        validInvites: 0,
    }, config).tier, 1);
});

test('Tier 3 is earned at either configured threshold and is not lost with boost status', () => {
    assert.equal(determineTier({
        statusVerified: false,
        activeBoost: false,
        validInvites: 50,
    }, config).tier, 3);
    assert.equal(determineTier({
        statusVerified: false,
        activeBoost: true,
        verifiedExtraBoosts: 4,
        validInvites: 0,
    }, config).tier, 3);
    assert.equal(determineTier({
        statusVerified: false,
        activeBoost: false,
        verifiedExtraBoosts: 5,
        validInvites: 0,
    }, config).tier, 3);
});

test('valid invite threshold excludes unverified joins unless an admin adjustment is recorded', () => {
    assert.equal(determineTier({
        statusVerified: false,
        activeBoost: false,
        validInvites: 49,
    }, config).tier, 0);
    assert.equal(determineTier({
        statusVerified: false,
        activeBoost: false,
        validInvites: 49,
        inviteAdjustment: 1,
    }, config).tier, 3);
});

test('reward access uses the centralized command tier map', () => {
    assert.deepEqual(TIER_REWARDS[1], ['NFA', 'Xbox RC', 'Steam', '/gen']);
    assert.deepEqual(TIER_REWARDS[2], ['MCFA', 'NFA', 'Xbox RC', 'Steam', '/gen']);
    assert.deepEqual(TIER_REWARDS[3], [
        'MC RC',
        'Xbox RC',
        'Nitro Links',
        'MCFA',
        'NFA',
        'MC Ban',
        'MC Unban',
        'Steam',
        '/gen',
    ]);
    assert.equal(requiredTierForReward('gen'), 1);
    assert.equal(requiredTierForReward('MCFA'), 2);
    assert.equal(requiredTierForReward('mc-ban'), 3);
    assert.equal(canUseReward('mcfa', 1), false);
    assert.equal(canUseReward('mcfa', 2), true);
    assert.equal(canUseReward('mc-rc', 2), false);
    assert.equal(canUseReward('mc-rc', 3), true);
    assert.equal(canUseReward('unknown', 3), false);
});

test('a higher assigned tier role also satisfies lower-tier reward access', () => {
    const configWithRoles = {
        tier1RoleId: 'role-one',
        tier2RoleId: 'role-two',
        tier3RoleId: 'role-three',
    };
    const member = { roles: { cache: new Map([['role-three', {}]]) } };
    assert.equal(hasRequiredTierRole(member, configWithRoles, 1), true);
    assert.equal(hasRequiredTierRole(member, configWithRoles, 2), true);
    assert.equal(hasRequiredTierRole(member, configWithRoles, 3), true);
    assert.equal(hasRequiredTierRole({ roles: { cache: new Map() } }, configWithRoles, 1), false);
});

test('invite attribution rejects missing, ambiguous, and multi-use deltas', () => {
    const before = new Map([
        ['a', { uses: 3, inviterId: 'inviter-a' }],
        ['b', { uses: 8, inviterId: 'inviter-b' }],
    ]);
    assert.deepEqual(findUnambiguousInviteIncrease(before, new Map([
        ['a', { uses: 4, inviterId: 'inviter-a' }],
        ['b', { uses: 8, inviterId: 'inviter-b' }],
    ])), { code: 'a', inviterId: 'inviter-a' });
    assert.equal(findUnambiguousInviteIncrease(before, new Map([
        ['a', { uses: 5, inviterId: 'inviter-a' }],
        ['b', { uses: 8, inviterId: 'inviter-b' }],
    ])), null);
    assert.equal(findUnambiguousInviteIncrease(before, new Map([
        ['a', { uses: 4, inviterId: 'inviter-a' }],
        ['b', { uses: 9, inviterId: 'inviter-b' }],
    ])), null);
});
