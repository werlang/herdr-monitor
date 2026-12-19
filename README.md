# Herdr Monitor

A system monitor for Herdr only: what its agents, its mods and the processes they leave behind use in CPU, memory and disk.

Open it from the activity icon next to the usage gauge in the status bar (drawn by `usage-status`), or from the command palette (`cmd-shift-p`): **Herdr Monitor**, or **Herdr Monitor in a tab**. To bind a key, add `"<keys>": "mod.open:herdr-monitor"` to `keys.json`.

## What it shows

- **Warnings** first: agents running hidden, agents whose chat was closed, agents "at rest" that still burn CPU, processes that outlived their terminal, and a busy Herdr window.
- **Agents**: every live terminal, on this computer and on connected machines, with the sum of its process tree. Expand one to see its processes, show or peek at it, or end it.
- **Mods**: the mods on screen and the timers in their code. **Measure mods** watches them for 10 seconds and gives each one's CPU, wake-ups, redraws and commands per second.
- **Background**: programs started in a Herdr terminal that left its process tree, then Herdr's own processes, including short commands that end too fast for a process list.

CPU is per core: 100% is one full core. The header adds up this computer only. Ending anything takes two clicks.

## Limits

- All mods run in one process, so the system can't split them. Measuring wraps internal functions of Herdr's engine for those 10 seconds and then restores them. A Herdr update may rename them; the mod then says it can't measure, and everything else works.
- Timers that were already running have no name. Their total is shown, and a mod reloaded while measuring (Mod Manager, **Reload all**) gets its timers named from then on.
- Memory per mod isn't available. Other machines need `python3`.
- Disk activity counts bytes that reached the disk, not reads served from memory.

## Development

```sh
node --test test/*.test.mjs
./sync.sh
```
