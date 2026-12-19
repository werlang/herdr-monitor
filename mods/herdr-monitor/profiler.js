// Measures what each mod does inside the Herdr process, for a few seconds.
//
// All mods share one JavaScript engine, so the system only sees their sum. The
// engine looks up a few global functions by name on every render and every
// command; while a capture runs, those globals are wrapped to count calls, and
// the calling mod is read from the stack. They are internals of Herdr, not an
// API: `start` reports when they are missing, every wrapper calls the original
// first-hand whatever happens to the bookkeeping, and past its deadline a
// capture removes itself even if nobody is left to stop it.
//
// A timer is only a closure the engine holds, so a running one has no name until
// it uses its `cx` or starts a command. Timers created while a capture runs (a
// mod that reloads) are named for good; the rest are reported as unnamed.
// Array.prototype and friends would tell more, but Herdr freezes them so that no
// mod can change what the others share.

const ACTIVE = Symbol.for("herdr-monitor.capture");
/** Called once or more per element drawn; enough to see a render start and go on. */
const ELEMENTS = ["__div", "__h_flex", "__v_flex", "__svg", "__text", "__component"];
/** Calls that only wait, so they say nothing about work. */
const WAITING = new Set(["nextCommand", "watchFolder"]);

/** The mod a stack belongs to, skipping this file's own frames. */
export function modFromStack(stack) {
  for (const line of String(stack ?? "").split("\n")) {
    const found = line.match(/[\\/]mods[\\/]([^\\/]+)[\\/]([^?:)]+)/);
    if (found && found[2] !== "profiler.js") return found[1];
  }
  return null;
}

/** How a command shows in the report: its program and first plain argument. */
export function commandLabel(args) {
  const program = String(args?.[0] ?? "").split("/").pop();
  const list = Array.isArray(args?.[1]) ? args[1] : [];
  let word = list.find((a) => typeof a === "string" && /^[\w.:/-]{1,80}$/.test(a) && !a.startsWith("-"));
  if (word) word = word.split("/").pop();
  return word ? `${program} ${word}` : program;
}

/**
 * Starts a capture. `stop()` puts everything back and returns the report.
 * @param {{scope?: any, now?: () => number, maxMs?: number}} [options]
 */
