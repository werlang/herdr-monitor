import assert from "node:assert/strict";
import test from "node:test";
import { byUse, commandName, bytes, cpuLevel, problems, groupProcesses, modsInUse, placeOf, totals, windowCommands, withRates } from "../mods/herdr-monitor/logic.js";
import { commandLabel, modFromStack, startCapture } from "../mods/herdr-monitor/profiler.js";

const proc = (pid, ppid, more = {}) => ({ pid, ppid, start: pid * 10, cpu: 0, childCpu: 0, mem: 1, read: 0, written: 0, args: "x", role: null, detached: null, ...more });

test("rates come from the difference and need the same process twice", () => {
  const before = { t: 10, processes: [proc(1, 0, { cpu: 5, childCpu: 1, written: 100 }), proc(2, 0, { cpu: 50 })] };
  const after = { t: 12, processes: [proc(1, 0, { cpu: 6, childCpu: 3, written: 300 }), proc(2, 0, { cpu: 1, start: 999 })] };
  const [a, reused] = withRates(after, before);
  assert.deepEqual([a.cpu, a.spawned, a.written], [50, 100, 100]);
  assert.equal(reused.cpu, null, "a reused pid is another process");
  assert.equal(withRates(after, null)[0].cpu, null);
  assert.equal(totals([a, reused]).cpu, 50);
});

test("processes go to their terminal, the app, the core, or the detached ones", () => {
  const rows = [
    proc(1, 0, { role: "core" }), proc(10, 1), proc(11, 10), proc(12, 1),
    proc(2, 0, { role: "app" }), proc(20, 2, { role: "core" }), proc(21, 2),
    proc(30, 0, { detached: "t9" }), proc(31, 30, { detached: "t9" }),
  ];
  const g = groupProcesses(rows, [{ address: "rpi/t1", pid: 10, state: "live" }]);
  const pids = (list) => list.map((p) => p.pid);
  assert.deepEqual(pids(g.terminals.get("rpi/t1")), [10, 11]);
  assert.deepEqual(pids(g.app), [2, 20, 21]);
  assert.deepEqual(pids(g.core), [1, 12]);
  assert.deepEqual([...g.detached.keys()], [30]);
  assert.deepEqual(pids(g.detached.get(30).processes), [30, 31]);
});

test("a terminal is hidden only when its machine's layout is known", () => {
  const world = { panes: [{ pane: "p1", terminal: "t1" }, { pane: "p2", mod: "agent-chat" }], spaces: [{ machine: null }], terminals: [{ address: "t1", state: "live" }, { address: "t7", state: "finished" }] };
  const kind = (address, more) => placeOf({ address, ...more }, world).kind;
  assert.equal(kind("t1"), "pane");
  assert.equal(kind("t2"), "hidden");
  assert.equal(kind("t2", { parent: "t1" }), "helper");
  assert.equal(kind("t2", { parent: "t7" }), "hidden");
  assert.equal(kind("t2", { labels: { "agent-chat.owner": "pane:p2" } }), "chat");
  assert.equal(kind("t2", { labels: { "agent-chat.owner": "pane:p9" } }), "lost");
  assert.equal(kind("t2", { labels: { "agent-chat.owner": "pane:rpi/p9" } }), "unknown");
  assert.equal(kind("rpi/t2"), "unknown");
});

test("problems cover the bad cases and leave a healthy agent alone", () => {
  const base = { id: "t1", status: "working", statusMs: 1, cpu: 5, mem: 1, written: 0, place: { kind: "pane" } };
  const check = (agent, more = {}) => Object.fromEntries(problems({ agents: [{ ...base, ...agent }], detached: [], herdr: { cpu: 25 }, now: 3_600_001, ...more }));
  assert.deepEqual(check({}), {});
  assert.deepEqual(check({ place: { kind: "hidden" }, status: "idle", cpu: 40 }), { t1: { level: 2, reasons: ["Hidden and idle for 1h", "Idle, but using CPU"] } });
  assert.deepEqual(check({ place: { kind: "hidden" }, status: null }), {}, "a plain hidden program is not an agent");
  assert.equal(check({ cpu: 120 }).t1.level, 1);
  assert.deepEqual(check({}, { detached: [{ id: "d", age: 60, cpu: 0 }], herdr: { cpu: 80 } }), {
    d: { level: 2, reasons: ["Left running for 1m after its terminal closed"] },
    herdr: { level: 1, reasons: ["Busier than usual: check the mods"] },
  });
});

test("levels and an order that ignores small changes", () => {
  assert.deepEqual([null, 59, 60, 149, 150].map(cpuLevel), [0, 0, 1, 1, 2]);
  const list = [{ n: "a", cpu: 1, mem: 5 }, { n: "b", cpu: 2, mem: 9 }, { n: "c", cpu: 50, mem: 1 }, { n: "d", cpu: null, mem: 2 }];
  assert.deepEqual(list.sort(byUse).map((i) => i.n), ["c", "b", "a", "d"]);
});

