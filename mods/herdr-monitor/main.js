import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, closeOverlay, exec, layout, machines, nextCommand, panes, props, readTextFile, run, settings, spaces, terminals, theme, window } from "herdr";
import { addressOn, bytes, byUse, commandName, cpuLevel, duration, groupProcesses, LIMITS, modProblems, modsInUse, percent, placeOf, problems, totals, windowCommands, withRates } from "./logic.js";
import { startCapture } from "./profiler.js";

const POLL_MS = 3000;
/** Every how many polls the other machines and the mods' disk use are read. */
const SLOW_EVERY = 5;
const CAPTURE_MS = 10_000;
const CONFIRM_MS = 4000;
const TABS = [["overview", "Overview"], ["mods", "Mods"]];
const PLACES = { hidden: "Hidden", lost: "Hidden", unknown: "Layout not loaded" };
/** Disk activity below this is background noise, not shown in rows. */
const QUIET_DISK = 10 * 1024;

const sampler = () => `${appHome()}/mods/herdr-monitor/sampler.py`;

export default class HerdrMonitor extends View {
  init(_props, cx) {
    this.tab = "overview";
    this.open = new Set();
    /** Machine name ("" is this computer) -> { reading, rows, error }. */
    this.machines = new Map();
    this.storage = null;
    /** Herdr's last CPU figures: one peak is not a problem, a run of them is. */
    this.recent = [];
    this.polls = 0;
    this.busy = false;
    this.capture = null;
    this.measured = null;
    this.measureError = null;
    this.confirming = null;
    this.notice = null;
    this.width = 0;
    if (checking()) return;
    // A second reading soon after the first, so rates show within a second.
    this.poll(cx);
    cx.timer.after(1000, (cx) => this.poll(cx));
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
    cx.spawn(async (cx) => {
      for (;;) this.command(await nextCommand(), cx);
    });
  }

  /** "herdr-monitor.<command>", from keys.json or the palette: a tab's name, or measure. */
  command(name, cx) {
    if (name === "measure") {
      this.tab = "mods";
      this.measure(cx);
    } else if (TABS.some(([id]) => id === name)) {
      this.select(name, cx);
    }
  }

  /** Switches tabs; the first visit to Mods measures them, since that is what it's for. */
  select(tab, cx) {
    this.tab = tab;
    if (tab === "mods" && !this.measured && !this.measureError) this.measure(cx);
    cx.notify();
  }

  close() {
    this.capture?.restore();
  }

  // ── Readings ───────────────────────────────────────────────────────────

  /** Whether anyone can see this copy: not in a background tab or a covered window. */
  shown() {
    if (!window()?.visible) return false;
    const id = props()?.pane;
    const pane = id && panes().find((p) => p.pane === id);
    if (!pane) return true;
    return spaces().some((s) => s.active && s.tabs.some((tab) => tab.active && tab.id === pane.tab));
  }

  poll(cx) {
    if (this.busy || !this.shown()) return;
    this.busy = true;
    const slow = this.polls % SLOW_EVERY <= 1;
    this.polls += 1;
    cx.spawn(async (cx) => {
      try {
        const others = slow ? machines().filter((m) => m.name && m.layout === "ready") : [];
        await Promise.all([this.read(null, slow), ...others.map((m) => this.read(m.name, false))]);
      } finally {
        this.busy = false;
        this.recent = [...this.recent, this.model().herdr?.cpu ?? 0].slice(-3);
        cx.notify();
      }
    });
  }

  /** Takes one reading of a machine and turns it into rates. */
  async read(machine, storage) {
    const key = machine ?? "";
    const before = this.machines.get(key);
    try {
      // Another machine doesn't have this file, so it gets the source itself.
      const args = machine ? ["-c", await readTextFile(sampler())] : [sampler(), ...(storage ? ["--home", appHome()] : [])];
      const result = await exec("python3", args, { on: machine, timeout: 15_000 });
      if (result.code !== 0) throw new Error(result.stderr.trim().split("\n").pop() || `exit ${result.code}`);
      const reading = JSON.parse(result.stdout);
      if (reading.storage) this.storage = reading.storage;
      this.machines.set(key, { reading, rows: withRates(reading, before?.reading), error: null });
    } catch (error) {
      this.machines.set(key, { ...before, rows: before?.rows ?? [], error: String(error?.message ?? error).slice(0, 160) });
    }
  }

