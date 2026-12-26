// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState, type DragEvent, type RefObject } from "react";
import {
  ApiError,
  cancelTask,
  getProject,
  listen,
  newRequestId,
  recover,
  runCommand,
  saveProject,
  startTask,
  type Bounds,
  type Command,
  type CommandResult,
  type Deviation,
  type Feature,
  type FitOrder,
  type Part,
  type Project,
  type Task,
  type TaskOrder,
} from "./api";
import { number } from "./App";
import { Variants } from "./Variants";
import { AreaTools } from "./AreaTools";
import { FeatureDialog, type Tool } from "./FeatureDialog";
import { featureIcon, KINDS, kindOf, type Menu } from "./features";
import { HeatMap, useHeat, type HeatAt } from "./HeatMap";
import { Icon } from "./icons";
import { ExportPanel, exportable } from "./ExportPanel";
import { ACCEPT, ImportDialog, useImport } from "./Import";
import { Measure } from "./Measure";
import { Move, type Unapplied } from "./Move";
import { describe, remember, remembered, SCHEMES, type Navigation, type Scheme } from "./navigation";
import { ScanTools } from "./ScanTools";
import { DrawSketch, StartSketch } from "./SketchPanel";
import { newSection, Section, useSection, type SectionAt } from "./Section";
import { Simulations } from "./Simulations";
import { Parameters, type RegisterEdit } from "./Parameters";
import { PartMenu, type MenuAt } from "./PartMenu";
import { Item, Popup, type At } from "./Popup";
import { RemovePart, type Removal } from "./RemovePart";
import { Timeline } from "./Timeline";
import type { View } from "./view";
import { Viewport } from "./Viewport";

const MAC = navigator.platform.startsWith("Mac");
const keys = (key: string) => (MAC ? `⌘${key}` : `Ctrl+${key}`);

type Notice = { text: string; kind: "error" | "warning" | "done"; offer?: { label: string; accept: () => void } };

const length = (mm: number) => mm.toLocaleString("en-US", { maximumFractionDigits: 2 });
const size = ({ size: [x, y, z] }: Bounds) => `${length(x)} × ${length(y)} × ${length(z)} mm`;

/** Two decimals do not tell 0.249 from 0.251 against a tolerance of 0.25. */
const deviation = ({ maxDeviation: d, tolerance }: Deviation) =>
  `${(Number(d.toFixed(2)) <= tolerance) === (d <= tolerance) ? d.toFixed(2) : d.toFixed(3)} mm`;

const running = (task: Task | null | undefined) => task?.state === "running" || task?.state === "stopping";

/** Parts of the timeline that are no bodies. */
const GLASS: Record<string, string> = { sketch: "Sketch", plane: "Construction plane", axis: "Construction axis" };

/** What a task is doing. */
const doing = ({ kind, state, file, triangles, done, total, text }: Task) => {
  if (state === "stopping") return "Cancelling…";
  if (kind === "import") return `Reading ${file}: ${done}%`;
  if (kind === "export_check") return `${text || "Checking the export…"} ${done}%`;
  const steps = total > 1 ? ` ${done} of ${total}` : "";
  return `Fitting ${kind === "smooth" ? "a surface" : "patches"} to ${number(triangles)} triangles…${steps}`;
};

/** How a task has ended. */
const outcome = (task: Task): Notice => {
  const { kind, state, file, message } = task;
  const what = kind === "import" ? `The import of ${file}` : kind === "export_check" ? "The export check" : "The surface fit";
  if (state === "cancelled") return { text: `${what} was cancelled.`, kind: "done" };
  if (state === "failed") return { text: `${what} failed: ${message}`, kind: "error" };
  if (task.kind === "export_check") return { text: `Export check of “${task.result!.part.name}”: ${task.result!.summary}`, kind: "done" };
  const { name, warnings, faces, solid, freeEdges, ...rest } = task.result!;
  if (kind === "import") return { text: [`Imported “${name}”.`, ...warnings].join(" "), kind: warnings.length ? "warning" : "done" };
  const fit = rest as Deviation;
  const patches = `${faces} ${faces === 1 ? "patch" : "patches"}, ${solid ? "a closed solid" : `open, ${freeEdges} free edges`}. `;
  const verdict = `${fit.withinTolerance ? "within" : "more than"} the tolerance of ${fit.tolerance} mm`;
  const text = `Fitted “${name}”: ${kind === "patches" ? patches : ""}At most ${deviation(fit)} from the scan (${verdict}).`;
  return { text: [text, ...warnings].join(" "), kind: fit.withinTolerance && !warnings.length ? "done" : "warning" };
};

/** The field in which a part is being renamed. */
const draft = () => document.querySelector<HTMLInputElement>("input[data-draft]");

