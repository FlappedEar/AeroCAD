// SPDX-License-Identifier: GPL-3.0-or-later
// What each kind of sketch tool does with the pointer, the keys and its fields. The panel (SketchPanel.tsx)
// keeps the sketch and draws it; a tool adds what it is about to change.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import {
  ApiError, evaluate, pickReference, sketchPiece, trySketch,
  type Command, type CommandResult, type Plane, type Project, type Ray, type SketchChange, type Value,
} from "./api";
import { click, CONSTRAINTS, cornerAt, nearest, pickFor, pointsOf, type ConstraintTool, type CurvePoint, type Pick } from "./constrain";
import { typed } from "./features";
import { cornerSize, FORMS, MODIFY, sizeOf, type BodyTool, type CornerTool, type FormTool, type Order, type PieceTool } from "./modify";
import {
  anchorsOf, build, curveAt, DRAGGED, endAt, pathsOf, place, same, snap, stepsOf, TOOLS, TOUCHED,
  type Built, type DrawTool, type Placed, type Size, type Sketch, type Solved, type Vec2,
} from "./sketch";
import type { Drawing, View } from "./view";

/** What a tool does with the pointer (as the board of the view) and with a key; true when it was for the tool. */
export type Hand = {
  move?: (at: Vec2, mm: number) => void;
  click?: (at: Vec2, mm: number) => void;
  drags?: () => boolean;
  grab?: (at: Vec2, reach: number) => boolean;
  drop?: (at: Vec2 | null, mm: number) => void;
  label?: (index: number) => boolean;
  /** Clicks go to the bodies. */
  open?: boolean;
  key?: (e: KeyboardEvent, typing: boolean) => boolean;
};
/** What a tool shows over the sketch, or `instead` of it. */
export type Overlay = Partial<Omit<Drawing, "labels">> & { lit?: number[]; instead?: Solved };
export type Bench = {
  project: Project;
  id: number;
  sketch: Sketch;
  section: Plane | null;
  view: RefObject<View | null>;
  hand: RefObject<Hand | null>;
  /** What was typed last, for the next time that a tool is taken. */
  memory: Map<string, string>;
  chosen: number[];
  setChosen: (change: (all: number[]) => number[]) => void;
  setHeld: (constraint: number | null) => void;
  show: (overlay: Overlay) => void;
  run: (command: Command) => Promise<CommandResult | null>;
  /** Draws a new curve until the engine has it; false when it was refused. */
  add: (built: Built) => Promise<boolean>;
  leave: () => void;
};

/** Gives the pointer and the keys to a tool, and shows what it draws. */
function useHand({ hand, show }: Bench, doing: Hand, overlay: Overlay) {
  useEffect(() => {
    hand.current = doing;
  });
  useEffect(() => () => void (hand.current = null), [hand]);
  const drawn = JSON.stringify(overlay);
  useEffect(() => show(JSON.parse(drawn)), [show, drawn]);
}

/** Answers to a question that changes with the pointer: one at a time, and the last one always. Null while
 *  there is no question; until a new answer has come the one before stays. */
function useAnswer<T>(question: string | null, ask: () => Promise<T>) {
  const [answer, setAnswer] = useState<{ to: string; value?: T; error: string } | null>(null);
  const now = useRef({ question, ask });
  now.current = { question, ask };
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  useEffect(() => {
    if (question === null) return setAnswer(null);
    if (busy.current) return;
    busy.current = true;
    void (async () => {
      let answered: string | null = null;
      while (mounted.current && now.current.question !== null && now.current.question !== answered) {
        const to: string = now.current.question;
        answered = to;
        try {
          const value = await now.current.ask();
          if (mounted.current && now.current.question !== null) setAnswer({ to, value, error: "" });
        } catch (e) {
          // The next state of the project is on its way, and asks again.
          const late = e instanceof ApiError && e.code === "stale_revision";
          if (mounted.current && now.current.question !== null && !late) setAnswer({ to, error: (e as Error).message });
        }
      }
      busy.current = false;
    })();
  }, [question]);
  return answer;
}

