// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState, type RefObject } from "react";
import { compareVariants, type Differences, type Project, type VariantCommand } from "./api";
import { Icon } from "./icons";

export function Variants({ project, disabled, held, onChange }: {
  project: Project;
  disabled: boolean;
  /** The label of the control that sent the command under way. */
  held: RefObject<string | null>;
  onChange: (command: VariantCommand) => Promise<boolean>;
}) {
  const { active, previous, items } = project.variants;
  const current = items.find((v) => v.id === active)!;
  const others = items.filter((v) => v.id !== active);
  const [reference, setReference] = useState<number | null>(null);
  const [mode, setMode] = useState<"rename" | "compare" | "delete" | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const other = others.find((v) => v.id === (reference ?? previous)) ?? others[0];
  const locked = busy || disabled;
  // Controls are disabled while the server answers, and a switch draws them anew. Both lose the keyboard.
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (locked || !held.current) return;
    if (document.activeElement === document.body)
      section.current!.querySelector<HTMLElement>(`[aria-label="${held.current}"]`)?.focus({ preventScroll: true });
    held.current = null;
  }, [locked, held]);
  const send = async (command: VariantCommand) => {
    if (locked) return;
    held.current = section.current!.contains(document.activeElement) ? document.activeElement!.getAttribute("aria-label") : null;
    setBusy(true);
    try {
      if (await onChange(command)) setMode(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section ref={section} className="variants" aria-label="Design variants">
      <div className="variant-line">
        <select aria-label="Active variant" title={current.name} value={active} disabled={locked || !other}
          onChange={(e) => void send({ action: "activate_variant", variant: Number(e.target.value) })}>
          {items.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        <button title="Switch to the previous variant" aria-label="Toggle A/B" disabled={locked || (!previous && items.length !== 2)}
          onClick={() => void send({ action: "toggle_variant" })}>A/B</button>
        <button className="tool" title="Delete a variant" aria-label="Delete a variant" aria-pressed={mode === "delete"}
          disabled={locked || !other} onClick={() => setMode(mode === "delete" ? null : "delete")}><Icon name="delete" /></button>
      </div>
      <div className="variant-line">
        <button disabled={locked} aria-label="Duplicate variant" title="Copy this design and activate the copy"
          onClick={() => void send({ action: "duplicate_variant" })}>Duplicate</button>
        <button disabled={locked} aria-label="Rename variant" onClick={() => { setName(current.name); setMode("rename"); }}>Rename</button>
        <button disabled={locked || !other} aria-pressed={mode === "compare"} aria-label="Compare variants"
          onClick={() => setMode(mode === "compare" ? null : "compare")}>Compare</button>
      </div>
      {disabled && <p className="muted">Finish the current operation or exit isolation to switch designs.</p>}
      {mode === "rename" && (
        <form onSubmit={(e) => { e.preventDefault(); void send({ action: "rename_variant", variant: active, name: name.trim() }); }}>
          <input autoFocus aria-label="Variant name" maxLength={200} value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") setMode(null); }} />
          <div className="variant-line">
            <button type="submit" className="primary" disabled={locked || !name.trim()}>Apply name</button>
            <button type="button" onClick={() => setMode(null)}>Cancel</button>
          </div>
        </form>
      )}
      {mode === "delete" && other && (
        <form aria-label="Delete a variant" onSubmit={(e) => { e.preventDefault(); void send({ action: "delete_variant", variant: other.id }); }}>
          <label>Variant to delete
            <select autoFocus value={other.id} onChange={(e) => setReference(Number(e.target.value))}>
              {others.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
          <p>Its steps and parameters go with it. The variant shown now, imported scans and finished runs stay.</p>
          <div className="variant-line">
            <button type="submit" disabled={locked}>Delete “{other.name}”</button>
            <button type="button" onClick={() => setMode(null)}>Cancel</button>
          </div>
        </form>
      )}
      {mode === "compare" && other && (
        <>
          <label>Compare with
            <select value={other.id} onChange={(e) => setReference(Number(e.target.value))}>
              {others.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
          <p><strong>{other.name} → {current.name}</strong></p>
          <Comparison key={`${project.revision}-${other.id}`} id={project.id} revision={project.revision} a={other.id} b={active} />
          <p className="muted">Imported scans are shared. This compares the steps, their order and named parameters, not the finished shapes.</p>
        </>
      )}
    </section>
  );
}

function Comparison({ id, revision, a, b }: { id: string; revision: number; a: number; b: number }) {
  const [result, setResult] = useState<Differences | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void compareVariants(id, revision, a, b, signal).then(
      (answer) => { if (!signal.aborted) setResult(answer); },
      (e: Error) => { if (!signal.aborted) setError(e.message); },
    );
    return () => controller.abort();
  }, [id, revision, a, b]);

  if (error) return <p role="alert" className="error">{error}</p>;
  if (!result) return <p role="status">Comparing…</p>;
  const { order, marker, steps } = result.timeline;
  if (!result.features.length && !result.parameters.length && !order && !marker)
    return <p>No feature or parameter changes reported.</p>;
  return (
    <div className="variant-diff">
      {marker && steps && <p><strong>Timeline marker</strong> {marker.a} of {steps.a} steps → {marker.b} of {steps.b} steps</p>}
      {order && <p><strong>Timeline order</strong> The same steps come in another order</p>}
      {result.parameters.map((p) => <p key={p.name}><strong>{p.name}</strong> {p.a ?? "—"} → {p.b ?? "—"}</p>)}
      {result.features.map((f) => (
        <div key={f.id}>
          <strong>{f.names ? `${f.names.a} → ${f.names.b}` : f.name}</strong> · {f.change === "only_in_a" ? "Removed" : f.change === "only_in_b" ? "Added" : "Modified"}
          {f.suppressed && f.suppressed.a !== f.suppressed.b && <p>{f.suppressed.b ? "Suppressed" : "Enabled"}</p>}
          {f.fields.slice(0, 12).map((field, i) => (
            <p key={i}>{field.path.slice(1).replaceAll("/", " › ")} {field.op === "remove" ? "removed" :
              field.value === undefined ? "changed" : "→ " + String(field.value)}</p>
          ))}
          {f.fields.length > 12 && <p>+ {f.fields.length - 12} more fields</p>}
        </div>
      ))}
    </div>
  );
}