test("names, sizes and mods in the layout", () => {
  assert.equal(commandName("/opt/x/opencode.exe serve --service"), "opencode serve");
  assert.equal(commandName("node /a/b/playwright-mcp"), "playwright-mcp");
  assert.equal(commandName("/Users/me/Herdr Core.app/Contents/MacOS/herdr-core hold --socket /a/b.sock"), "herdr-core hold");
  assert.deepEqual([bytes(512), bytes(1536), bytes(466 * 1024 ** 2)], ["512 B", "1.5 KB", "466 MB"]);
  const layout = { children: [{ content: { mod: "files" } }, { content: { tab: "active", pane: { header: { content: { mod: "pane" } } } } }] };
  assert.deepEqual([...modsInUse(layout, [{ mod: "chat" }, { terminal: "t1" }])], [["files", 1], ["pane", 2], ["chat", 1]]);
});

test("the capture blames the calling mod, then leaves no trace", async () => {
  let clock = 0;
  const calls = [];
  const scope = {
    __prepare_theme: () => calls.push("theme"), __div: () => { clock += 2; return 7; },
    __host_async_call: (...a) => { calls.push(a[1]); return "promise"; },
    __gpui: { __context_members: () => ({}) },
  };
  const original = { ...scope, members: scope.__gpui.__context_members };
  const RealError = globalThis.Error;
  const as = (mod, body) => {
    globalThis.Error = class { stack = `at x (/h/mods/herdr-monitor/profiler.js?v=1:1)\nat render (/h/mods/${mod}/main.js?v=3:9:1)`; };
    try { return body(); } finally { globalThis.Error = RealError; }
  };
  let timer;
  const every = (scope.__timer_every = (_ms, handler) => { timer = handler; });
  const capture = startCapture({ scope, now: () => clock, maxMs: 5000 });
  const render = (mod) => as(mod, () => { scope.__prepare_theme(); scope.__gpui.__context_members(); clock += 3; scope.__div(); clock += 5; assert.equal(scope.__div(), 7); });
  render("slow"); render("slow"); clock += 100;
  assert.equal(as("git", () => scope.__host_async_call("herdr", "exec", "/usr/bin/git", ["-C", "/a", "status"])), "promise");
  scope.__gpui.__context_members(); clock += 10;
  await Promise.resolve(); await Promise.resolve();
  as("ticker", () => scope.__timer_every(100, (cx) => `ran ${cx}`));
  scope.__gpui.__context_members(); clock += 4;
  assert.equal(timer("cx"), "ran cx");
  await Promise.resolve(); await Promise.resolve();
  clock = 1000;
  const report = capture.stop();
  assert.deepEqual(report.mods.map((m) => [m.name, m.renders, m.execs]), [["slow", 2, 0], ["ticker", 0, 0], ["git", 0, 1]]);
  assert.ok(report.mods[0].slowest >= 8 && report.mods[0].slowest <= 12, "idle time after a render is not its cost");
  assert.equal(report.mods[1].callbackPercent, 0.4, "a timer is charged to the mod that made it");
  assert.equal(report.unnamedPerSec, 1);
  assert.equal(scope.__timer_every, every);
  assert.equal(timer("cx"), "ran cx", "a named timer works on after the capture");
  for (const key of ["__prepare_theme", "__div", "__host_async_call"]) assert.equal(scope[key], original[key]);
  assert.equal(scope.__gpui.__context_members, original.members);
});

test("an abandoned capture removes itself, and an unknown engine is refused", () => {
  let clock = 0;
  const div = () => 1;
  const scope = { __prepare_theme: () => {}, __div: div, __host_async_call: () => {}, __gpui: {} };
  startCapture({ scope, now: () => clock, maxMs: 100 });
  assert.notEqual(scope.__div, div);
  clock = 101;
  assert.equal(scope.__div(), 1);
  assert.equal(scope.__div, div);
  assert.throws(() => startCapture({ scope: {} }), /no __prepare_theme/);
  assert.equal(modFromStack("at f (native)"), null);
  assert.equal(commandLabel(["/usr/bin/git", ["-C", "/a b", "status"]]), "git status");
});

test("windowCommands sums a command's children under the command the window ran", () => {
  const list = [
    { pid: 1, ppid: 0, role: "app", args: "/Applications/Herdr.app/Contents/MacOS/Herdr", cpu: 20, mem: 100 },
    { pid: 2, ppid: 1, role: null, args: "bash /h/.config/herdr-app/mods/agent-economics/collect.sh /h/.config/herdr-app", cpu: 5, mem: 3, read: 10 },
    { pid: 3, ppid: 2, role: null, args: "jq -c select(.type)", cpu: 90, mem: 20, read: 90 },
    { pid: 4, ppid: 3, role: null, args: "xargs -0 jq", cpu: 1, mem: 1 },
    { pid: 5, ppid: 1, role: "core", args: "/h/.local/bin/herdr-core connect", cpu: 0, mem: 4 },
  ];
  const found = windowCommands(list);
  assert.equal(found.length, 2);
  const collector = found.find((c) => c.root.pid === 2);
  assert.equal(collector.name, "agent-economics: collect.sh");
  assert.equal(collector.cpu, 96);
  assert.equal(collector.read, 100);
  assert.equal(collector.count, 3);
  assert.equal(found.find((c) => c.root.pid === 5).name, "herdr-core connect");
  assert.deepEqual(windowCommands([list[0]]), []);
});