  /** Joins processes with what Herdr knows about its terminals. */
  model() {
    const world = { panes: panes(), spaces: spaces(), terminals: terminals() };
    const known = new Map(agents().map((a) => [a.address, a]));
    const model = { agents: [], detached: [], herdr: null, errors: [] };
    for (const [key, { rows, error }] of this.machines) {
      const machine = key || null;
      if (error) model.errors.push(`${machine ?? "This computer"}: ${error}`);
      const here = world.terminals.filter((t) => (t.address.includes("/") ? t.address.split("/")[0] : "") === key);
      const groups = groupProcesses(rows, here);
      const live = new Set(here.filter((t) => t.state === "live").map((t) => t.address));
      for (const { root, processes } of groups.detached.values()) {
        const terminal = addressOn(machine, root.detached);
        if (live.has(terminal)) {
          // Left the process tree, but its terminal is open: part of its cost.
          groups.terminals.set(terminal, [...(groups.terminals.get(terminal) ?? []), ...processes]);
          continue;
        }
        model.detached.push({ ...totals(processes), kind: "detached", id: `${key}:${root.pid}:${root.start}`, name: commandName(root.args), age: root.age, terminal, machine, root, processes });
      }
      for (const terminal of here) {
        if (terminal.state !== "live") continue;
        const processes = groups.terminals.get(terminal.address) ?? [];
        const agent = known.get(terminal.address);
        const place = placeOf(terminal, world);
        model.agents.push({
          ...totals(processes),
          kind: "agent",
          id: terminal.address,
          name: place.pane?.name || terminal.name || terminal.title || terminal.program?.name || terminal.address,
          program: terminal.program?.name ?? terminal.argv?.[0] ?? "",
          status: agent?.status ?? (typeof terminal.status === "string" ? terminal.status : terminal.status?.state) ?? null,
          statusMs: terminal.status_ms ?? null,
          created: terminal.created_ms,
          where: this.whereLabel(place, world),
          place,
          machine,
          processes,
        });
      }
      if (!machine && rows.length) {
        const own = [...groups.app, ...groups.core];
        const window = groups.app.filter((p) => p.role === "app");
        const sum = totals(own);
        const spawned = window.reduce((n, p) => n + (p.spawned ?? 0), 0);
        model.herdr = { ...sum, cpu: sum.cpu == null ? null : sum.cpu + spawned, kind: "herdr", id: "herdr", name: "Herdr", machine, window: totals(window), spawned, commands: windowCommands(groups.app), core: totals(groups.core) };
      }
    }
    model.problems = problems({ ...model, herdr: this.recent.length === 3 ? { cpu: Math.min(...this.recent) } : null, now: Date.now() });
    const local = [...model.agents, ...model.detached, ...(model.herdr ? [model.herdr] : [])].filter((i) => !i.machine);
    model.total = totals(local);
    return model;
  }

  whereLabel(place, world) {
    if (place.kind === "helper") return `Helper of ${place.parent}`;
    const pane = place.pane;
    if (!pane) return PLACES[place.kind] ?? "";
    for (const space of world.spaces) {
      const tab = space.tabs.find((candidate) => candidate.id === pane.tab);
      if (tab) return `${space.name} / ${tab.name}`;
    }
    return PLACES[place.kind] ?? "";
  }

  // ── Actions ────────────────────────────────────────────────────────────

  measure(cx) {
    if (this.capture) return;
    this.measureError = null;
    try {
      this.capture = startCapture({ maxMs: CAPTURE_MS * 2 });
    } catch (error) {
      this.measureError = `Can't measure mods: ${error.message}`;
      cx.notify();
      return;
    }
    cx.timer.after(CAPTURE_MS, (cx) => {
      this.measured = this.capture.stop();
      this.capture = null;
      if (!this.measured.mods.length) this.measureError = "Nothing was drawn while measuring, or this Herdr version works differently.";
      cx.notify();
    });
    cx.notify();
  }

