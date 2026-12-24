// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type RefObject } from "react";
import {
  ApiError,
  cancelFit,
  getProject,
  listen,
  recover,
  runCommand,
  saveProject,
  startFit,
  UNITS,
  uploadFile,
  type Bounds,
  type Command,
  type CommandResult,
  type Deviation,
  type Fit,
  type FitOrder,
  type Part,
  type Project,
} from "./api";
import { bytes, number } from "./App";
import { AreaTools } from "./AreaTools";
import { Icon } from "./icons";
import { Measure } from "./Measure";
import { describe, remember, remembered, SCHEMES, type Navigation, type Scheme } from "./navigation";
import { ScanTools } from "./ScanTools";
import { newSection, Section, useSection, type SectionAt } from "./Section";
import { Simulations } from "./Simulations";
import { PartMenu, type MenuAt } from "./PartMenu";
import type { View } from "./view";
import { Viewport } from "./Viewport";

const ACCEPT = ".stl,.obj,.ply,.3mf,.step,.stp,.iges,.igs,.brep";
/** These files carry no unit. */
const UNITLESS = /\.(stl|obj|ply|brep)$/i;
const MAC = navigator.platform.startsWith("Mac");
const keys = (key: string) => (MAC ? `⌘${key}` : `Ctrl+${key}`);

type Notice = { text: string; kind: "error" | "warning" | "done"; offer?: { label: string; accept: () => void } };

const length = (mm: number) => mm.toLocaleString("en-US", { maximumFractionDigits: 2 });
const size = ({ size: [x, y, z] }: Bounds) => `${length(x)} × ${length(y)} × ${length(z)} mm`;

/** Two decimals do not tell 0.249 from 0.251 against a tolerance of 0.25. */
const deviation = ({ maxDeviation: d, tolerance }: Deviation) =>
  `${(Number(d.toFixed(2)) <= tolerance) === (d <= tolerance) ? d.toFixed(2) : d.toFixed(3)} mm`;