export function startCapture({ scope = globalThis, now = () => performance.now(), maxMs = 30_000 } = {}) {
  scope[ACTIVE]?.restore();
  const gpui = scope.__gpui;
  for (const name of ["__prepare_theme", "__div", "__host_async_call"]) {
    if (typeof scope[name] !== "function") throw new Error(`this Herdr version has no ${name}`);
  }

  const started = now();
  const mods = new Map();
  const callbacks = { count: 0, ms: 0 };
  const undo = [];
  let render = null;
  let callback = null;
  let restored = false;

  const entry = (name) => {
    let mod = mods.get(name);
    if (!mod) mods.set(name, (mod = { renders: 0, ms: 0, slowest: 0, callbacks: 0, callbackMs: 0, commands: new Map(), files: 0 }));
    return mod;
  };

  /** Books the open render: from its start to the last element it made. */
  const closeRender = () => {
    if (!render) return;
    const { name, from, last } = render;
    render = null;
    if (!name) return;
    const mod = entry(name);
    mod.renders += 1;
    mod.ms += last - from;
    mod.slowest = Math.max(mod.slowest, last - from);
  };

  const restore = () => {
    if (restored) return;
    restored = true;
    // Last wrapped, first restored; leave alone what someone replaced since.
    for (const back of undo.reverse()) back();
    if (scope[ACTIVE] === handle) delete scope[ACTIVE];
  };

  const wrap = (target, name, before) => {
    const descriptor = target && Object.getOwnPropertyDescriptor(target, name);
    const original = descriptor?.value;
    if (typeof original !== "function") return;
    const wrapper = function (...args) {
      if (!restored) {
        try {
          if (now() - started > maxMs) restore();
          else before(args);
        } catch {
          // Bookkeeping must never break the mod that is running.
        }
      }
      return original.apply(this, args);
    };
    // Redefined, not assigned, so a list method stays out of `for…in`.
    Object.defineProperty(target, name, { ...descriptor, value: wrapper });
    undo.push(() => {
      if (target[name] === wrapper) Object.defineProperty(target, name, descriptor);
    });
  };

  const handle = {
    restore,
    name: (mod) => {
      if (callback) callback.name ??= mod;
    },
  };
  scope[ACTIVE] = handle;
  try {
    // The engine calls this right before each mod's render.
    wrap(scope, "__prepare_theme", () => {
      closeRender();
      const at = now();
      render = { name: null, from: at, last: at, entered: false };
    });
    for (const name of ELEMENTS) {
      wrap(scope, name, () => {
        if (!render) return;
        render.name ??= modFromStack(new Error().stack);
        render.last = now();
      });
    }
    // Makes the `cx` of every script entry: once for a render, else a callback
    // (timer, click). Their jobs run right after, which is when it has ended.
    wrap(gpui, "__context_members", () => {
      if (render && !render.entered) {
        render.entered = true;
        return;
      }
      if (callback) return;
      closeRender();
      callback = { name: null, tries: 0, from: now() };
      Promise.resolve().then(() => {
        const { name, from } = callback;
        const ms = now() - from;
        callback = null;
        if (name) {
          const mod = entry(name);
          mod.callbacks += 1;
          mod.callbackMs += ms;
        } else {
          callbacks.count += 1;
          callbacks.ms += ms;
        }
      });
    });
    for (const name of ["__timer_every", "__timer_after"]) {
      wrap(scope, name, (args) => {
        const mod = modFromStack(new Error().stack);
        const handler = args[1];
        if (!mod || typeof handler !== "function") return;
        // Outlives the capture, so the next one knows this timer too.
        args[1] = (cx) => {
          scope[ACTIVE]?.name(mod);
          return handler(cx);
        };
      });
    }
    wrap(scope, "__spawn", () => {
      if (callback && !callback.name) callback.name = modFromStack(new Error().stack);
    });
    wrap(scope, "__host_async_call", ([module, name, ...args]) => {
      if (module !== "herdr" || WAITING.has(name)) return;
      const mod = modFromStack(new Error().stack);
      if (!mod) return;
      if (callback) callback.name ??= mod;
      if (name === "exec" || name === "hc") {
        const label = name === "hc" ? commandLabel(["hc", args[0]]) : commandLabel(args);
        const { commands } = entry(mod);
        commands.set(label, (commands.get(label) ?? 0) + 1);
      } else entry(mod).files += 1;
    });
  } catch (error) {
    restore();
    throw error;
  }

  return {
    restore,
    stop() {
      closeRender();
      const seconds = Math.max(0.001, Math.min(now() - started, maxMs) / 1000);
      restore();
      return report(mods, callbacks, seconds);
    },
  };
}

/** Per-second figures, heaviest mod first. */
function report(mods, callbacks, seconds) {
  const rows = [...mods].map(([name, m]) => {
    const commands = [...m.commands].sort((a, b) => b[1] - a[1]);
    const execs = commands.reduce((n, [, count]) => n + count, 0);
    return {
      name,
      renders: m.renders,
      rendersPerSec: m.renders / seconds,
      drawPercent: m.ms / seconds / 10,
      callbackPercent: m.callbackMs / seconds / 10,
      scriptPercent: (m.ms + m.callbackMs) / seconds / 10,
      callbacksPerSec: m.callbacks / seconds,
      slowest: m.slowest,
      execs,
      execsPerSec: execs / seconds,
      commands,
      filesPerSec: m.files / seconds,
    };
  });
  rows.sort((a, b) => b.scriptPercent - a.scriptPercent || b.execs - a.execs);
  return {
    seconds,
    mods: rows,
    unnamedPerSec: callbacks.count / seconds,
    unnamedPercent: callbacks.ms / seconds / 10,
  };
}
