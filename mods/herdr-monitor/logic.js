// What the readings mean: rates, who owns which process, and what looks wrong.
// Pure ESM with no `herdr` import, so it runs under plain Node in the tests.

/** Thresholds behind every warning the monitor shows. CPU: 100 is one full core. */
export const LIMITS = {
  restingCpu: 15,
  busyCpu: 90,
  appCpu: 50,
  memory: 1.5 * 1024 ** 3,
  write: 5 * 1024 ** 2,
  hiddenRestMs: 30 * 60_000,
  rendersPerSec: 5,
  callbacksPerSec: 8,
  scriptPercent: 3,
  execsPerSec: 1,
};

const RESTING = new Set(["idle", "done"]);

/** A process across readings: pids get reused, start times with them don't. */
const identity = (p) => `${p.pid}:${p.start}`;

/**
 * Turns two cumulative readings of one machine into rates.
 * `cpu` is null until a process has been seen twice. `spawned` is the CPU of
 * children that already ended: short commands no process list ever shows.
 */
export function withRates(reading, previous) {
  const seconds = previous ? reading.t - previous.t : 0;
  const before = new Map((seconds > 0 ? previous.processes : []).map((p) => [identity(p), p]));
  return reading.processes.map((p) => {
    const old = before.get(identity(p));
    const rate = (key) => (old && p[key] != null && old[key] != null ? Math.max(0, p[key] - old[key]) / seconds : null);
    const percent = (key) => (old ? rate(key) * 100 : null);
    return { ...p, cpu: percent("cpu"), spawned: percent("childCpu"), read: rate("read"), written: rate("written") };
  });
}

/** Adds numbers, keeping null for "nothing known yet". */
const sum = (values) => values.reduce((total, v) => (v == null ? total : (total ?? 0) + v), null);

/** The totals of a group of processes. */
export function totals(processes) {
  const of = (key) => sum(processes.map((p) => p[key]));
  return { cpu: of("cpu"), mem: of("mem") ?? 0, read: of("read"), written: of("written"), count: processes.length };
}

const machineOf = (address) => (address.includes("/") ? address.slice(0, address.indexOf("/")) : null);

/**
 * Where a live terminal can be seen.
 * `pane`: in a pane. `chat`: drawn by the Agent Chat pane that started it.
 * `helper`: started by another live terminal. `unknown`: its machine's layout
 * isn't loaded, so nobody can tell. `lost`: its Agent Chat pane is gone.
 * `hidden`: running with nothing on screen.
 */
export function placeOf(terminal, { panes, spaces, terminals }) {
  const pane = panes.find((p) => p.terminal === terminal.address);
  if (pane) return { kind: "pane", pane };
  const machine = machineOf(terminal.address);
  if (!spaces.some((s) => (s.machine ?? null) === machine)) return { kind: "unknown" };
  const isLive = (address) => terminals.some((t) => t.address === address && t.state === "live");
  const owner = terminal.labels?.["agent-chat.owner"];
  if (owner) {
    const id = owner.slice(owner.indexOf(":") + 1);
    if (!spaces.some((s) => (s.machine ?? null) === machineOf(id))) return { kind: "unknown" };
    if (owner.startsWith("pane:")) {
      const chat = panes.find((p) => p.pane === id);
      return chat ? { kind: "chat", pane: chat } : { kind: "lost" };
    }
    return isLive(id) ? { kind: "chat", pane: panes.find((p) => p.terminal === id) } : { kind: "lost" };
  }
  if (terminal.parent && isLive(terminal.parent)) return { kind: "helper", parent: terminal.parent };
  return { kind: "hidden" };
}

/** Splits one machine's processes into terminals, Herdr's own, and detached ones. */
export function groupProcesses(processes, terminals) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const terminalOfPid = new Map(terminals.filter((t) => t.state === "live" && t.pid).map((t) => [t.pid, t.address]));
  const groups = { terminals: new Map(), app: [], core: [], detached: new Map() };
  for (const p of processes) {
    let owner = null;
    let app = false;
    let top = p;
    const seen = new Set();
    for (let at = p; at && !seen.has(at.pid); at = byPid.get(at.ppid)) {
      seen.add(at.pid);
      top = at;
      owner ??= terminalOfPid.get(at.pid) ?? null;
      app ||= at.role === "app";
    }
    if (owner) {
      if (!groups.terminals.has(owner)) groups.terminals.set(owner, []);
      groups.terminals.get(owner).push(p);
    } else if (p.detached) {
      const root = top.detached ? top : p;
      if (!groups.detached.has(root.pid)) groups.detached.set(root.pid, { root, processes: [] });
      groups.detached.get(root.pid).processes.push(p);
    } else if (app) groups.app.push(p);
    else groups.core.push(p);
  }
  return groups;
}

/** Full address of a terminal named by a process on `machine`. */
export const addressOn = (machine, id) => (machine ? `${machine}/${id}` : id);

/** A command line as a person would name it: "opencode serve". */
export function commandName(args) {
  const core = args.match(/\/herdr-core(?= |$)(.*)$/);
  const words = (core ? `herdr-core${core[1]}` : args).trim().split(/\s+/);
  const base = (word) => word.slice(word.lastIndexOf("/") + 1);
  const interpreters = /^(node|bun|deno|python[\d.]*|Python|sh|bash|zsh|ruby)$/;
  let name = base(words[0]).replace(/\.exe$/, "");
  let rest = words.slice(1);
  if (interpreters.test(name) && rest[0] && !rest[0].startsWith("-")) {
    name = base(rest[0]);
    rest = rest.slice(1);
  }
  const word = rest.find((w) => !w.startsWith("-"));
  return [name, ...(word ? [base(word)] : [])].join(" ").slice(0, 60);
}

