import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, closeOverlay, exec, layout, machines, nextCommand, panes, props, readTextFile, run, settings, spaces, terminals, theme, window } from "herdr";
import { addressOn, bytes, commandName, duration, findings, groupProcesses, LIMITS, modProblems, modsInUse, percent, placeOf, totals, withRates } from "./logic.js";
import { startCapture } from "./profiler.js";

const POLL_MS = 3000;
/** Every how many polls the other machines and the mods' disk use are read. */
const SLOW_EVERY = 5;
const CAPTURE_MS = 10_000;
const CONFIRM_MS = 4000;
const TABS = [["agents", "Agents"], ["mods", "Mods"], ["background", "Background"]];
const PLACES = {
  chat: "Agent Chat",
  hidden: "Hidden",
  lost: "Hidden · chat closed",
  unknown: "Layout not loaded",
};

const sampler = () => `${appHome()}/mods/herdr-monitor/sampler.py`;

export default class HerdrMonitor extends View {
  init(_props, cx) {
    this.tab = "agents";
    this.sort = "cpu";
    this.open = new Set();
    /** Machine name ("" is this computer) -> { reading, rows, error }. */
    this.machines = new Map();
    this.storage = null;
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
      this.tab = name;
      cx.notify();
    }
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
    const model = { agents: [], detached: [], app: null, core: null, errors: [] };
    for (const [key, { rows, error }] of this.machines) {
      const machine = key || null;
      if (error) model.errors.push(`${machine ?? "This computer"}: ${error}`);
      const local = (address) => address.slice(machine ? machine.length + 1 : 0);
      const here = world.terminals.filter((t) => (t.address.includes("/") ? t.address.split("/")[0] : "") === key);
      const groups = groupProcesses(rows, here);
      for (const terminal of here) {
        if (terminal.state !== "live") continue;
        const processes = groups.terminals.get(terminal.address) ?? [];
        const agent = known.get(terminal.address);
        const place = placeOf(terminal, world);
        const status = agent?.status ?? (typeof terminal.status === "string" ? terminal.status : terminal.status?.state) ?? null;
        model.agents.push({
          ...totals(processes),
          id: terminal.address,
          name: place.pane?.name || terminal.name || terminal.title || terminal.program?.name || local(terminal.address),
          program: terminal.program?.name ?? terminal.argv?.[0] ?? "",
          status,
          statusMs: terminal.status_ms ?? null,
          created: terminal.created_ms,
          where: this.whereLabel(place, world),
          place,
          machine,
          processes,
        });
      }
      for (const { root, processes } of groups.detached.values()) {
        const terminal = addressOn(machine, root.detached);
        model.detached.push({
          ...totals(processes),
          id: `${key}:${root.pid}:${root.start}`,
          name: commandName(root.args),
          age: root.age,
          terminal,
          ended: !here.some((t) => t.address === terminal && t.state === "live"),
          machine,
          root,
          processes,
        });
      }
      if (!machine) {
        const own = groups.app.filter((p) => p.role === "app");
        model.app = { ...totals(own), spawned: totals(own).cpu == null ? null : own.reduce((n, p) => n + (p.spawned ?? 0), 0), children: groups.app.filter((p) => p.role !== "app") };
        model.core = { ...totals(groups.core), processes: groups.core };
      }
    }
    model.findings = findings({ ...model, now: Date.now() });
    return model;
  }

  whereLabel(place, world) {
    if (place.kind === "helper") return `Helper of ${place.parent}`;
    const pane = place.pane;
    if (!pane) return PLACES[place.kind] ?? "";
    for (const space of world.spaces) {
      const tab = space.tabs.find((candidate) => candidate.id === pane.tab);
      if (tab) return `${space.name} / ${tab.name}${place.kind === "chat" ? " · Agent Chat" : ""}`;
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
    const ready = this.machines.get("")?.reading;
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
      .child(this.header(t, model))
      .when(model.findings.length > 0, (el) => el.child(this.attention(t, model.findings)))
      .child(this.tabs(t, model))
      .child(
        v_flex().id("hm-body").flex_1().min_h(0).overflow_y_scrollbar().px(16).pb(16)
          .when(Boolean(this.notice), (el) => el.child(this.note(t, this.notice)))
          .children(model.errors.map((e) => this.note(t, e, t.blocked)))
          .when(!ready && !model.errors.length, (el) => el.child(this.note(t, "Reading processes…")))
          .when(Boolean(ready) && this.tab === "agents", (el) => el.children(this.agentRows(t, model)))
          .when(this.tab === "mods", (el) => el.children(this.modRows(t)))
          .when(Boolean(ready) && this.tab === "background", (el) => el.children(this.backgroundRows(t, model))),
      );
  }

  header(t, model) {
    const all = totals((this.machines.get("")?.rows ?? []));
    const hidden = model.agents.filter((a) => ["hidden", "lost"].includes(a.place.kind)).length;
    const left = model.detached.filter((d) => d.ended).length;
    const stat = (label, value, warn = false) =>
      v_flex().gap(2)
        .child(div().text_size(11).text_color(t.muted).child(label))
        .child(div().text_size(17).font_semibold().text_color(warn ? t.blocked : t.foreground).child(value));
    return h_flex().flex_none().flex_wrap().px(16).pt(16).pb(12).gap(28)
      .child(stat("CPU", percent(all.cpu)))
      .child(stat("Memory", bytes(all.mem)))
      .child(stat("Disk", all.read == null ? "–" : `${bytes(all.read + (all.written ?? 0))}/s`))
      .child(stat("Hidden", String(hidden), hidden > 0))
      .child(stat("Left behind", String(left), left > 0));
  }

  attention(t, list) {
    const most = this.open.has("findings") ? list.length : 3;
    return v_flex().flex_none().mx(16).mb(12).px(12).py(8).gap(6).rounded(8).bg(t.raised)
      .children(list.slice(0, most).map((f, i) =>
        h_flex().id(`hm-f-${i}`).gap(8).items_center().cursor_pointer()
          .on_click((_e, cx) => this.reveal(f.id, cx))
          .child(div().flex_none().w(7).h(7).rounded(4).bg(f.level > 1 ? t.blocked : t.working))
          .child(div().flex_none().max_w(420).truncate().child(f.text))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(f.why))))
      .when(list.length > 3, (el) => el.child(
        div().id("hm-f-more").cursor_pointer().text_size(12).text_color(t.accent)
          .on_click((_e, cx) => this.toggle("findings", cx))
          .child(most > 3 ? "Show less" : `Show ${list.length - 3} more`)));
  }

  /** Opens the tab and the row a warning is about. */
  reveal(id, cx) {
    this.tab = id === "app" ? "mods" : id.includes(":") ? "background" : "agents";
    this.open.add(id);
    cx.notify();
  }

  tabs(t, model) {
    const counts = { agents: model.agents.length, background: model.detached.length };
    return h_flex().flex_none().px(16).gap(18).border_b(1).border_color(t.border)
      .children(TABS.map(([id, label]) => {
        const on = this.tab === id;
        return h_flex().id(`hm-tab-${id}`).gap(6).py(8).cursor_pointer()
          .border_b(2).border_color(on ? t.accent : t.surface)
          .text_color(on ? t.foreground : t.muted)
          .on_click((_e, cx) => {
            this.tab = id;
            cx.notify();
          })
          .child(div().font_medium().child(label))
          .when(counts[id] > 0, (el) => el.child(div().text_color(t.dim).child(String(counts[id]))));
      }));
  }

  note(t, text, color = t.muted) {
    return div().py(8).text_size(12).text_color(color).child(text);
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

  headings(t, first, columns) {
    return h_flex().flex_none().pt(12).pb(6).gap(8).text_size(11).text_color(t.muted)
      .child(div().flex_1().min_w(0).child(first))
      .children(columns.map(([key, label, width]) =>
        h_flex().id(`hm-h-${first}-${key}`).flex_none().w(width).justify_end()
          .when(Boolean(key), (el) => el.cursor_pointer().text_color(this.sort === key ? t.foreground : t.muted)
            .on_click((_e, cx) => {
              this.sort = key;
              cx.notify();
            }))
          .child(label)));
  }

  usageColumns() {
    return [["cpu", "CPU", 60], ["mem", "Memory", 76], ...(this.wide() ? [["disk", "Disk", 92]] : [])];
  }

  disk(item) {
    return item.read == null && item.written == null ? null : (item.read ?? 0) + (item.written ?? 0);
  }

  usageCells(t, item) {
    const disk = this.disk(item);
    return [
      this.cell(t, percent(item.cpu), 60, item.cpu > LIMITS.busyCpu ? t.blocked : item.cpu > LIMITS.restingCpu ? t.working : t.foreground),
      this.cell(t, bytes(item.mem), 76, item.mem > LIMITS.memory ? t.working : t.foreground),
      ...(this.wide() ? [this.cell(t, disk == null ? "–" : `${bytes(disk)}/s`, 92, disk > 0 ? t.foreground : t.dim)] : []),
    ];
  }

  sorted(list) {
    const value = (item) => (this.sort === "mem" ? item.mem : this.sort === "disk" ? this.disk(item) : item.cpu) ?? -1;
    return [...list].sort((a, b) => value(b) - value(a) || b.mem - a.mem);
  }

  /** One expandable line: a title over its details, and figures on the right. */
  row(t, { id, dot, title, badge, detail, detailColor, cells, body }) {
    const open = this.open.has(id);
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(
        h_flex().id(`hm-r-${id}`).py(7).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggle(id, cx))
          .child(svg(`mods/herdr-monitor/chevron-${open ? "down" : "right"}.svg`).flex_none().size(10).text_color(t.dim))
          .when(Boolean(dot), (el) => el.child(div().flex_none().w(8).h(8).rounded(4).bg(dot)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(h_flex().gap(6).items_center().min_w(0)
              .child(div().min_w(0).truncate().child(title))
              .when(Boolean(badge), (el) => el.child(div().flex_none().px(5).rounded(4).bg(t.raised).text_size(11).text_color(t.muted).child(badge))))
            .child(div().truncate().text_size(12).text_color(detailColor ?? t.muted).child(detail)))
          .children(cells))
      .when(open, (el) => el.child(v_flex().pl(18).pb(10).gap(6).children(body())));
  }

  processList(t, processes) {
    return this.sorted(processes).slice(0, 12).map((p) =>
      h_flex().gap(8).text_size(12).text_color(t.muted)
        .child(div().flex_none().w(58).text_color(t.dim).child(String(p.pid)))
        .child(div().flex_1().min_w(0).truncate().child(commandName(p.args)))
        .children(this.usageCells(t, p)));
  }

  agentRows(t, model) {
    if (!model.agents.length) return [this.note(t, "No terminals are running.")];
    return [
      this.headings(t, "Terminal", this.usageColumns()),
      ...this.sorted(model.agents).map((a) => {
        const unseen = ["hidden", "lost"].includes(a.place.kind);
        return this.row(t, {
          id: a.id,
          dot: t[a.status] ?? t.unknown,
          title: a.name,
          badge: a.machine,
          detail: [a.program, a.where, a.status].filter(Boolean).join(" · "),
          detailColor: unseen ? t.blocked : t.muted,
          cells: this.usageCells(t, a),
          body: () => [
            div().text_size(12).text_color(t.muted).child(`${a.id} · open for ${duration((Date.now() - a.created) / 1000)} · ${a.count} processes`),
            ...this.processList(t, a.processes),
            h_flex().gap(8).pt(4)
              .child(this.button(t, `hm-show-${a.id}`, unseen ? "Peek" : "Show", () => this.show(a)))
              .child(this.button(t, `hm-end-${a.id}`, this.confirming === a.id ? "Click again to end it" : "End terminal",
                (cx) => this.confirm(a.id, () => run("terminal.kill", { terminal: a.id }), cx), t.blocked)),
          ],
        });
      }),
    ];
  }

  modRows(t) {
    const copies = modsInUse(layout(), panes());
    const measured = new Map((this.measured?.mods ?? []).map((m) => [m.name, m]));
    const shared = new Map();
    for (const [key, size] of this.storage?.shared.keys ?? []) {
      const owner = key.split(".")[0];
      shared.set(owner, [...(shared.get(owner) ?? []), `${key} ${bytes(size)}`]);
    }
    const names = [...new Set([...copies.keys(), ...measured.keys()])];
    const info = (name) => this.storage?.mods[name] ?? { data: 0, timers: [] };
    names.sort((a, b) => (measured.get(b)?.scriptPercent ?? 0) - (measured.get(a)?.scriptPercent ?? 0)
      || (measured.get(b)?.execs ?? 0) - (measured.get(a)?.execs ?? 0)
      || (info(a).timers[0] ?? Infinity) - (info(b).timers[0] ?? Infinity));
    const m = this.measured;
    const columns = [[null, "CPU", 56], [null, "Wakes", 60], [null, "Redraws", 64], [null, "Commands", 76]];
    return [
      h_flex().pt(12).gap(12).items_center()
        .child(this.button(t, "hm-measure", this.capture ? "Measuring…" : m ? "Measure again" : "Measure mods", (cx) => this.measure(cx)))
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child(
          this.capture ? `Use Herdr as usual for ${CAPTURE_MS / 1000} seconds.`
            : m ? `Measured over ${m.seconds.toFixed(0)} s: ${percent(m.mods.reduce((n, mod) => n + mod.scriptPercent, 0))} CPU in mod code, plus ${percent(m.unnamedPercent)} in ${m.unnamedPerSec.toFixed(0)} timer ticks/s without a name. A mod reloaded while measuring gets its timers named.`
              : "Mods share Herdr's process. Measuring watches them for 10 seconds to tell them apart.")),
      ...(this.measureError ? [this.note(t, this.measureError, t.blocked)] : []),
      this.headings(t, "Mod", columns),
      ...names.map((name) => {
        const seen = measured.get(name);
        const problems = seen ? modProblems(seen) : [];
        const { timers, data } = info(name);
        const count = copies.get(name) ?? 0;
        const figure = (value, text) => (m && !this.capture ? (value ? text(value) : "0") : "–");
        return this.row(t, {
          id: `mod/${name}`,
          dot: problems.length ? t.blocked : null,
          title: name,
          badge: count > 1 ? `${count} copies` : null,
          detail: problems.length ? problems.join(" · ")
            : timers.length ? `Fastest timer in its code: ${timers[0]} ms` : "No repeating timer in its code",
          detailColor: problems.length ? t.blocked : t.muted,
          cells: [
            this.cell(t, figure(seen?.scriptPercent, percent), 56),
            this.cell(t, figure(seen?.callbacksPerSec, (v) => `${v.toFixed(1)}/s`), 60),
            this.cell(t, figure(seen?.rendersPerSec, (v) => `${v.toFixed(1)}/s`), 64),
            this.cell(t, figure(seen?.execsPerSec, (v) => `${v.toFixed(1)}/s`), 76),
          ],
          body: () => {
            const lines = [
              ...(seen ? [`CPU: ${percent(seen.drawPercent)} drawing, ${percent(seen.callbackPercent)} in timers and clicks. Slowest redraw: ${seen.slowest.toFixed(1)} ms`] : []),
              ...(seen?.commands.slice(0, 8).map(([label, n]) => `Ran ${n}×: ${label}`) ?? []),
              ...(timers.length ? [`Timers in its code: ${timers.join(", ")} ms`] : []),
              ...(data ? [`Files on disk: ${bytes(data)}`] : []),
              ...(shared.get(name) ?? []).map((line) => `In shared.json: ${line}`),
            ];
            return (lines.length ? lines : ["Nothing else to report."]).map((line) =>
              div().text_size(12).text_color(t.muted).child(line));
          },
        });
      }),
    ];
  }

  backgroundRows(t, model) {
    const own = (id, title, detail, item, processes) => this.row(t, {
      id, title, detail, cells: this.usageCells(t, item), body: () => (processes.length ? this.processList(t, processes) : [this.note(t, "No process right now.")]),
    });
    const blank = { cpu: model.app?.spawned, mem: null, read: null, written: null };
    return [
      this.headings(t, "Left their terminal", this.usageColumns()),
      ...(model.detached.length ? [] : [this.note(t, "None. Every program is still under the terminal that started it.")]),
      ...this.sorted(model.detached).map((d) => this.row(t, {
        id: d.id,
        dot: d.ended ? t.blocked : t.idle,
        title: d.name,
        badge: d.machine,
        detail: `From ${d.terminal}, ${d.ended ? "which ended" : "still open"} · running for ${duration(d.age)}`,
        detailColor: d.ended ? t.blocked : t.muted,
        cells: this.usageCells(t, d),
        body: () => [
          div().text_size(12).text_color(t.muted).child(d.root.args),
          ...this.processList(t, d.processes),
          h_flex().pt(4).child(this.button(t, `hm-quit-${d.id}`, this.confirming === d.id ? "Click again to end it" : "End process",
            (cx) => this.confirm(d.id, () => this.endDetached(d, cx), cx), t.blocked)),
        ],
      })),
      this.headings(t, "Herdr itself", this.usageColumns()),
      ...(model.app ? [
        own("self/app", "Herdr window", "The app and every mod in it", model.app, []),
        own("self/commands", "Commands mods run", "Short programs such as git, added up after they end", blank, model.app.children),
      ] : []),
      ...(model.core ? [own("self/core", "herdr-core", "Keeps terminals alive, and the links to other machines", model.core, model.core.processes)] : []),
      ...(this.storage ? [this.note(t, `shared.json, rewritten whenever a mod saves shared state: ${bytes(this.storage.shared.size)}`)] : []),
    ];
  }
}
