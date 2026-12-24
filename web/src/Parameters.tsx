// SPDX-License-Identifier: GPL-3.0-or-later
// User parameters, as in the desktop application (ParametersDialog.qml): names for sizes that features and
// sketches use in their expressions. Every change is one step, and what uses a parameter follows it.
import { useState, type FormEvent } from "react";
import type { Command, CommandResult, Parameter } from "./api";
import { Icon } from "./icons";

const NAME = "[A-Za-z_][A-Za-z0-9_]*";

export function Parameters({ parameters, onRun, onClose }: {
  parameters: Parameter[];
  onRun: (command: Command) => Promise<CommandResult | null>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const given = (name: string) => String(new FormData(form).get(name)).trim();
    const name = given("name");
    const field = form.elements.namedItem("name") as HTMLInputElement;
    if (parameters.some((p) => p.name === name)) {
      field.setCustomValidity("There is a parameter with this name. Change its expression in the list.");
      return void field.reportValidity();
    }
    setBusy(true);
    const done = await onRun({ action: "set_parameter", name, expression: given("expression"), comment: given("comment") });
    setBusy(false);
    if (!done) return;
    form.reset();
    field.focus();
  };
  return (
    <aside className="panel" aria-label="Parameters">
      <header>
        <h2>Parameters</h2>
        <button className="tool" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </header>
      {!parameters.length && <p className="muted">None yet. A parameter is a name for a size, such as width. Features and dimensions can use it: width / 2.</p>}
      <ul className="parameters">
        {parameters.map((p) => <Row key={p.name} parameter={p} onRun={onRun} />)}
      </ul>
      <form onSubmit={add} aria-label="New parameter">
        <label>Name<input name="name" required maxLength={100} pattern={NAME} title="Letters, digits and _, no digit first" placeholder="width"
          autoComplete="off" spellCheck={false} onChange={(e) => e.target.setCustomValidity("")} /></label>
        <label>Expression<input name="expression" required maxLength={200} placeholder="40 mm" autoComplete="off" spellCheck={false} /></label>
        <label className="wide">Comment (optional)<input name="comment" maxLength={500} autoComplete="off" /></label>
        <button className="primary wide" disabled={busy}>Add</button>
      </form>
      <p className="muted note">Without a unit it is mm, or degrees where an angle is needed. mm, cm, m, in and deg can be written out.</p>
    </aside>
  );
}

function Row({ parameter, onRun }: { parameter: Parameter; onRun: (command: Command) => Promise<CommandResult | null> }) {
  const { name, expression, comment, value, error } = parameter;
  const [draft, setDraft] = useState<string | null>(null);
  const keep = async () => {
    const next = draft?.trim();
    // What was refused stays, so that it can be corrected.
    if (!next || next === expression || (await onRun({ action: "set_parameter", name, expression: next }))) setDraft(null);
  };
  return (
    <li>
      <strong title={comment || undefined}>{name}</strong>
      <input aria-label={`Expression of ${name}`} value={draft ?? expression} maxLength={200} autoComplete="off" spellCheck={false}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={keep}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key !== "Escape") return;
          setDraft(null);
          e.stopPropagation();
        }} />
      <button className="tool" aria-label={`Remove ${name}`} title="Remove" onClick={() => onRun({ action: "remove_parameter", name })}><Icon name="delete" /></button>
      <p className={error ? "error" : "muted"}>{error || `= ${value!.toLocaleString("en-US", { maximumFractionDigits: 4 })}`}{comment && ` · ${comment}`}</p>
    </li>
  );
}
