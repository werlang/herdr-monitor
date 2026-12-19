# Herdr Monitor

A system monitor for Herdr only: what its agents, its mods and the processes they leave behind use in CPU, memory and disk. Problems come first, each with a button to act on it.

![Herdr Monitor](preview.png)

## What you see

A 720×640 dialog (or a tab) in `theme()` colors:

- **Header**: "Everything looks fine" or "4 things need a look", and Herdr's CPU, memory and disk on this computer at the right.
- **Overview**: **Needs a look**, with a dot, the reason and the actions on each row, then **Running normally**. Columns: CPU, Memory, Disk. A badge names the machine for remote rows.
- **Mods**: CPU, redraws and commands per second of each busy mod; quiet mods are folded behind a link.
- Color means a problem: yellow to watch, red to act on.

## How it behaves

- Reads processes every 3 seconds, and connected machines every 15; nothing while the window or its tab isn't visible.
- Needs a look: agents running hidden, agents whose Agent Chat pane was closed, idle agents using CPU, high memory or disk writes, programs still running after their terminal closed, and Herdr itself above 50% CPU for three readings.
- A click on a row shows its processes. **Go to** focuses the agent, **Peek** opens a hidden one over the tab, **End** needs a second click within 4 seconds.
- Opening **Mods** measures for 10 seconds; **Measure again** repeats it.
- Commands for `keys.json` while it is open: `herdr-monitor.overview`, `herdr-monitor.mods`, `herdr-monitor.measure`.

## Built from

- `mods/herdr-monitor`: `main.js` (view), `logic.js` (rates, grouping, problems) and `profiler.js` (mod measurement), both pure and tested with `node --test`, and `sampler.py` (process readings).
- `herdr`: `terminals`, `panes`, `spaces`, `agents`, `machines`, `layout`, `exec`, `run` (`terminal.kill`, `terminal.peek`, `agent.focus`, `pane.focus`, `mod.open`, `tab.new`), `openOverlay` through `mod.json`, `nextCommand`.
- Programs: `python3`, which runs `ps` and reads `proc_pid_rusage` (macOS) or `/proc` (Linux); `kill` for **End** on a program that left its terminal.
- No layout node: the command palette opens it.

## Watch out

- Measuring mods wraps internal functions of Herdr's engine (`__prepare_theme`, `__host_async_call` and a few more) for 10 seconds and restores them. They aren't a public API: after a Herdr update it may say it can't measure. The rest doesn't depend on them.
- Timers that were running before a measurement can't be traced to a mod; they are one row, **Timers of unknown mods**.
- To find programs that left their terminal, it reads the environment of your own processes, and keeps only `HC_TERMINAL_ID`.
- Some programs stay in the background on purpose (OpenCode's service, for example). Check before ending one.
- 100% CPU is one full core. Memory per mod isn't available.
- Optional companion: `usage-status` shows an icon that opens it, colored by CPU. Without it, use the palette or a key.
- No Windows support.

## Done when

- `herdr-app check mods/herdr-monitor` and `node --test test/*.test.mjs` pass.
- **Herdr Monitor** in the palette lists live terminals with figures within two seconds.
- A program left running by a closed terminal appears under **Needs a look**.
- Opening **Mods** lists the busy mods after 10 seconds.
- `herdr-app status` reports no errors from the mod.