  /** Runs `action` on the second click within a few seconds. */
  confirm(id, action, cx) {
    if (this.confirming === id) {
      this.confirming = null;
      action();
    } else {
      this.confirming = id;
      cx.timer.after(CONFIRM_MS, (cx) => {
        if (this.confirming !== id) return;
        this.confirming = null;
        cx.notify();
      });
    }
    cx.notify();
  }

  /** Asks a detached process to quit, after checking the pid is still that process. */
  endDetached(item, cx) {
    cx.spawn(async (cx) => {
      await this.read(item.machine, false);
      const rows = this.machines.get(item.machine ?? "")?.rows ?? [];
      const still = rows.some((p) => p.pid === item.root.pid && p.start === item.root.start && p.detached);
      try {
        if (still) {
          const result = await exec("kill", [String(item.root.pid)], { on: item.machine });
          if (result.code !== 0) throw new Error(result.stderr.trim());
        }
        this.notice = still ? `Asked ${item.name} to quit` : `${item.name} had already ended`;
      } catch (error) {
        this.notice = `Couldn't end ${item.name}: ${error.message}`;
      }
      cx.notify();
    });
  }

  show(item) {
    if (item.place.kind === "pane") run("agent.focus", { terminal: item.id });
    else if (item.place.kind === "chat" && item.place.pane) run("pane.focus", { pane: item.place.pane.pane });
    else {
      run("terminal.peek", { terminal: item.id });
      return;
    }
    if (props()?.overlay) closeOverlay(props().overlay);
  }

  toggle(id, cx) {
    if (!this.open.delete(id)) this.open.add(id);
    cx.notify();
  }

  // ── Drawing ────────────────────────────────────────────────────────────

  render(_cx) {
    const t = theme();
    const model = this.model();
    const ready = Boolean(this.machines.get("")?.reading);
    return v_flex()
      .id("herdr-monitor")
      .size_full()
      .bg(t.surface)
      .text_color(t.foreground)
      .text_size(13)
      .on_size_change((size, cx) => {
        this.width = size.width / (settings().zoom || 1);
        cx.notify();
      })
      .child(this.header(t, model, ready))
      .child(this.tabs(t))
      .child(
        v_flex().id("hm-body").flex_1().min_h(0).overflow_y_scrollbar().px(16).pb(16)
          .when(Boolean(this.notice), (el) => el.child(this.note(t, this.notice)))
          .children(model.errors.map((e) => this.note(t, e, t.blocked)))
          .children(this.tab === "mods" ? this.modRows(t) : ready ? this.overviewRows(t, model) : []),
      );
  }

