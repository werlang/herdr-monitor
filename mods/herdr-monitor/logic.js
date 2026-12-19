// What the readings mean: rates, who owns which process, and what looks wrong.
// Pure ESM with no `herdr` import, so it runs under plain Node in the tests.

/** Thresholds behind every warning the monitor shows. CPU: 100 is one full core. */
export const LIMITS = {
  restingCpu: 15,
  busyCpu: 90,
  appCpu: 20,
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

/** A command line as a person would name it: "opencode serve --service". */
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
  return [name, ...rest.slice(0, 2).map((w) => (w.includes("/") ? base(w) : w))].join(" ").slice(0, 60);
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
 * Everything that deserves a look, worst first.
 * @param {{agents: object[], detached: object[], app: object | null, now: number}} state
 */
export function findings({ agents, detached, app, now }) {
  const found = [];
  const add = (level, id, text, why) => found.push({ level, id, text, why });
  for (const a of agents) {
    const resting = RESTING.has(a.status);
    const rested = a.statusMs ? now - a.statusMs : 0;
    if (a.place.kind === "lost") add(2, a.id, `${a.name} is running without its chat`, "Its Agent Chat pane was closed");
    else if (a.place.kind === "hidden" && a.status) {
      if (resting && rested > LIMITS.hiddenRestMs) add(2, a.id, `${a.name} is hidden and idle`, `Nothing on screen shows it; idle for ${duration(rested / 1000)}`);
      else add(1, a.id, `${a.name} is running hidden`, "No pane shows this agent");
    }
    if (resting && a.cpu > LIMITS.restingCpu) add(2, a.id, `${a.name} says ${a.status} but uses ${percent(a.cpu)} CPU`, "An agent at rest should be near zero");
    else if (a.cpu > LIMITS.busyCpu) add(1, a.id, `${a.name} uses ${percent(a.cpu)} CPU`, "About a full core or more");
    if (a.mem > LIMITS.memory) add(1, a.id, `${a.name} holds ${bytes(a.mem)} of memory`, a.count === 1 ? "In one process" : `Across ${a.count} processes`);
    if (a.written > LIMITS.write) add(1, a.id, `${a.name} writes ${bytes(a.written)}/s to disk`, "Sustained writing");
  }
  for (const d of detached) {
    if (d.ended) add(2, d.id, `${d.name} outlived its terminal`, `${d.terminal} ended; still running after ${duration(d.age)}, ${bytes(d.mem)}`);
    if (d.cpu > LIMITS.restingCpu) add(2, d.id, `${d.name} uses ${percent(d.cpu)} CPU in the background`, "It left the terminal that started it");
  }
  if (app && app.cpu > LIMITS.appCpu) add(1, "app", `The Herdr window uses ${percent(app.cpu)} CPU`, "Mods run inside it: measure them to see which");
  if (app && app.spawned > LIMITS.appCpu) add(1, "app", `Commands started by mods use ${percent(app.spawned)} CPU`, "Too short-lived to list: measure mods to see whose");
  return found.sort((a, b) => b.level - a.level);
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
