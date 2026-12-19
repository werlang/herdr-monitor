# Herdr Monitor

A dialog or tab showing what Herdr's agents, mods and leftover processes use in CPU, memory and disk, with warnings for hidden or misbehaving ones.

## Built from

- `mods/herdr-monitor/` (`main.js`, `logic.js`, `profiler.js`, `sampler.py`), opened from the command palette. No layout change is needed.
- `terminals()`, `panes()`, `spaces()` and `agents()` for what is on screen; `python3` for process usage.

## Done when

- `herdr-app check mods/herdr-monitor` passes.
- **Herdr Monitor** in the palette lists live terminals with figures within two seconds.
- **Measure mods** fills in the Mods table after 10 seconds.