  /** The answer first: is anything wrong, then how much Herdr uses here. */
  header(t, model, ready) {
    const count = model.problems.size;
    const worst = Math.max(0, ...[...model.problems.values()].map((p) => p.level));
    const { cpu, mem, read, written } = model.total;
    const known = cpu != null;
    const figure = (label, value, color = t.foreground) =>
      v_flex().flex_none().items_end().gap(1)
        .child(div().font_semibold().text_size(15).text_color(color).child(value))
        .child(div().text_size(11).text_color(t.muted).child(label));
    return h_flex().flex_none().px(16).pt(16).pb(10).gap(22).items_center()
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(16).font_semibold()
          .text_color(worst > 1 ? t.blocked : worst ? t.working : t.foreground)
          .child(!ready ? "Reading processes…" : count ? `${count} ${count === 1 ? "thing needs" : "things need"} a look` : "Everything looks fine"))
        .child(div().truncate().text_size(12).text_color(t.muted).child("Used by Herdr on this computer")))
      .child(figure("CPU", percent(cpu), [t.foreground, t.working, t.blocked][cpuLevel(cpu)]))
      .child(figure("Memory", ready ? bytes(mem) : "–"))
      .child(figure("Disk", known ? `${bytes((read ?? 0) + (written ?? 0))}/s` : "–"));
  }

  tabs(t) {
    return h_flex().flex_none().px(16).gap(18).border_b(1).border_color(t.border)
      .children(TABS.map(([id, label]) => {
        const on = this.tab === id;
        return div().id(`hm-tab-${id}`).py(7).cursor_pointer().font_medium()
          .border_b(2).border_color(on ? t.accent : t.surface)
          .text_color(on ? t.foreground : t.muted)
          .on_click((_e, cx) => this.select(id, cx))
          .child(label);
      }));
  }

  note(t, text, color = t.muted) {
    return div().py(6).text_size(12).text_color(color).child(text);
  }

  button(t, id, label, onClick, color = t.foreground) {
    return div().id(id).flex_none().h(24).px(10).flex().items_center().rounded(6).cursor_pointer()
      .text_size(12).bg(t.raised).text_color(color).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      })
      .child(label);
  }

  /** A right-aligned figure; the same widths in headings and rows keep columns straight. */
  cell(t, text, width, color = t.foreground) {
    return h_flex().flex_none().w(width).justify_end().text_color(color).child(text);
  }

  wide() {
    return this.width === 0 || this.width > 560;
  }

  headings(t, title, columns) {
    return h_flex().flex_none().pt(14).pb(4).gap(8).text_size(11).text_color(t.muted)
      .child(div().flex_1().min_w(0).font_semibold().text_size(12).child(title))
      .children(columns.map(([label, width]) => h_flex().flex_none().w(width).justify_end().child(label)));
  }

  usageHeadings(t, title) {
    return this.headings(t, title, [["CPU", 52], ["Memory", 70], ...(this.wide() ? [["Disk", 82]] : [])]);
  }

  usageCells(t, item) {
    const disk = (item.read ?? 0) + (item.written ?? 0);
    return [
      this.cell(t, percent(item.cpu), 52, item.cpu > LIMITS.busyCpu ? t.blocked : item.cpu > LIMITS.restingCpu ? t.working : item.cpu >= 1 ? t.foreground : t.dim),
      this.cell(t, item.mem ? bytes(item.mem) : "–", 70, item.mem > LIMITS.memory ? t.working : t.foreground),
      ...(this.wide() ? [this.cell(t, disk > QUIET_DISK ? `${bytes(disk)}/s` : "–", 82, disk > QUIET_DISK ? t.foreground : t.dim)] : []),
    ];
  }

  /** One line: a title over its details, figures on the right; a click opens `body`. */
  row(t, { id, dot, title, badge, detail, detailColor, actions = [], cells, body }) {
    const open = this.open.has(id);
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(
        h_flex().id(`hm-r-${id}`).py(6).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggle(id, cx))
          .child(svg(`mods/herdr-monitor/chevron-${open ? "down" : "right"}.svg`).flex_none().size(10).text_color(t.dim))
          .child(div().flex_none().w(8).h(8).rounded(4).when(Boolean(dot), (el) => el.bg(dot)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(h_flex().gap(6).items_center().min_w(0)
              .child(div().min_w(0).truncate().child(title))
              .when(Boolean(badge), (el) => el.child(div().flex_none().px(5).rounded(4).bg(t.raised).text_size(11).text_color(t.muted).child(badge))))
            .when(Boolean(detail), (el) => el.child(div().truncate().text_size(12).text_color(detailColor ?? t.muted).child(detail))))
          .children(actions)
          .children(cells))
      .when(open, (el) => el.child(v_flex().pl(34).pb(10).gap(5).children(body())));
  }

  detailLine(t, label, item, indent = 0) {
    return h_flex().gap(8).pl(indent).text_size(12).text_color(t.muted)
      .child(div().flex_1().min_w(0).truncate().child(label))
      .children(this.usageCells(t, item));
  }

  /**
   * Commands the window started that outlive a reading, summed, then the busy
   * ones by name, so the lines above add up to the Herdr row.
   */
  commandLines(t, commands) {
    if (!commands.length) return [];
    const busy = commands.filter((c) => (c.cpu ?? 0) >= 1 || (c.read ?? 0) + (c.written ?? 0) >= 1024 ** 2).sort(byUse);
    return [
      this.detailLine(t, "Longer commands run by mods", totals(commands)),
      ...busy.slice(0, 4).map((c) => this.detailLine(t, c.name, c, 14)),
    ];
  }

  endButton(t, item) {
    const act = item.kind === "detached" ? (cx) => this.endDetached(item, cx) : () => run("terminal.kill", { terminal: item.id });
    return this.button(t, `hm-end-${item.id}`, this.confirming === item.id ? "Click to confirm" : "End", (cx) => this.confirm(item.id, () => act(cx), cx), t.blocked);
  }

  /** What can be done about a row, in words that say where it leads. */
  actions(t, item) {
    if (item.kind === "herdr") return [this.button(t, "hm-mods", "See mods", (cx) => this.select("mods", cx))];
    if (item.kind === "detached") return [this.endButton(t, item)];
    const seen = ["pane", "chat"].includes(item.place.kind);
    return [this.button(t, `hm-show-${item.id}`, seen ? "Go to" : "Peek", () => this.show(item)), this.endButton(t, item)];
  }

  itemRow(t, item, problem) {
    const details = {
      agent: () => [item.status, item.where !== item.name && item.where].filter(Boolean).join(" · ") || item.program,
      detached: () => "",
      herdr: () => "The window, its mods and the terminal server",
    };
    return this.row(t, {
      id: item.id,
      dot: problem ? (problem.level > 1 ? t.blocked : t.working) : null,
      title: item.name,
      badge: item.machine,
      detail: problem ? problem.reasons.join(" · ") : details[item.kind](),
      detailColor: problem?.level > 1 ? t.blocked : problem ? t.working : t.muted,
      // Beside the problem, where they're needed; elsewhere only once opened.
      actions: problem && this.wide() ? this.actions(t, item) : [],
      cells: this.usageCells(t, item),
      body: () => this.itemBody(t, item, Boolean(problem) && this.wide()),
    });
  }

  itemBody(t, item, actionsShown) {
    const facts = {
      agent: () => `${item.program} · ${item.id} · open for ${duration((Date.now() - item.created) / 1000)}`,
      detached: () => `Started in ${item.terminal} · process ${item.root.pid}`,
    };
    const lines = item.kind === "herdr"
      ? [
        this.detailLine(t, "Window and mods", item.window),
        this.detailLine(t, "Short commands run by mods (git, ssh…)", { cpu: item.spawned }),
        ...this.commandLines(t, item.commands),
        this.detailLine(t, "Terminal server", item.core),
        ...(this.storage ? [this.note(t, `Shared state on disk: ${bytes(this.storage.shared.size)}`)] : []),
      ]
      : [
        div().text_size(12).text_color(t.muted).child(facts[item.kind]()),
        ...[...item.processes].sort(byUse).slice(0, 8).map((p) => this.detailLine(t, commandName(p.args), p)),
        ...(item.processes.length > 8 ? [div().text_size(12).text_color(t.dim).child(`and ${item.processes.length - 8} more processes`)] : []),
      ];
    return [...lines, ...(actionsShown ? [] : [h_flex().gap(8).pt(4).children(this.actions(t, item))])];
  }

  overviewRows(t, model) {
    const all = [...model.agents, ...model.detached, ...(model.herdr ? [model.herdr] : [])].sort(byUse);
    const bad = all.filter((i) => model.problems.has(i.id)).sort((a, b) => model.problems.get(b.id).level - model.problems.get(a.id).level);
    const fine = all.filter((i) => !model.problems.has(i.id));
    const section = (title, list) => (list.length ? [this.usageHeadings(t, title), ...list.map((i) => this.itemRow(t, i, model.problems.get(i.id)))] : []);
    return [...section("Needs a look", bad), ...section("Running normally", fine)];
  }

  modRows(t) {
    const copies = modsInUse(layout(), panes());
    const m = this.measured;
    const measured = new Map((m?.mods ?? []).map((mod) => [mod.name, mod]));
    const shared = new Map();
    for (const [key, size] of this.storage?.shared.keys ?? []) {
      const owner = key.split(".")[0];
      shared.set(owner, (shared.get(owner) ?? 0) + size);
    }
    const info = (name) => this.storage?.mods[name] ?? { data: 0, timers: [] };
    const trouble = (name) => (measured.has(name) ? modProblems(measured.get(name)) : []);
    const names = [...new Set([...copies.keys(), ...measured.keys()])].sort((a, b) =>
      trouble(b).length - trouble(a).length || (measured.get(b)?.scriptPercent ?? 0) - (measured.get(a)?.scriptPercent ?? 0) || a.localeCompare(b));
    const isQuiet = (name) => !trouble(name).length && !((measured.get(name)?.scriptPercent ?? 0) >= 0.1);
    const quiet = m ? names.filter(isQuiet) : [];
    const showAll = this.open.has("quiet-mods");
    const status = this.capture ? `Measuring for ${CAPTURE_MS / 1000} seconds. Keep using Herdr as usual.`
      : m ? `Measured for ${m.seconds.toFixed(0)} seconds.` : "Measuring takes 10 seconds and shows which mods are busy.";
    const row = (name) => {
      const seen = measured.get(name);
      const bad = trouble(name);
      const { timers, data } = info(name);
      const figure = (value, text) => (seen && value >= 0.05 ? text(value) : "–");
      const rate = (v) => `${v.toFixed(1)}/s`;
      const color = (value) => (value >= 0.05 ? t.foreground : t.dim);
      return this.row(t, {
        id: `mod/${name}`,
        dot: bad.length ? t.working : null,
        title: name,
        detail: bad.join(" · "),
        detailColor: t.working,
        cells: [
          this.cell(t, figure(seen?.scriptPercent, percent), 52, color(seen?.scriptPercent)),
          this.cell(t, figure(seen?.rendersPerSec, rate), 70, color(seen?.rendersPerSec)),
          this.cell(t, figure(seen?.execsPerSec, rate), 82, color(seen?.execsPerSec)),
        ],
        body: () => {
          const lines = [
            ...(seen?.commands.slice(0, 5).map(([label, n]) => `Ran ${label} ${n} times`) ?? []),
            ...(seen ? [`Woke up ${seen.callbacksPerSec.toFixed(1)} times a second; slowest redraw ${seen.slowest.toFixed(1)} ms`] : []),
            ...(timers.length ? [`Timers in its code: every ${timers.join(", ")} ms`] : []),
            ...(data || shared.get(name) ? [`Stores ${bytes(data + (shared.get(name) ?? 0))} on disk`] : []),
            ...(copies.get(name) > 1 ? [`${copies.get(name)} copies open`] : []),
          ];
          return (lines.length ? lines : ["Nothing to report."]).map((line) => div().text_size(12).text_color(t.muted).child(line));
        },
      });
    };
    const unnamed = m && m.unnamedPercent >= 0.1 ? [this.row(t, {
      id: "mod/?",
      dot: m.unnamedPercent > LIMITS.scriptPercent ? t.working : null,
      title: "Timers of unknown mods",
      detail: `${m.unnamedPerSec.toFixed(0)} ticks a second, all mods together`,
      cells: [this.cell(t, percent(m.unnamedPercent), 52), this.cell(t, "–", 70, t.dim), this.cell(t, "–", 82, t.dim)],
      body: () => ["Timers started before measuring don't say whose they are.", "To find out, press Reload all in Mod Manager while measuring, then measure again."]
        .map((line) => div().text_size(12).text_color(t.muted).child(line)),
    })] : [];
    return [
      h_flex().pt(12).gap(12).items_center()
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child(status))
        .when(!this.capture, (el) => el.child(this.button(t, "hm-measure", m ? "Measure again" : "Measure", (cx) => this.measure(cx)))),
      ...(this.measureError ? [this.note(t, this.measureError, t.blocked)] : []),
      ...(m ? [this.headings(t, "Mod", [["CPU", 52], ["Redraws", 70], ["Commands", 82]])] : []),
      ...unnamed,
      ...(m ? names.filter((name) => !isQuiet(name)).map(row) : []),
      ...(quiet.length ? [
        div().id("hm-quiet").py(8).cursor_pointer().text_size(12).text_color(t.accent)
          .on_click((_e, cx) => this.toggle("quiet-mods", cx))
          .child(showAll ? "Hide quiet mods" : `Show ${quiet.length} quiet ${quiet.length === 1 ? "mod" : "mods"}`),
        ...(showAll ? quiet.map(row) : []),
      ] : []),
    ];
  }
}
