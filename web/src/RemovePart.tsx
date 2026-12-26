// SPDX-License-Identifier: GPL-3.0-or-later
// Asks before a scan goes away that steps of the timeline are built on, in any variant.
import { useEffect, useRef } from "react";
import type { Uses } from "./api";

export type Removal = { part: number; name: string; revision: number; uses: Uses[] };

export function RemovePart({ name, uses, onCancel, onRemove }: Removal & { onCancel: () => void; onRemove: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    dialog.current!.showModal();
    cancel.current!.focus(); // Enter keeps the part
  }, []);
  return (
    <dialog ref={dialog} onClose={onCancel} aria-label="Remove part">
      <h2>Remove “{name}”?</h2>
      <p>These steps need it. Without it they fail, and what they make goes away. Undo brings everything back in one step.</p>
      <div className="uses">
        {uses.map((v) => (
          <section key={v.id} aria-label={`Variant ${v.name}`}>
            <h3>Variant {v.name}{v.active && " (shown now)"}</h3>
            {v.parts.length > 0 && <p>Parts: {v.parts.join(", ")}</p>}
            <p>Steps:</p>
            <ul>{v.steps.map((s) => <li key={s.id}>{s.name}{s.maybe && " (may change)"}</li>)}</ul>
          </section>
        ))}
      </div>
      <div className="row end">
        <button ref={cancel} type="button" onClick={onCancel}>Cancel</button>
        <button type="button" onClick={onRemove}>Remove anyway</button>
      </div>
    </dialog>
  );
}
