# PV RewardZ Bot

JavaScript Discord bot for the server tier and rewards qualification system. The original repository contained only this README, so there were no existing bot commands, reward handlers, configuration, or database to preserve or retrofit.

## What it does

- Registers `/cstatus`, `/tier`, `/tierprogress`, `/tierrewards`, and the administrator-only `/tieradmin` command in the configured server. Command registration updates or adds only these names; it does not bulk-replace or delete other application commands.
- Verifies Tier 1 against the member's live Discord **Custom Status** activity only. The status must exactly match the configured phrase, ignoring case. Username, nickname, About Me, regular activities, and unavailable presence never qualify. A successful verification persists until an administrator removes it. Attempts are persisted and rate-limited; a new presence update allows another attempt.
- Automatically detects a member's active server boost for Tier 2. Boost status is independent of Tier 1 and Tier 3 eligibility, so losing a boost does not erase another valid qualification.
- Tracks active, attributed human invitees for Tier 3. Bots and ambiguous/unverifiable joins do not count. A leave removes that member from the active invite total; a rejoin is tracked as a new event and only counts if the invite can be unambiguously attributed. Unverifiable joins are stored as flagged events and optionally sent to the configured audit channel.
- Calculates the highest eligible tier and gives the member exactly that configured tier role. Existing role IDs are used; the bot never creates replacement roles.
- Persists qualifications, invite snapshots and join/leave history, rate-limit attempts, configuration, and administrator audit events in SQLite.
- Keeps the reward-command tier policy centralized in `src/tiers.js` and checks both calculated eligibility and the assigned tier role at dispatch time for any matching reward command. Free/Tier 1: NFA, Xbox RC, Steam, `/gen`; Booster/Tier 2: MCFA plus all Free rewards; Premium/Tier 3: MC RC, Xbox RC, Nitro Links, MCFA, NFA, MC Ban, MC Unban, Steam, plus `/gen` inherited from lower tiers.
- Sends one DM for an actual tier transition after initial reconciliation; closed DMs are logged and do not break role synchronization.

### Existing reward handlers

The supplied `PV-RewardZ-Bot` repository was a one-file initial commit and had **no reward command handlers or account/money delivery code**. This implementation deliberately does not fabricate those operations or register fake reward commands. Add each real handler with `registerRewardHandler(commandName, handler)` from `src/commands.js`; the dispatcher then verifies current eligibility and the actual tier role before invoking it. If those handlers live in a different repository, they must be integrated there to make the actual rewards executable.

## Discord/API limitations

- Enable the **Server Members** and **Presence** privileged gateway intents for the bot in the Discord Developer Portal. Presence visibility depends on the member's Discord privacy/online state. If Discord does not provide a current presence or custom status, `/cstatus` denies verification; it never falls back to profile text.
- Give the bot **Manage Roles** and move its highest role above all three existing tier roles. Configure the IDs below and ensure those roles already exist. Role IDs must be unique.
- Give the bot **Manage Server** so it can fetch invite usage. Invite tracking starts with a persisted snapshot when the bot starts and closes tracked invitees who left while it was offline. Joins while the bot is offline cannot be attributed retroactively and do not count. Discord does not expose offline join/leave history, so a leave-and-rejoin or inviter change entirely during downtime cannot be reconstructed. When Discord reports multiple invite uses between snapshots, a vanity invite, or an unknown inviter, the join is recorded as unverifiable and does not count.
- Discord's member object exposes whether a member is currently boosting, but not how many Nitro boost slots that member allocated. The bot counts one currently detectable active boost. Any additional per-member boost units used for the Tier 3 threshold must be recorded by an administrator with `/tieradmin boosts` and a reason/evidence; no aggregate guild boost total is misrepresented as an individual's boosts.
- `/tieradmin invites` sets an audited, evidence-backed correction to a member's active human invite count. Corrections replace the prior correction (they do not duplicate it); set the count to `0` to clear it.
- Invite counts are based on currently active invitees. Existing server members do not receive retroactive invite credit because the bot cannot reliably infer their original invite source.
- The database stores Discord IDs, invite attribution/history, admin reasons, verification results, and timestamps; it does not store raw custom-status text. Status attempt records older than 90 days are pruned on startup. Keep the SQLite directory private because invite codes, member IDs, and admin audit records are operational data.

## Requirements and installation

1. Use Node.js **22.13 or newer** (the bot uses the built-in `node:sqlite` module) and npm.
2. Install dependencies:

   ```sh
   npm ci
   ```

3. Copy `.env.example` to `.env`, then set `DISCORD_TOKEN`. The configured server, member command channel, and three existing role IDs default to the requested values:

   - Guild: `1579432939949658233`
   - Member command channel: `1583891837180186718`
   - Tier 1 role: `1579861394973532200`
   - Tier 2 role: `1579861743415599274`
   - Tier 3 role: `1579861968771227659`

   Keep `.env` private; it is ignored by Git. Other environment settings and thresholds are documented in `.env.example`.
4. In the Discord Developer Portal, enable the privileged **Server Members** and **Presence** intents. Invite the bot with `bot` and `applications.commands` scopes plus **Manage Roles** and **Manage Server** permissions. Put the bot's role above the three existing tier roles.
5. Start the bot:

   ```sh
   npm start
   ```

   It registers the tier commands for the configured guild, snapshots available invites, and reconciles the configured roles for current members. The SQLite database is created at `DATABASE_PATH` (default `./data/tiers.sqlite`); keep that directory persistent and back it up.

## Commands

Member commands are ephemeral and restricted to the configured member channel:

- `/cstatus` — attempt Tier 1 custom-status verification.
- `/tier` — current tier, rewards, requirements, and qualification status.
- `/tierprogress` — invite and boost progress.
- `/tierrewards` — reward catalog and the tier required by each reward command.

`/tieradmin` is restricted to members with the Discord **Administrator** permission. Subcommands include `check`, confirmed `set`, `remove`, `invites` and `boosts` adjustments, `sync` (one member or server), confirmed persistent `config`, and confirmed `reset`. Qualification-changing and destructive actions require explicit confirmation and a reason where applicable. Admin actions are recorded atomically with database changes in SQLite and optionally sent to `AUDIT_LOG_CHANNEL_ID`. Configuration updates take effect without source edits or a restart; changing qualification thresholds, the status phrase, or role IDs automatically reconciles current members. Reset clears manual grants, status verification, and corrections while retaining observed invite history and attempt records.

## Tests

```sh
npm test
npm run check
npm audit
```
