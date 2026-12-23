@AGENTS.md

## Claude Code
- Testing the plugin's report channel needs an interactive session started with `claude --channels plugin:wd@wd` (managed settings allow wd here; without them `--dangerously-load-development-channels plugin:wd@wd`, which prompts on every start). Headless `claude -p` never registers a channel.
