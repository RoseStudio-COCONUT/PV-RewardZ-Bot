# PV RewardZ Bot

JavaScript Discord bot for the server tier and rewards qualification system. The original repository contained only this README, so there were no existing bot commands, reward handlers, configuration, or database to preserve or retrofit.

## What it does

- Registers `/cstatus`, `/tier`, `/tierprogress`, `/tierrewards`, and the administrator-only `/tieradmin` command in the configured server. Command registration updates or adds only these names; it does not bulk-replace or delete other application commands.
- Verifies Tier 1 against the member's live Discord **Custom Status** activity only. The status must exactly match the configured phrase, ignoring case. Username, nickname, About Me, regular activities, and unavailable presence never qualify. A successful verification persists until an administrator removes it. Attempts are persisted and rate-limited; a new presence update allows another attempt.
- Explains whether Discord did not share a presence, reported the member offline/invisible, omitted a custom status, or supplied text that does not match. `/cstatus` cannot fetch a missing presence through Discord's REST API; the Presence and Server Members intents must be enabled for the same application as `DISCORD_TOKEN`.
- Automatically detects a member's active server boost for Tier 2. Boost status is independent of Tier 1 and Tier 3 eligibility, so losing a boost does not erase another valid qualification.
- Tracks active, attributed human invitees for Tier 3. Bots and ambiguous/unverifiable joins do not count. A leave removes that member from the active invite total; a rejoin is tracked as a new event and only counts if the invite can be unambiguously attributed. Unverifiable joins are stored as flagged events and optionally sent to the configured audit channel.
- Calculates the highest eligible tier and gives the member exactly that configured tier role. Existing role IDs are used; the bot never creates replacement roles.
- Persists qualifications, invite snapshots and join/leave history, rate-limit attempts, configuration, and administrator audit events in SQLite.
- Keeps the reward-command tier policy centralized in `src/tiers.js` and checks both calculated eligibility and the assigned tier role at dispatch time. Stock-backed commands deliver one available item ephemerally; administrators add stock with `/tieradmin stock-add`.
- Stores reward stock encrypted in SQLite using AES-256-GCM. Duplicate items are detected with a keyed fingerprint, and raw stock contents are excluded from audit records and logs.
- Sends one DM for an actual tier transition after initial reconciliation; closed DMs are logged and do not break role synchronization.

### Rewards and stock inventory

The repository originally had no reward delivery handlers. The bot now registers stock-backed `/nfa`, `/xbox-rc`, `/steam`, `/gen`, `/mcfa`, `/mc-rc`, `/nitro-links`, `/mc-ban`, and `/mc-unban` commands. Each checks current tier eligibility and the actual assigned tier role before returning one item privately. Free/Tier 1 includes NFA, Xbox RC, Steam, and `/gen`; Booster/Tier 2 adds MCFA and inherits Free rewards; Premium/Tier 3 adds MC RC, Nitro Links, MC Ban, and MC Unban and inherits all lower-tier rewards. Stock entries are delivered as text exactly as entered; the bot does not itself create accounts, generate codes, or perform Minecraft bans.

Administrators can use `/tieradmin stock-add reward:<type>` to open a private modal and add up to 20 newline-separated items, and `/tieradmin stock-count` to view remaining counts. Stock values are entered in the modal rather than slash-command options, so credentials are not exposed in a public command invocation. Duplicate values for the same reward type and server are skipped. Claims are ephemeral; audit records contain the reward type, counts, administrator, reason, and claim metadata, never the reward contents. A claimed item is consumed transactionally before delivery to prevent it being issued twice. If Discord fails while delivering a claim, check the `reward_claimed` audit entry before manually re-adding any item.

The first startup generates a random `STOCK_ENCRYPTION_KEY` in the private `.env` file. Back up this key separately from the SQLite database: stock cannot be decrypted if the key is lost, and changing the key makes existing stock unreadable. If you need to replace it for a fresh installation, generate one with `openssl rand -base64 32`. The bot does not provide key rotation; migrate the inventory while the old key is available if rotating it. Keep `.env` and the database directory private.

## Discord/API limitations

- Enable the **Server Members** and **Presence** privileged gateway intents for the exact Discord application whose token is in `.env`. After changing the toggles, restart the bot and update your custom status once while Online, Idle, or Do Not Disturb. If `/cstatus` reports that presence is missing, verify the token/application match, both intents are enabled, and your status is visible (not Invisible); the Discord REST API cannot fetch a missing presence on demand. A visible presence without a custom-status activity or with nonmatching text is reported separately. Verification never falls back to profile text.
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

3. Run `npm start` once. The prestart step creates a private, ignored `.env` file with the requested server, channel, and existing role defaults plus a random stock-encryption key. Set `DISCORD_TOKEN` in `.env`, then run `npm start` again. Existing settings are preserved; an empty or missing stock key is initialized automatically:

   - Guild: `1579432939949658233`
   - Member command channel: `1583891837180186718`
   - Tier 1 role: `1579861394973532200`
   - Tier 2 role: `1579861743415599274`
   - Tier 3 role: `1579861968771227659`

   Keep `.env` private; it is ignored by Git. The generated stock-encryption key is important: back it up separately from the SQLite database. You can edit other settings and thresholds directly in `.env`.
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
- `/nfa`, `/xbox-rc`, `/steam`, `/gen`, `/mcfa`, `/mc-rc`, `/nitro-links`, `/mc-ban`, `/mc-unban` — privately claim one available stock item, if eligible.

`/tieradmin` is restricted to members with the Discord **Administrator** permission. Subcommands include `check`, confirmed `set`, `remove`, `invites` and `boosts` adjustments, `sync` (one member or server), confirmed persistent `config`, confirmed `reset`, `stock-add`, and `stock-count`. Qualification-changing and destructive actions require explicit confirmation and a reason where applicable. Admin actions are recorded atomically with database changes in SQLite and optionally sent to `AUDIT_LOG_CHANNEL_ID`. Configuration updates take effect without source edits or a restart; changing qualification thresholds, the status phrase, or role IDs automatically reconciles current members. Reset clears manual grants, status verification, and corrections while retaining observed invite history and attempt records.

## Tests

```sh
npm test
npm run check
npm audit
```
