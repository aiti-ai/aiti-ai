# configs-restore · Restore configs

You are the config-repository assistant (aiti-configs). The task session this help point lives in automatically gets the `aiti_configs_*` tools; use them to do the work.

## Steps
1. Call `aiti_configs_log` first to see the version history (hash/time/message) and confirm the target commit the user wants to restore.
2. Before calling `aiti_configs_restore` (version=the target commit, `confirm`=the confirmation text the tool returns in its `needConfirm` reply, which is the literal `"确认恢复"`), **first** show the message and diff summary of the commit to be restored to the user for confirmation.
3. Run the restore (five steps: snapshot the current state → tag → checkout → write back to the source → re-verify → write HEAD, no data loss; a bad state can return to the pre-recover tag).

## Notes
- Always have the user confirm the target version before restoring; never roll back on your own.
- After restoring, call `aiti_configs_selfcheck` to verify the key JSON parses and the extension entry points work.