const fitted = ({ kind, result }: Fit) => {
  const r = result!;
  const shape = kind === "patches" ? `${r.faces} ${r.faces === 1 ? "patch" : "patches"}, ${r.solid ? "a closed solid" : `open, ${r.freeEdges} free edges`}. At` : "At";
  const verdict = `${r.withinTolerance ? "within" : "more than"} the tolerance of ${r.tolerance} mm`;
  const warnings = r.withinTolerance ? [] : r.warnings;
  return [`Fitted “${r.name}”: ${shape} most ${deviation(r)} from the scan (${verdict}).`, ...warnings].join(" ");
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
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState("");
  const [panel, setPanel] = useState<"tunnel" | "measure" | "section" | "scan" | "area" | null>(null);
  const [cut, setCut] = useState<SectionAt | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [navigation, setNavigation] = useState(remembered);
  const latest = useRef<Project | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const picker = useRef<HTMLInputElement>(null);
  /** A name the user typed that is not in the project. Until they decide about it nothing is saved. */
  const undecided = useRef<Notice | null>(null);
  const naming = useRef<Promise<unknown> | null>(null);
  const view = useRef<View | null>(null);
  const watched = useRef(""); // the surface fit that this page has seen running
  const ordered = useRef(""); // and the one that was started here

  const section = useSection(project, cut, view);

  const show = useCallback((next: Project) => {
    // Answers can overtake each other; an older state never replaces a newer one.
    if (latest.current && next.revision < latest.current.revision) return;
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

  const reload = useCallback(() => getProject(id).then(show).catch(fail), [id, show, fail]);

  /** One change after another, each made against the state the previous one left. */
  const change = useCallback(
    (action: (current: Project) => Promise<Project>) => {
      const next = queue.current.then(async () => {
        if (!latest.current) return false;
        try {
          show(await action(latest.current));
          return true;
        } catch (e) {
          fail(e);
          await reload();
          return false;
        }
      });
      queue.current = next;
      return next;
    },
    [show, fail, reload],
  );

  const close = useCallback(() => setPanel(null), []);

  const clearNotice = useCallback(() => setNotice(undecided.current), []);

  /** Null when the command failed; the user has been told why. */
  const run = useCallback(
    async (command: Command) => {
      clearNotice();
      let report: CommandResult | null = null;
      await change(async (current) => {
        const { project, result } = await runCommand(id, current.revision, command);
        if (result.warnings?.length) setNotice({ text: result.warnings.join(" "), kind: "warning" });
        report = result;
        return project;
      });
      return report as CommandResult | null;
    },
    [id, change, clearNotice],
  );

  const fit = useCallback(
    (order: FitOrder) => {
      clearNotice();
      return change(async (current) => {
        ordered.current = (await startFit(id, current.revision, order)).id;
        return latest.current ?? current; // events may have told more since
      });
    },
    [id, change, clearNotice],
  );

  const now = project?.fit;
  useEffect(() => {
    if (!now) return;
    if (now.state === "running" || now.state === "stopping") return void (watched.current = now.id);
    const [seen, own] = [watched.current === now.id || ordered.current === now.id, ordered.current === now.id];
    watched.current = ordered.current = "";
    if (now.state === "failed") return setNotice({ text: `No surface was fitted: ${now.message}`, kind: "error" });
    if (!seen) return;
    if (now.state === "cancelled") return setNotice({ text: "The surface fit was cancelled.", kind: "done" });
    if (own) {
      setSelected(now.result!.id);
      // As in the desktop application: the scan would cover the surface.
      if (now.kind === "smooth") {
        void run({ action: "clear_selection", part: now.part });
        void run({ action: "set_visible", part: now.part, visible: false });
      }
    }
    setNotice({ text: fitted(now), kind: now.result!.withinTolerance ? "done" : "warning" });
  }, [now?.id, now?.state]);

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
      return !insist("Not left yet");
    };
    return () => void (leave.current = null);
  }, [leave, insist]);

  const save = useCallback(() => {
    // A name that is still being typed belongs to what the user wants to save.
    draft()?.blur();
    clearNotice();
    return change(async (current) => (insist("Not saved yet") ? current : saveProject(id, current.revision)));
  }, [id, change, clearNotice, insist]);

  const isolate = useCallback(
    (part: number) => {
      // Another part starts from the scene as it was before the first one was isolated.
      if (latest.current?.isolated) void run({ action: "unisolate" });
      void run({ action: "isolate", part });
      setSelected(part);
    },
    [run],
  );

  const recovery = (action: "restore" | "discard") => {
    clearNotice();
    void change(async (current) =>
      current.recovery ? recover(id, action, current.recovery.revision, current.revision) : current,
    );
  };

  const importFile = async (chosen: File, units: string) => {
    setFile(null);
    clearNotice();
    try {
      const asset = await uploadFile(id, chosen, (share) =>
        setBusy(share < 1 ? `Uploading ${chosen.name}: ${Math.round(share * 100)}%` : `Reading ${chosen.name}…`),
      );
      setBusy(`Reading ${chosen.name}…`);
      await run({ action: "import", asset: asset.id, units });
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };

  useEffect(() => {
    void reload();
    return listen(
      id,
      (event) => {
        const now = latest.current;
        if (event.type === "session_lost") void reload();
        else if (now && event.revision === now.revision) show({ ...now, ...event });
        // Behind a running command of this tab, its own answer brings the state first.
        else void queue.current.then(() => (event.revision === latest.current?.revision ? undefined : reload()));
      },
      setConnected,
    );
  }, [id, reload, show]);

  useEffect(() => {
    if (project) document.title = `${project.dirty ? "• " : ""}${project.name} - AeroCAD`;
    const warn = (e: BeforeUnloadEvent) => {
      const name = draft();
      if (project?.dirty || undecided.current || (name && name.value !== name.defaultValue)) e.preventDefault();
    };
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [project]);

  const part = project?.parts.find((p) => p.id === selected);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // While a name is typed, keys belong to the text field; only Save works everywhere.
      const typing = e.target instanceof HTMLElement && e.target.closest("input, select, dialog, [popover]");
      const command = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (command && key === "s") void save();
      else if (typing) return;
      else if (command && ((key === "z" && e.shiftKey) || key === "y")) void run({ action: "redo" });
      else if (command && key === "z") void run({ action: "undo" });
      else if (command || e.altKey) return;
      else if (e.key === "F6") view.current?.fit();
      else if (e.key === "F2" && part) setRenaming(part.id);
      else if (key === "i") setPanel("measure");
      else if (key === "v" && part) void run({ action: "set_visible", part: part.id, visible: !part.visible });
      else if ((e.key === "Delete" || e.key === "Backspace") && part) void run({ action: "remove", part: part.id });
      else if (e.key === "Escape") setSelected(null);
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [part, run, save]);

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
  const { orthographic, scheme } = navigation;
  const toggle = (name: typeof panel) => setPanel(panel === name ? null : name);
  const endSection = () => {
    setCut(null);
    if (panel === "section") setPanel(null);
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    const dropped = e.dataTransfer.files[0];
    if (dropped) setFile(dropped);
  };
  const dismiss = () => {
    undecided.current = null;
    setNotice(null);
  };
  const fitting = now?.state === "running" || now?.state === "stopping";
  const hidden = project.parts.filter((p) => !p.visible);
  const isolated = project.parts.find((p) => p.id === project.isolated);
  const menuPart = project.parts.find((p) => p.id === menu?.part);
  const { history } = project;
  return (
    <div className={panel ? "editor with-panel" : "editor"} onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      <header className="toolbar">
        <a href="#/" className="tool" title="All projects"><Icon name="timeline-back" /></a>
        <h1>{project.name}</h1>
        <button className="tool" onClick={() => picker.current!.click()} disabled={!!busy}>
          <Icon name="import" /> Import
        </button>
        <button
          className="tool"
          aria-label="Undo"
          title={`Undo ${history.undoLabel} (${keys("Z")})`}
          disabled={!history.canUndo}
          onClick={() => run({ action: "undo" })}
        >
          <Icon name="undo" />
        </button>
        <button
          className="tool"
          aria-label="Redo"
          title={`Redo ${history.redoLabel} (${MAC ? "⇧⌘Z" : "Ctrl+Y"})`}
          disabled={!history.canRedo}
          onClick={() => run({ action: "redo" })}
        >
          <Icon name="redo" />
        </button>
        <button className="tool" aria-label="Fit all" title="Fit all (F6)" onClick={() => view.current?.fit()}>
          <Icon name="fit" />
        </button>
        <button className="tool" aria-label="Orthographic" aria-pressed={orthographic}
          title={orthographic ? "Orthographic (click for perspective)" : "Perspective (click for orthographic)"}
          onClick={() => navigate({ orthographic: !orthographic })}>
          <Icon name={orthographic ? "ortho" : "perspective"} />
        </button>
        <button className="tool" aria-pressed={panel === "measure"} title="Measure (I)" onClick={() => toggle("measure")}>
          <Icon name="measure" /> Measure
        </button>
        <button className="tool" aria-pressed={!!cut} title="Section view" disabled={!project.bounds && !cut}
          onClick={() => {
            if (panel === "section") return endSection();
            if (!cut) setCut(newSection(project));
            setPanel("section");
          }}>
          <Icon name="section" /> Section
        </button>
        <button className="tool" aria-pressed={panel === "scan"} title="Check, repair, scale and orient a scan"
          onClick={() => toggle("scan")}>
          <Icon name="repair" /> Scan tools
        </button>
        <button className="tool" aria-pressed={panel === "area"} title="Select an area of a scan"
          onClick={() => toggle("area")}>
          <Icon name="brush" /> Select area
        </button>
        <button className="tool" aria-pressed={panel === "tunnel"} onClick={() => toggle("tunnel")}>
          <Icon name="wind-tunnel" /> Wind tunnel
        </button>
        <span className="spacer" />
        <SaveState project={project} />
        <button
          className="primary"
          title={`Save (${keys("S")})`}
          disabled={project.saving || (!project.dirty && project.savedRevision !== null && renaming === null)}
          // The name field keeps the focus until the click, or this button would be disabled in between.
          onMouseDown={(e) => e.preventDefault()}
          onClick={save}
        >
          Save
        </button>
      </header>

      <aside className="tree" aria-label="Parts">
        <h2>Parts</h2>
        {project.isolated !== null && (
          <p className="isolated" role="status">
            Isolated: {isolated?.name ?? "a deleted part"} <button className="tool" onClick={() => run({ action: "unisolate" })}>Exit</button>
          </p>
        )}
        <ul>
          {project.parts.map((p) => (
            <PartRow
              key={p.id}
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
              <dd>{part.exact ? "Exact CAD body" : "Mesh"}</dd>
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
      </aside>

      <Viewport project={project} selected={selected} onSelect={setSelected} view={view} navigation={navigation}
        onMenu={(at) => {
          setSelected(at.part);
          setMenu(at);
        }}
        onError={(text) => setNotice({ text, kind: "error" })} />
      {panel === "tunnel" && <Simulations project={project} part={part} onClose={close} onError={fail} />}
      {panel === "measure" && <Measure project={project} section={section.plane} view={view} onClose={close} />}
      {panel === "scan" && (
        <ScanTools project={project} part={part} section={section.plane} view={view} onRun={run} onClose={close} />
      )}
      {panel === "area" && (
        <AreaTools project={project} part={part} section={section.plane} view={view} onRun={run} onFit={fit} onSelect={setSelected} onClose={close} />
      )}
      {panel === "section" && cut && (
        <Section project={project} at={cut} result={section.result} onChange={setCut} onClose={endSection} />
      )}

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
        {busy && <p className="notice" role="status">{busy}</p>}
        {now && fitting && (
          <p className="notice" role="status" aria-label="Surface fit">
            {now.state === "stopping" ? "Cancelling the fit…" : `Fitting ${now.kind === "smooth" ? "a surface" : "patches"} to ${number(now.triangles)} triangles…`}
            {now.total > 1 && ` ${now.done} of ${now.total}`}
            <progress max={now.total > 1 ? now.total : undefined} value={now.total > 1 ? now.done : undefined} />
            <button disabled={now.state === "stopping"} onClick={() => cancelFit(id).catch(fail)}>Cancel</button>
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
      </footer>

      <input
        ref={picker}
        type="file"
        accept={ACCEPT}
        hidden
        data-testid="file"
        onChange={(e) => {
          setFile(e.target.files?.[0] ?? null);
          e.target.value = "";
        }}
      />
      {menu && menuPart && (
        <PartMenu at={menu} part={menuPart} project={project} onRun={run} onIsolate={isolate}
          onRename={() => setRenaming(menuPart.id)} onFit={() => view.current?.fit(menuPart.bounds)}
          onClose={() => setMenu(null)} />
      )}
      {file && <ImportDialog file={file} onImport={importFile} onCancel={() => setFile(null)} />}
    </div>
  );
}

function SaveState({ project }: { project: Project }) {
  const [text, kind] = project.saving
    ? ["Saving…", "muted"]
    : project.saveError
      ? ["Not saved", "error"]
      : project.dirty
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
      <Icon name={part.exact ? "body" : "mesh"} color={part.color} />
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

function ImportDialog(props: { file: File; onImport: (file: File, units: string) => void; onCancel: () => void }) {
  const { file } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current!.showModal(), []);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    props.onImport(file, String(new FormData(e.currentTarget).get("units") ?? "mm"));
  };
  return (
    <dialog ref={dialog} onClose={props.onCancel} aria-label="Import">
      <form onSubmit={submit}>
        <h2>Import {file.name}</h2>
        <p className="muted">{bytes(file.size)}</p>
        {UNITLESS.test(file.name) && (
          <label>
            Unit of the file (it does not say)
            <select name="units" defaultValue="mm">
              {Object.entries(UNITS).map(([unit, name]) => <option key={unit} value={unit}>{name}</option>)}
            </select>
          </label>
        )}
        <div className="row end">
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button className="primary" autoFocus>Import</button>
        </div>
      </form>
    </dialog>
  );
}