export function Editor({ id, leave, onLoggedOut }: {
  id: string;
  leave: RefObject<(() => Promise<boolean>) | null>;
  onLoggedOut: () => void;
}) {
  const [project, setProject] = useState<Project | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<number | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [connected, setConnected] = useState(true);
  const [files, setFiles] = useState<File[]>([]);
  const [panel, setPanel] = useState<"export" | "tunnel" | "measure" | "section" | "heat" | "scan" | "area" | "move" | "feature" | "sketch" | "parameters" | null>(null);
  const [cut, setCut] = useState<SectionAt | null>(null);
  const [heat, setHeat] = useState<HeatAt | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  /** The feature that is made or edited in its panel; every opening is a new one. */
  const [tool, setTool] = useState<Tool & { opened: number }>({ type: "", opened: 0 });
  /** The sketch in its panel; null while its plane is chosen. */
  const [drawing, setDrawing] = useState<number | null>(null);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [kinds, setKinds] = useState<(At & { menu: Menu }) | null>(null);
  const [navigation, setNavigation] = useState(remembered);
  const latest = useRef<Project | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // A variant command is bound to the displayed revision. Wait for local changes to reach the tree first.
  const [changing, setChanging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  /** A name the user typed that is not in the project. Until they decide about it nothing is saved. */
  const undecided = useRef<Notice | null>(null);
  const naming = useRef<Promise<unknown> | null>(null);
  const view = useRef<View | null>(null);
  // Events may precede the POST response. Only the initiating workflow reports its own outcome.
  const startedHere = useRef("");
  /** The task that this page has started, and one of somebody else (or from before a reload) that it saw. */
  const ours = useRef<{ id: string; ended: (task: Task | null) => void } | null>(null);
  const watched = useRef("");
  /** A move that is shown, but is no step of the project yet. */
  const unapplied = useRef<Unapplied | null>(null);

  const [moving, setMoving] = useState(false);
  const edits = useRef(new Map<string, () => Promise<boolean>>());
  const [editingParameter, setEditingParameter] = useState(false);
  const register = useCallback<RegisterEdit>((name, commit) => {
    if (commit) edits.current.set(name, commit);
    else edits.current.delete(name);
    setEditingParameter(edits.current.size > 0);
  }, []);
  const commitEdits = useCallback(async () => {
    for (const commit of [...edits.current.values()]) if (!(await commit())) return false;
    const move = unapplied.current;
    if (!move?.waiting()) return true;
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
    return move.apply();
  }, []);
  const pending = moving || editingParameter;

  const section = useSection(project, cut, view);
  const heated = useHeat(project, heat, view);

  const drawn = useRef<number | null>(null);
  // Commands awaiting a pick or a network answer must never be replayed against a
  // different design. A -> B -> A is still a new editing context.
  const context = useRef(0);
  const generation = context.current;
  const show = useCallback((next: Project) => {
    if (!next.variants) throw new Error("The server runs another version of AeroCAD now. Reload the page.");
    // Answers can overtake each other; an older state never replaces a newer one. Another session counts anew.
    if (latest.current && next.session === latest.current.session && next.revision < latest.current.revision) return;
    if (latest.current && next.variants.active !== latest.current.variants.active) {
      context.current++;
      unapplied.current?.cancel();
      view.current?.acceptPreview(false);
      view.current?.showPreview(null);
      setSelected(null);
      setRenaming(null);
      setMenu(null);
      setKinds(null);
      setRemoval(null);
      setPanel(null);
      setDrawing(null);
      setHeat(null);
      setCut(null);
      setFiles([]);
      setNotice(null);
      undecided.current = null;
      edits.current.clear();
      setEditingParameter(false);
      drawn.current = null;
    }
    latest.current = next;
    setProject(next);
  }, []);

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) return onLoggedOut();
      setNotice({ text: (e as Error).message, kind: "error" });
    },
    [onLoggedOut],
  );

  // A reconnect may overtake an in-flight read or write. Revisions alone cannot
  // order two different worker sessions, even when both opened the same save.
  const read = useRef(0);
  const reload = useCallback(async () => {
    const request = ++read.current;
    try {
      const state = await getProject(id);
      if (request === read.current) show(state);
    } catch (e) {
      if (request === read.current) fail(e);
    }
  }, [id, show, fail]);

  /** One change after another, each made against the state the previous one left. One that was meant for
   *  the design before a switch is dropped; `whole` ones are about the project. */
  const change = useCallback(
    (action: (current: Project) => Promise<Project>, whole = false) => {
      const session = latest.current?.session;
      setChanging(true);
      const next: Promise<boolean> = queue.current.then(async () => {
        if (!latest.current) return false;
        if (session !== latest.current.session) {
          setNotice({ text: "Not done: the server reopened this project. Check the current design.", kind: "warning" });
          return false;
        }
        if (!whole && generation !== context.current) {
          setNotice({ text: "Not done: another design was made active meanwhile.", kind: "warning" });
          return false;
        }
        try {
          const answer = await action(latest.current);
          if (session !== latest.current.session) return false;
          if (!whole && generation !== context.current) return false;
          show(answer);
          return true;
        } catch (e) {
          fail(e);
          await reload();
          return false;
        }
      }).finally(() => {
        if (queue.current === next) setChanging(false);
      });
      queue.current = next;
      return next;
    },
    [show, fail, reload, generation],
  );

  const close = useCallback(() => setPanel(null), []);

  const clearNotice = useCallback(() => setNotice(undecided.current), []);

  /** Null when the command failed; the user has been told why. A command that means something by its place
   *  in a list says in which `revision` it saw the list. */
  const run = useCallback(
    async (command: Command, revision?: number) => {
      clearNotice();
      let report: CommandResult | null = null;
      const applied = await change(async (current) => {
        if (revision !== undefined && revision !== current.revision) {
          setNotice({ text: "The sketch has just changed. Choose again.", kind: "warning" });
          return current;
        }
        const { project, result } = await runCommand(id, current.revision, command);
        report = result;
        return project;
      });
      if (!applied || context.current !== generation) return null;
      return report as CommandResult | null;
    },
    [id, change, clearNotice, generation],
  );

  /** Removes a part, or asks first when steps are built on it. */
  const remove = useCallback(
    (part: number) => {
      clearNotice();
      void change(async (current) => {
        try {
          return (await runCommand(id, current.revision, { action: "remove", part })).project;
        } catch (e) {
          if (!(e instanceof ApiError) || e.code !== "part_in_use") throw e;
          const name = current.parts.find((p) => p.id === part)?.name ?? "";
          setRemoval({ part, name, revision: current.revision, uses: e.uses });
          return current;
        }
      });
    },
    [id, change, clearNotice],
  );

  /** Runs a task to its end, or until `signal` cancels it. Null when the server was restarted and has forgotten it. */
  const work = useCallback(
    async (order: TaskOrder, signal?: AbortSignal) => {
      const stop = () => void cancelTask(id).catch(() => {}); // it is ending anyway, or the server is gone
      let failure: unknown;
      let end = Promise.resolve<Task | null>(null);
      await change(async (current) => {
        try {
          startedHere.current = newRequestId();
          const begun = await startTask(id, current.revision, order, startedHere.current);
          const now = latest.current ?? current;
          if (now.session !== current.session) return now;
          // The events can have overtaken the answer.
          const known = now.task?.id === begun.id ? now.task : begun;
          if (running(known)) {
            end = new Promise((ended) => (ours.current = { id: begun.id, ended }));
            if (signal?.aborted) stop();
            signal?.addEventListener("abort", stop);
          } else end = Promise.resolve(known);
          return { ...now, task: known };
        } catch (e) {
          failure = e;
          return getProject(id);
        }
      });
      if (failure) throw failure;
      return end.finally(() => signal?.removeEventListener("abort", stop));
    },
    [id, change],
  );

  const task = project?.task;
  useEffect(() => {
    if (!project) return;
    const own = ours.current;
    if (own && (own.id !== task?.id || !running(task))) {
      ours.current = null;
      watched.current = "";
      return own.ended(own.id === task?.id ? task : null);
    }
    if (!task || own || task.id === startedHere.current) return;
    if (running(task)) return void (watched.current = task.id);
    if (watched.current === task.id || task.state === "failed") setNotice(outcome(task));
    watched.current = "";
  }, [!project, task?.id, task?.state]);

  const fit = useCallback(
    async (order: FitOrder) => {
      clearNotice();
      try {
        const ended = await work(order);
        if (!ended) return setNotice({ text: "The surface fit was lost: the server was restarted.", kind: "error" });
        if (ended.state === "finished" && ended.kind !== "export_check") {
          setSelected(ended.result!.id);
          // As in the desktop application: the scan would cover the surface.
          if (order.kind === "smooth") {
            await run({ action: "clear_selection", part: order.part });
            await run({ action: "set_visible", part: order.part, visible: false });
          }
        }
        setNotice(outcome(ended));
      } catch (e) {
        fail(e);
      }
    },
    [work, run, fail, clearNotice],
  );

  const tell = useCallback((text: string, kind: Notice["kind"]) => setNotice({ text, kind }), []);
  const { upload, queued, start: importFiles } = useImport(id, work, tell);

  /** `from` is the name the user saw when they began to type. When somebody else has given the part
   *  another name since, that one stays until the user decides. */
  const rename = useCallback(
    (part: number, from: string, name: string) => {
      undecided.current = null;
      setNotice(null);
      naming.current = change(async (current) => {
        const refuse = (why: string, given: string) => {
          undecided.current = {
            text: `Not renamed: ${why}`,
            kind: "warning",
            offer: { label: `Rename to “${name}”`, accept: () => void rename(part, given, name) },
          };
          setNotice(undecided.current);
        };
        const taken = (now: Project) => {
          const given = now.parts.find((p) => p.id === part)?.name;
          if (given === undefined || given === from || given === name) return false;
          refuse(`the part was changed in another window and is now called “${given}”.`, given);
          return true;
        };
        if (taken(current)) return current;
        try {
          return (await runCommand(id, current.revision, { action: "rename", part, name })).project;
        } catch (e) {
          if (e instanceof ApiError && e.status === 401) throw e;
          // The other change can be on its way to this tab.
          const now = await getProject(id).catch(() => current);
          if (!taken(now)) refuse((e as Error).message, from);
          return now;
        }
      });
    },
    [id, change],
  );

  /** Reminds of a name that waits for a decision; false when there is none. */
  const insist = useCallback((what: string) => {
    const open = undecided.current;
    if (open) setNotice({ ...open, text: `${what}, first decide about the name. ${open.text}` });
    return !!open;
  }, []);

  useEffect(() => {
    leave.current = async () => {
      // Leaving the page keeps the project open on the server, so a typed name goes there.
      draft()?.blur();
      await naming.current;
      if (insist("Not left yet")) return false;
      if (queued) {
        setNotice({ text: "Not left yet: files are still being imported. Wait, or cancel the import.", kind: "warning" });
        return false;
      }
      return commitEdits();
    };
    return () => void (leave.current = null);
  }, [leave, insist, commitEdits, queued]);

  const save = useCallback(async () => {
    // A name that is still being typed belongs to what the user wants to save.
    draft()?.blur();
    clearNotice();
    if (!(await commitEdits())) return false;
    return change(async (current) => (insist("Not saved yet") ? current : saveProject(id, current.revision)), true);
  }, [id, change, clearNotice, insist, commitEdits]);

  const isolate = useCallback(
    (part: number) => {
      // Another part starts from the scene as it was before the first one was isolated.
      if (latest.current?.isolated) void run({ action: "unisolate" });
      void run({ action: "isolate", part });
      setSelected(part);
    },
    [run],
  );

  /** What the panel shows. A panel that was opened while a command ran is not replaced when it ends. */
  const opened = useRef("");
  opened.current = `${panel} ${tool.opened} ${drawing}`;
  const model = useCallback((next: Tool) => {
    setTool((t) => ({ ...next, opened: t.opened + 1 }));
    setPanel("feature");
  }, []);

  /** Makes or edits a feature. A new body is selected, as in the desktop application. */
  const modelled = useCallback(
    async (command: Command) => {
      const before = new Set(latest.current?.parts.map((p) => p.id));
      const done = await run(command);
      const made = latest.current?.parts.filter((p) => p.body !== null && !before.has(p.id)) ?? [];
      if (done && command.action !== "edit_feature" && made.length) setSelected(made.at(-1)!.id);
      return done;
    },
    [run],
  );

  const draw = useCallback(
    async (sketch: number | null) => {
      const { features, marker, editing } = latest.current!.timeline;
      const from = opened.current;
      // Without anything after it there is nothing to roll back.
      if (sketch !== null && editing !== sketch && features.findIndex((f) => f.id === sketch) + 1 < marker)
        if (!(await run({ action: "edit_sketch", sketch })) || opened.current !== from) return;
      setDrawing(sketch);
      setPanel("sketch");
    },
    [run],
  );

  // However the sketch is left, what was made from it comes back.
  const [leaving, setLeaving] = useState<number | null>(null);
  const finishSketch = useCallback(
    async (sketch: number) => {
      setLeaving(sketch);
      await queue.current; // curves that are on their way
      if (latest.current?.timeline.editing === sketch) await run({ action: "finish_sketch" });
      setLeaving(null);
    },
    [run],
  );
  useEffect(() => {
    const open = panel === "sketch" ? drawing : null;
    const left = drawn.current;
    drawn.current = open;
    if (left !== null && open !== left) void finishSketch(left);
  }, [panel, drawing, finishSketch]);

  const recovery = (action: "restore" | "discard") => {
    clearNotice();
    void change(async (current) =>
      current.recovery ? recover(id, action, current.recovery.revision, current.revision) : current,
    );
  };

  useEffect(() => {
    void reload();
    return listen(
      id,
      (event) => {
        const now = latest.current;
        if (event.type === "session_lost" || (now && event.session !== now.session)) void reload();
        else if (now && event.revision === now.revision) show({ ...now, ...event });
        // Behind a running command of this tab, its own answer brings the state first.
        else void queue.current.then(() => (event.revision === latest.current?.revision ? undefined : reload()));
      },
      setConnected,
    );
  }, [id, reload, show]);

  useEffect(() => {
    if (project) document.title = `${project.dirty || pending ? "• " : ""}${project.name} - AeroCAD`;
    const warn = (e: BeforeUnloadEvent) => {
      const name = draft();
      if (project?.dirty || queued || undecided.current || pending || unapplied.current?.waiting() || (name && name.value !== name.defaultValue)) e.preventDefault();
    };
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [project, queued, pending]);

  const part = project?.parts.find((p) => p.id === selected);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // While a name is typed, keys belong to the text field; only Save works everywhere.
      const typing = e.target instanceof HTMLElement && e.target.closest("input, select, dialog, [popover]");
      const command = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (command && key === "s") void save();
      else if (typing) return;
      else if (command && ((key === "z" && e.shiftKey) || key === "y")) { if (!moving) void run({ action: "redo" }); }
      else if (command && key === "z") void run({ action: "undo" });
      else if (command || e.altKey) return;
      else if (e.key === "F6") view.current?.fit();
      else if (e.key === "F2" && part) setRenaming(part.id);
      else if (key === "i") setPanel("measure");
      else if (key === "m") setPanel("move");
      else if (key === "v" && part) void run({ action: "set_visible", part: part.id, visible: !part.visible });
      else if ((e.key === "Delete" || e.key === "Backspace") && part) remove(part.id);
      else if (e.key === "Escape") setSelected(null);
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [part, run, remove, save, moving]);

  if (!project)
    return (
      <main className="card">
        {notice ? <p role="alert" className="error">{notice.text}</p> : <p className="muted">Opening the project…</p>}
        <a href="#/">All projects</a>
      </main>
    );

  const navigate = (change: Partial<Navigation>) => {
    const next = { ...navigation, ...change };
    setNavigation(next);
    remember(next);
  };
  const { scheme } = navigation;
  const edit = (feature: Feature) => {
    const { id, type, name, params, status } = feature;
    return type === "sketch" ? (status === "ok" || status === "error" ? void draw(id) : tell(`“${name}” is ${status.replace("_", " ")}. Bring it back first.`, "warning"))
    : params ? model({ type: kindOf(feature), edit: id }) : tell(`“${name}” can be edited in the desktop application, not here yet.`, "warning");
  };
  const kindMenu = (menu: Menu, icon: string, title: string) => (
    <button className="tool named" aria-haspopup="menu" title={title}
      onClick={(e) => setKinds({ menu, x: e.currentTarget.getBoundingClientRect().left, y: e.currentTarget.getBoundingClientRect().bottom + 4 })}>
      <Icon name={icon} /> {menu}
    </button>
  );
  const toggle = (name: typeof panel) => setPanel(panel === name ? null : name);
  const endSection = () => {
    setCut(null);
    if (panel === "section") setPanel(null);
  };
  const endHeat = () => {
    setHeat(null);
    if (panel === "heat") setPanel(null);
  };
  const busy = queued || running(task);
  const choose = (chosen: FileList | null) => {
    if (!chosen?.length) return;
    if (busy) return setNotice({ text: "Wait until the running task has ended, or cancel it.", kind: "warning" });
    setFiles([...chosen]);
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    choose(e.dataTransfer.files);
  };
  const dismiss = () => {
    undecided.current = null;
    setNotice(null);
  };
  const hidden = project.parts.filter((p) => !p.visible);
  const isolated = project.parts.find((p) => p.id === project.isolated);
  /** The sketch that is selected, for a feature that starts from one. */
  const chosenSketch = part?.sketch ?? undefined;
  const { editing } = project.timeline;
  const abandoned = editing !== null && editing !== leaving && !(panel === "sketch" && drawing === editing);
  const menuPart = project.parts.find((p) => p.id === menu?.part);
  const { history } = project;
  /** A sketch that a lip or fins can be made from: the selected one, or the newest. */
  const outline = project.timeline.features.findLast((f) =>
    f.type === "sketch" && f.status === "ok" && f.over && (chosenSketch === undefined || f.id === chosenSketch));
  const hasScan = project.parts.some((p) => p.kind === "imported" && !p.exact);
  return (
    <div className={panel ? "editor with-panel" : "editor"} onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      <header className="toolbar">
        <a href="#/" className="tool" title="All projects"><Icon name="timeline-back" /></a>
        <h1 title={project.name}>{project.name}</h1>
        <button className="tool named" title="Import a scan or a CAD file" onClick={() => picker.current!.click()} disabled={busy}>
          <Icon name="import" /> Import
        </button>
        <button className="tool named" aria-pressed={panel === "export"} title="Check and export a part"
          onClick={() => toggle("export")} disabled={busy || editing !== null || !project.parts.some(exportable)}>
          <Icon name="export" /> Export
        </button>
        <button
          className="tool"
          aria-label="Undo"
          title={`Undo ${moving ? "preview" : history.undoLabel} (${keys("Z")})`}
          disabled={!moving && !history.canUndo}
          onClick={() => unapplied.current?.waiting() ? unapplied.current.cancel() : run({ action: "undo" })}
        >
          <Icon name="undo" />
        </button>
        <button
          className="tool"
          aria-label="Redo"
          title={`Redo ${history.redoLabel} (${MAC ? "⇧⌘Z" : "Ctrl+Y"})`}
          disabled={moving || !history.canRedo}
          onClick={() => run({ action: "redo" })}
        >
          <Icon name="redo" />
        </button>
        {kindMenu("Create", "box", "Draw a sketch or make a solid")}
        {kindMenu("Modify", "fillet", "Change a body")}
        {kindMenu("Construct", "plane", "Make a plane or an axis to work with")}
        <button className="tool named" aria-pressed={panel === "measure"} title="Measure (I)" onClick={() => toggle("measure")}>
          <Icon name="measure" /> Measure
        </button>
        <button className="tool named" aria-pressed={!!cut} title="Section view" disabled={!project.bounds && !cut}
          onClick={() => {
            if (panel === "section") return endSection();
            if (!cut) setCut(newSection(project));
            setPanel("section");
          }}>
          <Icon name="section" /> Section
        </button>
        <button className="tool named" aria-pressed={panel === "heat" || !!heat} title="Colour a part by its deviation or wall thickness"
          onClick={() => (panel === "heat" ? endHeat() : setPanel("heat"))}>
          <Icon name="deviation" /> Heat map
        </button>
        <button className="tool named" aria-pressed={panel === "scan"} title="Check, repair, scale and orient a scan"
          onClick={() => toggle("scan")}>
          <Icon name="repair" /> Scan tools
        </button>
        <button className="tool named" aria-pressed={panel === "move"} title="Move, turn and scale a part (M)" onClick={() => toggle("move")}>
          <Icon name="move" /> Move
        </button>
        <button className="tool named" aria-pressed={panel === "area"} title="Select an area of a scan"
          onClick={() => toggle("area")}>
          <Icon name="brush" /> Select area
        </button>
        <button className="tool named wind-tool" aria-pressed={panel === "tunnel"} title="Wind tunnel" onClick={() => toggle("tunnel")}>
          <Icon name="wind-tunnel" /> Wind tunnel
        </button>
        <span className="spacer" />
        <SaveState project={project} pending={pending} />
        <button
          className="primary"
          title={`Save (${keys("S")})`}
          disabled={project.saving || (!pending && !project.dirty && project.savedRevision !== null && renaming === null)}
          // The name field keeps the focus until the click, or this button would be disabled in between.
          onMouseDown={(e) => e.preventDefault()}
          onClick={save}
        >
          Save
        </button>
      </header>

      <aside className="tree" aria-label="Parts">
        <Variants key={generation} project={project}
          disabled={changing || busy || pending || project.saving || renaming !== null || !!undecided.current
            || panel === "sketch" || editing !== null || project.isolated !== null}
          onChange={(command) => change(async (current) => {
            if (current.revision !== project.revision) throw new Error("The project changed. Choose the variant again.");
            return (await runCommand(id, project.revision, command)).project;
          })} />
        <h2>Parts</h2>
        {project.isolated !== null && (
          <p className="isolated" role="status">
            Isolated: {isolated?.name ?? "a deleted part"} <button className="tool" onClick={() => run({ action: "unisolate" })}>Exit</button>
          </p>
        )}
        <ul>
          {project.parts.map((p) => (
            <PartRow
              key={`${generation}-${p.id}`}
              part={p}
              selected={p.id === selected}
              renaming={p.id === renaming}
              onSelect={() => setSelected(p.id)}
              onRename={() => setRenaming(p.id)}
              onNamed={(from, name) => {
                setRenaming(null);
                if (name && name !== from) void rename(p.id, from, name);
              }}
              onToggle={() => run({ action: "set_visible", part: p.id, visible: !p.visible })}
              onMenu={(x, y) => {
                setSelected(p.id);
                setMenu({ part: p.id, x, y });
              }}
            />
          ))}
        </ul>
        {part && (
          <section aria-label="Properties">
            <h2>Properties</h2>
            <dl>
              <dt>Triangles</dt>
              <dd data-testid="triangles">{number(part.triangles)}</dd>
              <dt>Size</dt>
              <dd data-testid="size">{part.bounds ? size(part.bounds) : "empty"}</dd>
              <dt>Type</dt>
              <dd>{GLASS[part.kind] ?? (part.exact ? "Exact CAD body" : "Mesh")}</dd>
              {part.fit && (
                <>
                  <dt title="Largest distance between the surface and the scan it was fitted to">Deviation</dt>
                  <dd className={part.fit.withinTolerance ? "" : "warning"} data-testid="deviation">
                    {deviation(part.fit)} (allowed {part.fit.tolerance})
                  </dd>
                </>
              )}
              {part.file && <><dt>File</dt><dd>{part.file}</dd></>}
            </dl>
          </section>
        )}
        {hasScan && !panel && !busy && !pending && editing === null && (
          <section aria-label="On the scan" className="aero-guide">
            <h2>On the scan</h2>
            {part?.kind === "body" ? (
              <>
                <p>Review {part.name} in this variant before making a file.</p>
                <button onClick={() => setPanel("export")}>Review STL or STEP</button>
                <button onClick={() => setPanel("tunnel")}>Test in airflow</button>
              </>
            ) : outline ? (
              <>
                <p>{outline.name} lies {outline.over?.across ? "across the surface, for a fin" : "over the surface, for a lip"}. Its outline must be closed.</p>
                {outline.over?.across
                  ? <button onClick={() => model({ type: "fin_on_surface", sketch: outline.id })}>Make fins</button>
                  : <button onClick={() => model({ type: "part_on_surface", sketch: outline.id })}>Make a lip</button>}
                <button onClick={() => void draw(null)}>Draw on scan</button>
              </>
            ) : (
              <>
                <p>Duplicate the variant to keep a baseline. Click the scan in the sketch tool and draw a closed outline.</p>
                <button onClick={() => void draw(null)}>Draw on scan</button>
              </>
            )}
          </section>
        )}
      </aside>

      <Viewport project={project} selected={selected} onSelect={setSelected} view={view} navigation={navigation} onNavigate={navigate}
        heat={heat && { kind: heat.kind, result: heated }}
        onMenu={(at) => {
          setSelected(at.part);
          setMenu(at);
        }}
        onError={(text) => setNotice({ text, kind: "error" })} />
      {panel === "export" && (
        <ExportPanel key={`${project.id}-${project.revision}-${project.variants.active}`} project={project}
          selected={selected} onSelect={setSelected} onClose={close} onCheck={work}
          busy={queued || (running(task) && task?.kind !== "export_check")} />
      )}
      {panel === "tunnel" && <Simulations project={project} part={part} onClose={close} onError={fail} />}
      {panel === "measure" && <Measure project={project} section={section.plane} view={view} onRun={run} onClose={close} />}
      {panel === "scan" && (
        <ScanTools project={project} part={part} section={section.plane} view={view} onRun={run} onClose={close} />
      )}
      {panel === "move" && (
        <Move project={project} part={part} section={section.plane} view={view} unapplied={unapplied} onPending={setMoving} onRun={run} onClose={close} />
      )}
      {panel === "area" && (
        <AreaTools project={project} part={part} section={section.plane} view={view} onRun={run} onFit={fit} onSelect={setSelected} onClose={close} />
      )}
      {panel === "section" && cut && (
        <Section project={project} at={cut} result={section.result} onChange={setCut} onClose={endSection} />
      )}

      {panel === "heat" && (
        <HeatMap project={project} selected={selected} at={heat} result={heated} onChange={setHeat} onClose={endHeat} />
      )}

      {panel === "feature" && (
        <FeatureDialog key={`feature-${tool.opened}`} project={project} tool={tool} chosen={part?.body ?? null} section={section.plane}
          view={view} onRun={modelled} onDone={close} onClose={close} />
      )}

      {panel === "parameters" && <Parameters register={register} parameters={project.timeline.parameters} onRun={run} onClose={close} />}

      {panel === "sketch" && drawing === null && (
        <StartSketch project={project} section={section.plane} view={view} onRun={run} onStarted={draw} onClose={close} />
      )}
      {panel === "sketch" && drawing !== null && (
        <DrawSketch key={`sketch-${drawing}`} project={project} id={drawing} section={section.plane} view={view} onRun={run} onClose={close}
          onExtrude={async () => {
            const from = opened.current;
            await finishSketch(drawing);
            if (opened.current === from) model({ type: "extrude", sketch: drawing });
          }} />
      )}

      <Timeline key={`timeline-${generation}`} project={project} editing={panel === "feature" ? tool.edit : panel === "sketch" ? (drawing ?? undefined) : undefined} onRun={run} onEdit={edit} />

      <div className="notices">
        {!connected && <p className="notice warning" role="status">Connection lost. Reconnecting…</p>}
        {project.lostChanges && (
          <p className="notice warning" role="status">
            {project.recovery
              ? "The modelling process stopped. This is the last saved state."
              : "The modelling process stopped. Changes since the last save are lost; this is the last saved state."}
          </p>
        )}
        {project.recovery && (
          <p className="notice warning" role="status">
            Unsaved changes were copied at {new Date(project.recovery.copiedAt * 1000).toLocaleString()}.
            <button className="primary" disabled={project.dirty} onClick={() => recovery("restore")}
              title={project.dirty ? "Save or undo your changes first: the copy would replace them" : undefined}>
              Restore
            </button>
            <button onClick={() => recovery("discard")}>Discard</button>
          </p>
        )}
        {abandoned && (
          <p className="notice warning" role="status">
            The timeline is rolled back while “{project.timeline.features.find((f) => f.id === editing)?.name}” is edited, perhaps in another window.
            <button onClick={() => draw(editing)}>Open the sketch</button>
            <button onClick={() => run({ action: "finish_sketch" })}>Finish it</button>
          </p>
        )}
        {upload && (
          <p className="notice" role="status" aria-label="Task">
            Uploading {upload.name}{upload.place}: {Math.round(upload.share * 100)}%
            <progress value={upload.share} />
            <button onClick={upload.cancel}>Cancel</button>
          </p>
        )}
        {task && running(task) && !(panel === "export" && task.kind === "export_check" && task.id === startedHere.current) && (
          <p className="notice" role="status" aria-label="Task">
            {doing(task)}
            <progress max={task.total > 1 ? task.total : undefined} value={task.total > 1 ? task.done : undefined} />
            <button disabled={task.state === "stopping"} onClick={() => cancelTask(id).catch(fail)}>Cancel</button>
          </p>
        )}
        {notice && (
          <p className={`notice ${notice.kind}`} role="alert">
            {notice.text}
            {notice.offer && <button onClick={notice.offer.accept}>{notice.offer.label}</button>}
            <button className="tool" aria-label="Dismiss" onClick={dismiss}><Icon name="close" /></button>
          </p>
        )}
      </div>

      <footer>
        {!project.parts.length ? (
          <span>Empty project</span>
        ) : hidden.length === project.parts.length ? (
          <span>
            All parts hidden{" "}
            <button onClick={() => hidden.forEach((p) => void run({ action: "set_visible", part: p.id, visible: true }))}>
              Show all
            </button>
          </span>
        ) : (
          <span>{project.bounds ? size(project.bounds) : "No geometry"}</span>
        )}
        <span>Units: mm</span>
        <span>Z up</span>
        <span className="spacer" />
        <span className="hint-text">{describe(scheme, MAC ? "Cmd" : "Ctrl")}</span>
        <label>
          Mouse{" "}
          <select value={scheme} onChange={(e) => navigate({ scheme: e.target.value as Scheme })}>
            {Object.entries(SCHEMES).map(([value, { name }]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </label>
        <label title="Zoom the other way with the wheel and with a drag">
          <input type="checkbox" checked={navigation.reverseZoom} onChange={(e) => navigate({ reverseZoom: e.target.checked })} />
          Reverse zoom
        </label>
        <label title="Turn the view the other way">
          <input type="checkbox" checked={navigation.reverseOrbit} onChange={(e) => navigate({ reverseOrbit: e.target.checked })} />
          Reverse orbit
        </label>
      </footer>

      <input
        ref={picker}
        type="file"
        multiple
        accept={ACCEPT}
        hidden
        data-testid="file"
        onChange={(e) => {
          choose(e.target.files);
          e.target.value = "";
        }}
      />
      {menu && menuPart && (
        <PartMenu at={menu} part={menuPart} project={project} onRun={run} onIsolate={isolate}
          onRename={() => setRenaming(menuPart.id)} onFit={() => view.current?.fit(menuPart.bounds)}
          onSurface={() => setPanel("area")} onMove={() => setPanel("move")}
          onRemove={() => remove(menuPart.id)}
          onClose={() => setMenu(null)} />
      )}
      {removal && (
        <RemovePart {...removal} onCancel={() => setRemoval(null)}
          onRemove={() => {
            setRemoval(null);
            // Against the state that the list was made for: another change needs another look.
            void change(async () => (await runCommand(id, removal.revision, { action: "remove", part: removal.part, confirmed: true })).project);
          }} />
      )}
      {kinds && (
        <Popup at={kinds} label={kinds.menu} onClose={() => setKinds(null)}>
          {kinds.menu === "Create" && <Item icon="sketch" label="Sketch" onClick={() => (setKinds(null), void draw(null))} />}
          {Object.entries(KINDS).filter(([, kind]) => kind.menu === kinds.menu).map(([type, kind]) => (
            <Item key={type} icon={featureIcon(type)} label={kind.title} onClick={() => (setKinds(null), model({ type, sketch: chosenSketch }))} />
          ))}
          {kinds.menu === "Modify" && <Item icon="parameters" label="Parameters" onClick={() => (setKinds(null), setPanel("parameters"))} />}
        </Popup>
      )}
      {files.length > 0 && (
        <ImportDialog files={files} onCancel={() => setFiles([])}
          onImport={(chosen, units) => {
            setFiles([]);
            clearNotice();
            void importFiles(chosen, units);
          }} />
      )}
    </div>
  );
}

function SaveState({ project, pending }: { project: Project; pending: boolean }) {
  const [text, kind] = project.saving
    ? ["Saving…", "muted"]
    : project.saveError
      ? ["Not saved", "error"]
      : project.dirty || pending
        ? ["Unsaved changes", "warning"]
        : project.savedAt
          ? [`Saved ${new Date(project.savedAt * 1000).toLocaleTimeString()}`, "success"]
          : ["Not saved yet", "muted"];
  return <span className={kind} data-testid="save-state">{text}</span>;
}

function PartRow(props: {
  part: Part;
  selected: boolean;
  renaming: boolean;
  onSelect: () => void;
  onRename: () => void;
  onNamed: (from: string, name: string | null) => void;
  onToggle: () => void;
  onMenu: (x: number, y: number) => void;
}) {
  const { part } = props;
  const cancelled = useRef(false);
  const before = useRef(part.name); // the name when typing began; events can change part.name meanwhile
  return (
    <li className={props.selected ? "selected" : ""} data-testid="part"
      onContextMenu={(e) => {
        if (props.renaming) return; // the text field has a menu of its own
        e.preventDefault();
        props.onMenu(e.clientX, e.clientY);
      }}>
      <button
        className="tool"
        aria-label={part.visible ? `Hide ${part.name}` : `Show ${part.name}`}
        title={`${part.visible ? "Hide" : "Show"} (V)`}
        onClick={props.onToggle}
      >
        <Icon name={part.visible ? "visible" : "hidden"} />
      </button>
      <Icon name={GLASS[part.kind] ? part.kind : part.exact ? "body" : "mesh"} color={part.color} />
      {props.renaming ? (
        <input
          aria-label="Part name"
          data-draft
          defaultValue={part.name}
          maxLength={200}
          autoFocus
          onFocus={(e) => {
            cancelled.current = false;
            before.current = part.name;
            e.target.select();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") cancelled.current = true;
            if (e.key === "Escape" || e.key === "Enter") e.currentTarget.blur();
          }}
          onBlur={(e) => props.onNamed(before.current, cancelled.current ? null : e.target.value.trim())}
        />
      ) : (
        <button className="name" aria-pressed={props.selected} title="Rename: F2 or double click"
          onClick={props.onSelect} onDoubleClick={props.onRename}>
          {part.name}
        </button>
      )}
      {!props.renaming && (
        <button className="tool more" aria-label={`Actions for ${part.name}`} aria-haspopup="menu" title="Actions (right click)"
          onClick={(e) => props.onMenu(e.currentTarget.getBoundingClientRect().right, e.currentTarget.getBoundingClientRect().top)}>
          <Icon name="menu" />
        </button>
      )}
    </li>
  );
}
