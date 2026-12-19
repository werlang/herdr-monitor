# herdr-monitor

Source of the `herdr-monitor` Herdr app mod. After any change run `node --test test/*.test.mjs` and `./sync.sh`, which copies the mod to `~/.config/herdr-app/mods/` and checks it. Never edit the live folder. To publish, follow `.agents/skills/herdr-publish/SKILL.md`; bump `version` in `mod.json` with each release.

- `sampler.py`: one reading of Herdr's processes (macOS and Linux), as cumulative counters. Standard library, Python 3.9. Read-only. It reads other processes' environments only to find `HC_TERMINAL_ID`; never output anything else from them. Remote machines get its source through `python3 -c`.
- `logic.js`: rates, grouping, where a terminal is visible, warnings and their `LIMITS`. Pure, no `herdr` import.
- `profiler.js`: the opt-in capture behind **Measure mods**. Pure, no `herdr` import.
- `main.js`: polling, actions and drawing.

Rules:

- The capture wraps undocumented engine globals (`__prepare_theme`, `__div`, `__host_async_call`…). Keep it started by the person (the button, or opening Mods), time-limited and self-removing, and never let its bookkeeping throw into a mod. Don't try to get around the prototypes Herdr freezes.
- Don't poll when the copy isn't visible. This mod must stay cheaper than what it measures.
- Problems come first and once: a row is under **Needs a look** or under **Running normally**, never both. Color means a problem, not a status.
- `cpuLevel`'s limits are repeated in `monitorButton` of `usage-status`, which colors the icon; change both.
- `mod.open` toggles the dialog: a second call closes it.
- Agent Chat's hidden terminals are legitimate while the pane in their `agent-chat.owner` label exists.
- `herdr-app check` skips the readings, so also look at the live window: `herdr-app do herdr-monitor.overview` (or `mods`, `measure`) while it is open, then `herdr-app shot`.
