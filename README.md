# Herdr Monitor

A system monitor for Herdr only: what its agents, its mods and the processes they leave behind use in CPU, memory and disk.

![Herdr Monitor](preview.png)

## Open it

From the command palette (`cmd-shift-p`): **Herdr Monitor**, or **Herdr Monitor in a tab**. To bind a key, add `"<keys>": "mod.open:herdr-monitor"` to `keys.json`.

With the optional [`usage-status`](https://github.com/werlang/herdr-usage-status) mod, an activity icon next to the usage gauge opens it too. The icon's color follows Herdr's CPU on this computer, checked every 15 seconds: green below 60%, yellow from 60%, red from 150%. Its tooltip has the figure.

## What it shows

- **Header**: how many things need a look, and Herdr's CPU, memory and disk on this computer.
- **Overview**: first what **Needs a look**, with the reason and a button to act: hidden agents, agents whose chat was closed, idle agents using CPU, programs left running after their terminal closed. Then everything **Running normally**, busiest first. Click a row for its processes. Other machines' rows carry the machine's name.
- **Mods**: opening it measures the mods for 10 seconds, then lists the busy ones with their CPU, redraws and commands per second. Quiet mods are folded.

CPU is per core: 100% is one full core. Ending anything takes two clicks.

## Install

Install it from **Browse** in [Mod Manager](https://github.com/werlang/herdr-mod-manager), or by hand:

```sh
git clone https://github.com/werlang/herdr-monitor
cp -R herdr-monitor/mods/herdr-monitor ~/.config/herdr-app/mods/
herdr-app check ~/.config/herdr-app/mods/herdr-monitor
```

It needs no layout change and no other mod. To keep it in a layout, point a block at it: `{ "mod": "herdr-monitor" }`.

Requirements: macOS or Linux, and `python3` (standard library only) on this computer and on each remote machine you want to see. Everything stays on your machines: it makes no network requests of its own and stores nothing.

## Limits

- All mods run in one process, so the system can't split them. Measuring wraps internal functions of Herdr's engine for those 10 seconds and then restores them. A Herdr update may rename them; the mod then says it can't measure, and everything else works.
- Timers that were already running have no name. Their total is shown as **Timers of unknown mods**, and a mod reloaded while measuring (Mod Manager, **Reload all**) gets its timers named from then on.
- Memory per mod isn't available. A machine without `python3` shows an error instead of its processes.
- Disk activity counts bytes that reached the disk, not reads served from memory.

## Development

```sh
node --test test/*.test.mjs
./sync.sh
```