/** What a change would make of the sketch, without changing it. */
function useAttempt({ project, id }: Bench, order: Order | null) {
  const { revision } = project;
  const question = order && JSON.stringify([revision, order]);
  const answer = useAnswer(question, () => trySketch(project.id, revision, { ...order, sketch: id } as SketchChange));
  return { solved: answer?.value, error: answer && answer.to === question ? answer.error : "", ready: !!answer && answer.to === question };
}

/** The values of what is typed: a number, or an expression that the engine works out. */
function useValues({ project }: Bench) {
  const known = useRef(new Map<string, number>());
  const [, learned] = useState(0);
  const learn = useCallback(async (text: string) => {
    const given = typed(text);
    if (typeof given === "number" || given === "" || known.current.has(given)) return;
    known.current.set(given, await evaluate(project.id, project.revision, given));
    learned((n) => n + 1);
  }, [project.id, project.revision]);
  return {
    size(text = ""): Size | null {
      const given: Value = typed(text);
      if (given === "") return null;
      const mm = typeof given === "number" ? given : known.current.get(given);
      return mm === undefined ? null : { given, mm };
    },
    learn,
  };
}

function Tool({ children, message, hint, onEnter }: { children?: ReactNode; message?: string; hint: string; onEnter?: () => void }) {
  const submit = (e: FormEvent) => (e.preventDefault(), onEnter?.());
  return (
    <form onSubmit={submit}>
      {children}
      <p className={message ? "wide error" : "wide muted"} role="status">{message || hint}</p>
      <button hidden />
    </form>
  );
}

const blur = () => (document.activeElement as HTMLElement | null)?.blur();
const changed = (all: number[], curve: number) => (all.includes(curve) ? all.filter((c) => c !== curve) : [...all, curve]);

// --- choosing and dragging ---------------------------------------------------------------

export function Choose({ bench, held }: { bench: Bench; held: number | null }) {
  const { sketch, id, chosen, setChosen, setHeld, run } = bench;
  /** A point on its way. It has `landed` while the engine moves it. */
  const [drag, setDrag] = useState<{ point: CurvePoint; from: Vec2; to: Vec2 | null; landed?: Solved } | null>(null);
  useEffect(() => setDrag(null), [sketch]);
  const attempt = useAttempt(bench, drag?.to && !drag.landed ? { action: "move_point", point: drag.point, to: drag.to } : null);
  const target = (at: Vec2, mm: number) => snap(at, anchorsOf(sketch.curves).filter((p) => !same(p, drag!.from)), mm);
  const instead = drag?.landed ?? attempt.solved;
  useHand(bench, {
    click(at, mm) {
      const hit = curveAt(sketch.curves, at, mm);
      setHeld(null);
      setChosen((all) => (hit === null ? [] : changed(all, hit)));
    },
    label(index) {
      setChosen(() => []);
      setHeld(held === index ? null : index);
      return true;
    },
    grab(at, reach) {
      const found = !drag?.landed && nearest(pointsOf(sketch.curves), at, reach);
      if (found) setDrag({ point: found.ref, from: found.at, to: null });
      return !!found;
    },
    move: (at, mm) => drag && !drag.landed && setDrag({ ...drag, to: target(at, mm).at }),
    drop(at, mm) {
      if (!drag || !at) return setDrag(null);
      const to = target(at, mm).at;
      if (same(to, drag.from)) return setDrag(null);
      setDrag({ ...drag, to, landed: attempt.solved ?? sketch });
      void run({ action: "move_point", sketch: id, point: drag.point, to }).then((made) => made || setDrag(null));
    },
    key: (e) => e.key === "Escape" && !!drag && (setDrag(null), true),
  }, instead ? { instead, dots: drag?.to ? [{ at: drag.to, kind: "grid" }] : [] } : {});
  return (
    <Tool message={drag ? attempt.error : ""}
      hint={drag ? "Drop the point where it should go; Esc puts it back." : chosen.length ? `${chosen.length} chosen. Delete removes them, X makes them construction.`
        : held !== null ? "Delete removes the constraint. The value of a dimension can be typed in the list."
        : "Click curves to choose them, drag a point, or take a tool."} />
  );
}