/**
 * What the window started and is still running, one entry per command it ran,
 * with that command's children summed in: `collect.sh` and the `jq` it pipes
 * into count as one. A script under `mods/<name>/` is named after its mod.
 * @param {object[]} processes the window's group: the window and its descendants
 */
export function windowCommands(processes) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const groups = new Map();
  for (const p of processes) {
    if (p.role === "app") continue;
    let root = p;
    const seen = new Set([p.pid]);
    for (let up = byPid.get(p.ppid); up && up.role !== "app" && !seen.has(up.pid); up = byPid.get(up.ppid)) {
      seen.add(up.pid);
      root = up;
    }
    if (!groups.has(root.pid)) groups.set(root.pid, { root, processes: [] });
    groups.get(root.pid).processes.push(p);
  }
  return [...groups.values()].map(({ root, processes: list }) => {
    const mod = root.args.match(/\/mods\/([^/\s]+)\//)?.[1];
    const name = commandName(root.args);
    return { ...totals(list), name: mod ? `${mod}: ${name.split(" ")[0]}` : name, root };
  });
}

/** Names of the mods the layout and the panes hold, with how many copies. */
export function modsInUse(layout, panes) {
  const copies = new Map();
  const add = (name, n = 1) => name && copies.set(name, (copies.get(name) ?? 0) + n);
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.content?.mod) add(node.content.mod);
    const header = node.content?.pane?.header?.content?.mod;
    if (header) add(header, Math.max(1, panes.length));
    for (const child of node.children ?? []) walk(child);
    for (const float of node.floats ?? []) walk(float);
  };
  walk(layout);
  for (const pane of panes) add(pane.mod);
  return copies;
}

/**
 * How busy Herdr is as a whole: 0 calm, 1 busy, 2 heavy. 100 is one full core.
 * The status-bar icon (`monitorButton` in usage-status) uses the same limits.
 */
export const cpuLevel = (cpu) => (cpu >= 150 ? 2 : cpu >= 60 ? 1 : 0);

/**
 * What needs a look: id -> { level, reasons }, where level 2 is worse than 1.
 * @param {{agents: object[], detached: object[], herdr: object | null, now: number}} state
 */
export function problems({ agents, detached, herdr, now }) {
  const found = new Map();
  const add = (level, id, reason) => {
    const entry = found.get(id) ?? { level, reasons: [] };
    entry.level = Math.max(entry.level, level);
    entry.reasons.push(reason);
    found.set(id, entry);
  };
  for (const a of agents) {
    const resting = RESTING.has(a.status);
    const rested = a.statusMs ? now - a.statusMs : 0;
    if (a.place.kind === "lost") add(2, a.id, "Still running, but its chat was closed");
    else if (a.place.kind === "hidden" && a.status) {
      if (resting && rested > LIMITS.hiddenRestMs) add(2, a.id, `Hidden and idle for ${duration(rested / 1000)}`);
      else add(1, a.id, "Running hidden");
    }
    if (resting && a.cpu > LIMITS.restingCpu) add(2, a.id, "Idle, but using CPU");
    else if (a.cpu > LIMITS.busyCpu) add(1, a.id, "Using a full core");
    if (a.mem > LIMITS.memory) add(1, a.id, "High memory");
    if (a.written > LIMITS.write) add(1, a.id, "Writing a lot to disk");
  }
  for (const d of detached) {
    add(2, d.id, `Left running for ${duration(d.age)} after its terminal closed`);
    if (d.cpu > LIMITS.restingCpu) add(2, d.id, "Using CPU");
  }
  if (herdr && herdr.cpu > LIMITS.appCpu) add(1, "herdr", "Busier than usual: check the mods");
  return found;
}

/** Busiest first, in steps of 5% so rows don't trade places on every reading. */
export function byUse(a, b) {
  const step = (item) => Math.round((item.cpu ?? 0) / 5);
  return step(b) - step(a) || b.mem - a.mem;
}

/** Why a measured mod stands out, or [] when it behaves. */
export function modProblems(mod) {
  const problems = [];
  if (mod.rendersPerSec > LIMITS.rendersPerSec) problems.push(`redraws ${mod.rendersPerSec.toFixed(1)}×/s`);
  if (mod.scriptPercent > LIMITS.scriptPercent) problems.push(`${percent(mod.scriptPercent)} CPU`);
  if (mod.callbacksPerSec > LIMITS.callbacksPerSec) problems.push(`wakes ${mod.callbacksPerSec.toFixed(0)}×/s`);
  if (mod.execsPerSec > LIMITS.execsPerSec) problems.push(`${mod.execsPerSec.toFixed(1)} commands/s`);
  return problems;
}

/** "0.4%", "37%", or "–" before there is a rate. */
export function percent(value) {
  if (value == null) return "–";
  return value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

export function bytes(value) {
  if (value == null) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = value;
  let unit = 0;
  while (n >= 1000 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${unit === 0 || n >= 10 ? Math.round(n) : n.toFixed(1)} ${units[unit]}`;
}

export function duration(seconds) {
  if (seconds == null) return "–";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return `${Math.max(0, Math.floor(seconds))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