// --- drawing -----------------------------------------------------------------------------

export function Draw({ bench, tool }: { bench: Bench; tool: DrawTool }) {
  const { sketch: { curves }, memory } = bench;
  const [message, setMessage] = useState("");
  const [placed, setPlaced] = useState<Placed[]>([]);
  const [pointer, setPointer] = useState<{ at: Vec2; point: boolean } | null>(null);
  const [texts, setTexts] = useState<string[]>([]);
  const [sides, setSides] = useState(Number(memory.get("sides") ?? 6));
  const [draft, setDraft] = useState<string | null>(null);
  const { modes } = TOOLS[tool];
  const [mode, setMode] = useState(memory.get(tool) ?? Object.keys(modes ?? {})[0]);
  /** The words of a text, or the code of an airfoil. */
  const [words, setWords] = useState(memory.get(tool) ?? "");
  const [file, setFile] = useState<{ name: string; dat: string } | null>(null);
  const written = tool === "text" || tool === "airfoil";
  const free = tool === "spline" || tool === "cp_spline";
  /** The points of a chain of lines, before the engine has told them. */
  const chain = useRef<Vec2[]>([]);
  const first = useRef<HTMLInputElement>(null);
  const writing = useRef<HTMLInputElement>(null);
  useEffect(() => writing.current?.select(), []);
  const values = useValues(bench);

  const { clicks, sizes: fields } = stepsOf(tool, mode);
  const labels = fields[Math.min(placed.length, fields.length - 1)] ?? [];
  const options = { mode, sides, text: words, dat: file?.dat, curves };
  const sizes = () => labels.map((_, i) => values.size(texts[i]));
  const reset = () => {
    setPlaced([]);
    setTexts([]);
    chain.current = [];
  };
  const add = async (built: Built) => (await bench.add(built)) || reset();

  /** A click, or Enter after a size was typed: `on` is an existing point. */
  const step = (at: Vec2, on: boolean) => {
    setMessage("");
    if (tool === "tangent_arc" && !placed.length && !endAt(curves, at)) return setMessage("Click the end of a line or an arc.");
    const next = place(tool, placed, at, sizes());
    if (free) {
      const last = placed.at(-1)?.at;
      const all = [...placed, next];
      if (last && same(last, next.at)) return finishSpline();
      if (all.length > 3 && same(placed[0]!.at, next.at)) {
        void add(build(tool, all, options)!);
        return reset();
      }
      return setPlaced(all);
    }
    const all = [...placed, next];
    if (all.length < clicks.length) {
      setTexts([]);
      // Twice the same place would leave nothing to draw.
      if (placed.length && same(placed.at(-1)!.at, next.at)) return;
      if (tool === "line") chain.current = [next.at];
      return setPlaced(all);
    }
    const built = build(tool, all, options);
    if (!built) return setMessage("This has no size. Click somewhere else.");
    if (!built.curve) return setMessage(tool === "text" ? "Type the text first." : "Type a NACA code with a thickness, such as 2412, or choose a file.");
    setTexts([]);
    void add(built);
    if (tool !== "line") return reset();
    if (on) return reset(); // the chain has met something
    chain.current.push(next.at);
    setPlaced([{ at: next.at, sizes: [] }]);
  };

  const finishSpline = () => {
    const built = placed.length >= 2 ? build(tool, placed, options) : null;
    if (built?.curve) void add(built);
    reset();
  };

  /** Enter in a size field, or a click: what is typed counts, also when its value is not known yet. */
  const enter = async (clicked?: { at: Vec2; point: boolean }) => {
    if (!placed.length) return;
    try {
      await Promise.all(texts.map(values.learn));
    } catch (e) {
      return setMessage((e as Error).message);
    }
    if (sizes().some((s) => s && !(s.mm > 0))) return setMessage("A size must be more than 0.");
    if (tool === "conic" && placed.length === 2 && (sizes()[0]?.mm ?? 0) >= 1) return setMessage("Rho must be between 0 and 1.");
    const from = placed.at(-1)!.at;
    if (clicked) step(clicked.at, clicked.point);
    else step(pointer?.at ?? [from[0] + 1, from[1] + 1], false);
    blur();
  };
  const type = (i: number, text: string) => {
    setTexts((all) => labels.map((_, k) => (k === i ? text : (all[k] ?? ""))));
    setMessage("");
    values.learn(text).catch(() => {}); // it may not be complete yet
  };

  const write = (text: string) => {
    memory.set(tool, text);
    setWords(text);
    setMessage("");
  };
  const open = async (chosen: File | undefined) => {
    setFile(null);
    setMessage("");
    if (!chosen) return;
    if (chosen.size > 200_000) return setMessage("This is too big for the coordinates of an airfoil.");
    setFile({ name: chosen.name, dat: await chosen.text() });
  };

  const snapped = (at: Vec2, mm: number) => snap(at, [...anchorsOf(curves), ...chain.current, ...placed.map((p) => p.at)], mm);
  const waiting = pointer && (placed.length || tool === "point")
    ? build(tool, [...placed, place(tool, placed, pointer.at, sizes())], options) : null;
  const attempt = useAttempt(bench, waiting?.asks && waiting.curve ? { action: "add_curves", curves: [waiting.curve] } : null);
  useHand(bench, {
    drags: () => DRAGGED.includes(tool) && !placed.length,
    move: (at, mm) => setPointer(snapped(at, mm)),
    click(at, mm) {
      const { at: to, point } = snapped(at, mm);
      setPointer({ at: to, point });
      if (placed.length && texts.some((t) => t.trim())) void enter({ at: to, point });
      else step(to, point);
    },
    key(e, typing) {
      if (e.key === "Escape" && placed.length) {
        free ? finishSpline() : reset();
        blur();
        return true;
      }
      if (typing) return false;
      if (e.key === "Enter" && free && placed.length) return (finishSpline(), true);
      if (written && !file && /^[^ ]$/u.test(e.key)) { // letters are no shortcuts here
        writing.current?.focus();
        write(words + e.key);
        return true;
      }
      if (labels.length && /^[0-9.(]$/.test(e.key)) first.current?.focus(); // and there the key is typed
      return false;
    },
  }, {
    instead: attempt.solved,
    paths: waiting ? [{ points: waiting.path, kind: "new" }] : [],
    dots: [...placed.map(({ at }) => ({ at, kind: "new" })), ...(pointer ? [{ at: pointer.at, kind: pointer.point ? "snapped" : "grid" }] : [])],
    said: pointer && waiting?.said ? { at: pointer.at, text: waiting.said } : undefined,
  });

  const wants = clicks[Math.min(placed.length, clicks.length - 1)];
  return (
    <Tool message={message || attempt.error} onEnter={() => void enter()}
      hint={`${TOOLS[tool].title}: click ${wants}.${labels.length ? " Or type the size and press Enter." : ""}`}>
      {modes && (
        <label className="wide">
          Type
          <select value={mode} onChange={(e) => {
            memory.set(tool, e.target.value);
            setMode(e.target.value);
            reset();
            blur();
          }}>
            {Object.entries(modes).map(([key, { title }]) => <option key={key} value={key}>{title}</option>)}
          </select>
        </label>
      )}
      {written && !file && (
        <label className="wide">
          {tool === "text" ? "Text" : "NACA code (4 digits)"}
          <input ref={writing} type="text" value={words} maxLength={tool === "text" ? 200 : 20} autoComplete="off" spellCheck={false}
            placeholder={tool === "text" ? "Rev 2" : "2412"} onChange={(e) => write(e.target.value)} />
        </label>
      )}
      {tool === "airfoil" && (
        <label className="wide">
          Or a .dat file with its coordinates
          <input type="file" accept=".dat,.txt" onChange={(e) => void open(e.target.files?.[0])} />
        </label>
      )}
      {tool === "polygon" && (
        <label className="wide">
          Sides
          <input type="number" min={3} max={200} value={draft ?? sides} onBlur={() => setDraft(null)} onChange={(e) => {
            setDraft(e.target.value);
            const count = Number(e.target.value);
            if (!Number.isInteger(count) || count < 3 || count > 200) return;
            memory.set("sides", String(count));
            setSides(count);
          }} />
        </label>
      )}
      {labels.map((label, i) => (
        <label key={label} className={labels.length > 1 ? "" : "wide"}>
          {label}
          <input ref={i ? undefined : first} type="text" value={texts[i] ?? ""} maxLength={200} autoComplete="off" spellCheck={false}
            placeholder="as drawn" onChange={(e) => type(i, e.target.value)} />
        </label>
      ))}
    </Tool>
  );
}

/** A circle that touches two curves and goes near a point, or that touches three. */
export function TangentCircle({ bench, tool }: { bench: Bench; tool: "circle_2tangent" | "circle_3tangent" }) {
  const { curves } = bench.sketch;
  const [picks, setPicks] = useState<{ curve: number; at: Vec2 }[]>([]);
  const [over, setOver] = useState<{ curve: number | null; at: Vec2 } | null>(null);
  const [message, setMessage] = useState("");
  useEffect(() => (setPicks([]), setOver(null)), [curves.length]); // the numbers of the curves may be others now
  const two = tool === "circle_2tangent";
  const aims = two && picks.length === 2; // where the circle goes
  const order = (now: typeof over): Order | null => {
    if (picks.length < 2 || !now) return null;
    const third = now.curve === null ? undefined : curves[now.curve]; // gone after an undo
    const usable = !!third && TOUCHED.includes(third.kind) && picks.every((p) => p.curve !== now.curve);
    if (!two && !usable) return null;
    const touched = [...picks.map((p) => p.curve), ...(two ? [] : [now.curve!])];
    const mean = [0, 1].map((k) => (picks[0]!.at[k]! + picks[1]!.at[k]! + now.at[k]!) / 3) as Vec2;
    return { action: "add_curves", curves: [{ type: "tangent_circle", curves: touched, near: two ? now.at : mean }] };
  };
  const under = (at: Vec2, mm: number) => ({ curve: aims ? null : curveAt(curves, at, mm), at: aims ? snap(at, anchorsOf(curves), mm).at : at });
  const attempt = useAttempt(bench, order(over));
  useHand(bench, {
    move: (at, mm) => setOver(under(at, mm)),
    click(at, mm) {
      const hit = under(at, mm);
      setMessage("");
      const wanted = order(hit);
      if (wanted) {
        setPicks([]);
        return void bench.run({ ...wanted, sketch: bench.id } as SketchChange);
      }
      if (hit.curve === null) return;
      if (!TOUCHED.includes(curves[hit.curve]!.kind)) return setMessage("Click a line, an arc or a circle.");
      if (picks.some((p) => p.curve === hit.curve)) return setMessage("This curve is chosen already.");
      setPicks([...picks, { curve: hit.curve, at }]);
    },
    key: (e) => e.key === "Escape" && !!picks.length && (setPicks([]), true),
  }, {
    instead: attempt.solved, lit: [...picks.map((p) => p.curve), ...(over && over.curve !== null ? [over.curve] : [])],
    dots: aims && over ? [{ at: over.at, kind: "grid" }] : [],
  });
  return <Tool message={message || attempt.error} hint={`${TOOLS[tool].title}: click ${TOOLS[tool].clicks[picks.length]}.`} />;
}

// --- constraints -------------------------------------------------------------------------

export function Constrain({ bench, tool }: { bench: Bench; tool: ConstraintTool }) {
  const { sketch, id, run } = bench;
  const { curves } = sketch;
  const [picks, setPicks] = useState<Pick[]>([]);
  const [over, setOver] = useState<Pick | null>(null);
  /** A dimension that waits for its value. */
  const [waiting, setWaiting] = useState<{ made: NonNullable<ReturnType<typeof click>["made"]>; text: string } | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const reset = () => (setPicks([]), setWaiting(null));
  useEffect(reset, [curves.length]); // the numbers of the curves may be others now
  useEffect(() => field.current?.select(), [waiting?.made]);
  const apply = (constraint: NonNullable<typeof waiting>["made"]) => {
    reset();
    blur();
    void run({ action: "add_constraints", sketch: id, constraints: [constraint] });
  };
  const shown = (pick: Pick) => (pick.point !== undefined ? { dot: pick.at } : { curve: pick.curve });
  const marks = [...picks, ...(over ? [over] : [])].map(shown);
  useHand(bench, {
    move: (at, mm) => setOver(pickFor(tool, picks, curves, at, mm)),
    click(at, mm) {
      const pick = pickFor(tool, picks, curves, at, mm);
      if (!pick) return;
      const { picks: next, made, size } = click(tool, picks, pick, curves);
      if (made && size === undefined) return apply(made);
      setPicks(next);
      setWaiting(made ? { made, text: String(Math.round(size! * 100) / 100) } : null);
    },
    key: (e) => e.key === "Escape" && (!!picks.length || !!waiting) && (reset(), blur(), true),
  }, {
    lit: marks.flatMap((m) => (m.curve === undefined ? [] : [m.curve])),
    dots: marks.flatMap((m) => (m.dot ? [{ at: m.dot, kind: "snapped" }] : [])),
  });
  const { title, clicks } = CONSTRAINTS[tool];
  const enter = () => waiting?.text.trim() && apply({ ...waiting.made, value: typed(waiting.text) });
  return (
    <Tool onEnter={enter} hint={waiting ? `Type the value and press Enter${picks.length ? `, or click ${clicks[1]} for a distance or an angle` : ""}.`
      : `${title}: click ${clicks[Math.min(picks.length, clicks.length - 1)]}.`}>
      {waiting && (
        <label className="wide">
          {waiting.made.type === "angle" ? "Value (°)" : "Value (mm)"}
          <input ref={field} type="text" value={waiting.text} maxLength={200} autoComplete="off" spellCheck={false}
            onChange={(e) => setWaiting({ ...waiting, text: e.target.value })} />
        </label>
      )}
    </Tool>
  );
}

// --- changing ----------------------------------------------------------------------------

export function Piece({ bench, tool }: { bench: Bench; tool: PieceTool }) {
  const { project, id, sketch, run } = bench;
  const [over, setOver] = useState<{ curve: number; at: Vec2 } | null>(null);
  useEffect(() => setOver(null), [sketch]);
  const answer = useAnswer(over && JSON.stringify([project.revision, over]), () =>
    sketchPiece(project.id, project.revision, id, tool === "extend" ? "extend" : "break", over!.curve, over!.at).then((found) => ({ ...found, curve: over!.curve })));
  const found = over && answer?.value?.curve === over.curve ? answer.value : null;
  // A curve that crosses nothing is trimmed away whole.
  const whole = found && tool === "trim" ? sketch.curves[found.curve] : undefined; // gone once it is trimmed
  const paths = found?.piece ? pathsOf(found.piece) : whole ? pathsOf(whole) : [];
  const under = (at: Vec2, mm: number) => {
    const curve = curveAt(sketch.curves, at, mm);
    return curve === null ? null : { curve, at };
  };
  useHand(bench, {
    move: (at, mm) => setOver(under(at, mm)),
    click(at, mm) {
      const hit = under(at, mm);
      if (hit) void run({ action: `${tool}_curve`, sketch: id, ...hit });
    },
  }, { paths: paths.map((points) => ({ points, kind: tool === "trim" ? "cut" : "lit" })) });
  const wants = { trim: "the piece to take away", extend: "a line or an arc near the end to lengthen", break: "a curve between its crossings" }[tool];
  return <Tool message={tool === "trim" ? "" : (found?.reason ?? "")} hint={`${MODIFY[tool].title}: click ${wants}.`} />;
}

export function Corner({ bench, tool }: { bench: Bench; tool: CornerTool }) {
  const { sketch, id, run, memory } = bench;
  const [text, setText] = useState(memory.get(tool) ?? "5");
  const [over, setOver] = useState<ReturnType<typeof cornerAt>>(null);
  const [message, setMessage] = useState("");
  const values = useValues(bench);
  const { learn } = values;
  // Switching tools keeps the text but starts a fresh expression cache.
  useEffect(() => { void learn(text).catch(() => {}); }, [learn, text]);
  useEffect(() => setOver(null), [sketch]);
  const order = (corner: typeof over): Order | null => {
    const size = values.size(text)?.mm ?? 0;
    if (!corner || !(size > 0)) return null;
    const used = cornerSize(size, corner.shortest);
    return tool === "fillet" ? { action: "fillet_corner", curves: corner.lines, radius: used } : { action: "chamfer_corner", curves: corner.lines, distance: used };
  };
  const now = order(over);
  const attempt = useAttempt(bench, now);
  const used = now && ("radius" in now ? `R ${now.radius}` : "distance" in now ? `${now.distance} mm` : "");
  useHand(bench, {
    move: (at, mm) => setOver(cornerAt(sketch.curves, at, 10 * mm)),
    click(at, mm) {
      const wanted = order(cornerAt(sketch.curves, at, 10 * mm));
      setMessage(wanted ? "" : values.size(text) ? "Click a point where two lines meet." : "Type a size that is more than 0.");
      if (wanted) void run({ ...wanted, sketch: id } as SketchChange);
    },
  }, {
    instead: attempt.solved, dots: over ? [{ at: over.at, kind: "snapped" }] : [], said: over && used ? { at: over.at, text: used } : undefined,
  });
  return (
    <Tool message={message || attempt.error} hint={`${MODIFY[tool].title}: click the corner of two lines. It is smaller where they are short.`}>
      <label className="wide">
        {tool === "fillet" ? "Radius (mm)" : "Distance (mm)"}
        <input type="text" value={text} maxLength={200} autoComplete="off" spellCheck={false} onChange={(e) => {
          memory.set(tool, e.target.value);
          setText(e.target.value);
          setMessage("");
        }} />
      </label>
    </Tool>
  );
}

/** Offset, move, patterns and the others that are set up first, and shown as they would be. */
export function Form({ bench, tool }: { bench: Bench; tool: FormTool }) {
  const { sketch, id, chosen, setChosen, run, leave } = bench;
  const form = FORMS[tool];
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [places, setPlaces] = useState<(Vec2 | null)[]>(() => form.places.map(() => null));
  const [line, setLine] = useState<number | null>(null);
  const [copy, setCopy] = useState(false);
  const [pointer, setPointer] = useState<Vec2 | null>(null);
  const [message, setMessage] = useState("");
  /** What the next click is for: the curves (-1), or a place. */
  const [stage, setStage] = useState(form.curves && (!chosen.length || !form.places.length) ? -1 : 0);
  const values = useValues(bench);
  const ofLine = tool === "mirror";
  useEffect(() => setLine(null), [sketch.curves.length]); // its number may be that of another one now
  const size = sizeOf(sketch.curves.filter((c) => chosen.includes(c.index)));
  const textOf = ({ name, start }: (typeof form.fields)[number]) => texts[name] ?? (typeof start === "string" ? start : start(size));

  const order = (where: (Vec2 | null)[], along = line): Order | null => {
    if (form.curves && !chosen.length) return null;
    const n: Record<string, number> = {};
    for (const f of form.fields) {
      const value = values.size(textOf(f))?.mm;
      if (value === undefined || (f.whole && !Number.isInteger(value))) return null;
      n[f.name] = value;
    }
    return form.order({ curves: chosen, places: where, line: along, n, copy });
  };
  // What the pointer is over counts as clicked already.
  const tentative = stage >= 0 && !ofLine && pointer && !places[stage] ? places.map((p, i) => (i === stage ? pointer : p)) : places;
  const attempt = useAttempt(bench, order(tentative));
  const apply = async (wanted: Order | null) => {
    if (!wanted) return setMessage(form.curves && !chosen.length ? "Choose curves first." : "Nothing would change yet. Check the values.");
    if (await run({ ...wanted, sketch: id } as SketchChange)) leave();
  };
  const enter = async () => {
    try {
      await Promise.all(form.fields.map((f) => values.learn(textOf(f))));
    } catch (e) {
      return setMessage((e as Error).message);
    }
    await apply(order(places));
  };
  const snapped = (at: Vec2, mm: number) => snap(at, [...anchorsOf(sketch.curves), ...places.filter((p) => p !== null)], mm).at;
  const [a, b] = tentative;
  const frame: Vec2[] = tool === "stretch" && a && b ? [a, [b[0], a[1]], b, [a[0], b[1]], a] : [];
  useHand(bench, {
    move: (at, mm) => setPointer(stage >= 0 && !ofLine ? snapped(at, mm) : null),
    click(at, mm) {
      setMessage("");
      if (stage < 0 || ofLine) {
        const hit = curveAt(sketch.curves, at, mm);
        if (hit === null) return;
        if (stage < 0) return setChosen((all) => changed(all, hit));
        if (sketch.curves[hit]!.kind !== "line") return setMessage("Click a line.");
        return setLine(hit);
      }
      const next = places.map((p, i) => (i === stage ? snapped(at, mm) : p));
      setPlaces(next);
      if (stage + 1 < places.length) return setStage(stage + 1);
      if (form.applies) void apply(order(next));
    },
    key(e) {
      if (e.key !== "Escape" || !form.applies || !places.some(Boolean)) return false;
      setPlaces(places.map(() => null));
      setStage(0);
      return true;
    },
  }, {
    instead: attempt.solved, lit: line === null ? [] : [line],
    paths: frame.length ? [{ points: frame, kind: "window" }] : [],
    dots: tentative.flatMap((at) => (at ? [{ at, kind: "snapped" }] : [])),
  });
  const said = (i: number) => {
    const at = places[i];
    if (ofLine) return line === null ? "Click a line" : `Line ${line + 1}`;
    return at ? at.map((v) => String(Math.round(v * 100) / 100)).join(", ") : "Click a point";
  };
  return (
    <Tool message={message || attempt.error} onEnter={() => void enter()}
      hint={`${MODIFY[tool].title}: ${stage < 0 ? "click curves to choose them" : `click ${form.places[stage]!.what}`}. ${form.hint ?? ""}`}>
      {form.curves && (
        <div className="wide row">
          Curves
          <button type="button" className="chosen" aria-pressed={stage < 0} onClick={() => setStage(-1)}>{chosen.length ? `${chosen.length} chosen` : "Click curves"}</button>
        </div>
      )}
      {form.places.map(({ label }, i) => (
        <div key={label} className="wide row">
          {label}
          <button type="button" className="chosen" aria-label={label} aria-pressed={stage === i} onClick={() => setStage(i)}>{said(i)}</button>
        </div>
      ))}
      {form.fields.map((f) => (
        <label key={f.name}>
          {f.label}
          <input type="text" value={textOf(f)} maxLength={200} autoComplete="off" spellCheck={false} onChange={(e) => {
            setTexts({ ...texts, [f.name]: e.target.value });
            setPointer(null);
            setMessage("");
            values.learn(e.target.value).catch(() => {});
          }} />
        </label>
      ))}
      {form.copy && <label className="wide check"><input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> Copy</label>}
      <div className="wide row end">
        <button type="button" onClick={leave}>Cancel</button>
        <button className="primary">OK</button>
      </div>
    </Tool>
  );
}

/** Edges of a body, or where the plane cuts it, become curves of the sketch. */
export function FromBody({ bench, tool }: { bench: Bench; tool: BodyTool }) {
  const { view } = bench;
  const [message, setMessage] = useState("");
  const now = useRef(bench);
  now.current = bench;
  useHand(bench, { open: true }, {});
  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    scene.onPoint = async (ray: Ray) => {
      const { project, id, section, run } = now.current;
      setMessage("");
      try {
        const { body, point } = await pickReference(project.id, project.revision, ray, section, tool === "project" ? "edge" : "body", null, []);
        if (body === null) return setMessage("Click a body of the timeline.");
        await run(tool === "project" ? { action: "project_edges", sketch: id, body, edges: [{ point }] } : { action: "intersect_body", sketch: id, body });
      } catch (e) {
        setMessage((e as Error).message);
      }
    };
    return () => void (scene.onPoint = null);
  }, [view, tool]);
  return <Tool message={message} hint={tool === "project" ? "Project: click edges of a body. The curves stay where they are when the body changes later."
    : "Intersect: click a body that the plane of the sketch goes through."} />;
}
