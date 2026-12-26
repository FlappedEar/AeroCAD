// SPDX-License-Identifier: GPL-3.0-or-later
// Importing files one after another. The queue lives in this page, because the files do; reading one
// is a task of the server and ends also when the page is closed.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { UNITS, uploadFile, type Task, type TaskOrder } from "./api";
import { bytes } from "./App";

export const ACCEPT = ".stl,.obj,.ply,.3mf,.step,.stp,.iges,.igs,.brep";
/** These files carry no unit. */
const UNITLESS = /\.(stl|obj|ply|brep)$/i;

export type Upload = { name: string; place: string; share: number; cancel: () => void };

/** `work` runs a task to its end; null when the server has forgotten it. */
export function useImport(id: string, work: (order: TaskOrder) => Promise<Task | null>, tell: (text: string, kind: "error" | "warning") => void) {
  const [upload, setUpload] = useState<Upload | null>(null);
  const [queued, setQueued] = useState(false);
  const leaving = useRef(new AbortController());
  useEffect(() => {
    const page = (leaving.current = new AbortController());
    return () => page.abort();
  }, [id]);

  const start = useCallback(async (files: File[], units: string) => {
    const cancelled = new AbortController();
    const stop = AbortSignal.any([cancelled.signal, leaving.current.signal]);
    const problems: string[] = [];
    const warnings: string[] = [];
    /** The engine often names the file itself. */
    const failed = (name: string, why: string) => problems.push(why.includes(name) ? why : `${name}: ${why}`);
    setQueued(true);
    for (const [i, file] of files.entries()) {
      const place = files.length > 1 ? ` (${i + 1} of ${files.length})` : "";
      const show = (share: number) => stop.aborted || setUpload({ name: file.name, place, share, cancel: () => cancelled.abort() });
      show(0);
      try {
        const asset = await uploadFile(id, file, show, stop);
        setUpload(null); // from here on the task has the progress and the Cancel
        if (stop.aborted) break;
        const task = await work({ kind: "import", asset: asset.id, units });
        if (task?.state === "cancelled") break;
        if (task?.state !== "finished") failed(file.name, task?.message ?? "The server was restarted");
        else if (task.kind !== "export_check") warnings.push(...task.result!.warnings);
      } catch (e) {
        if (stop.aborted) break;
        failed(file.name, (e as Error).message);
      } finally {
        setUpload(null);
      }
    }
    setQueued(false);
    if (leaving.current.signal.aborted) return;
    if (problems.length) tell(`Not imported. ${problems.join(". ")}`, "error");
    else if (warnings.length) tell(warnings.join(" "), "warning");
  }, [id, work, tell]);

  return { upload, queued, start };
}

export function ImportDialog({ files, onImport, onCancel }: {
  files: File[];
  onImport: (files: File[], units: string) => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current!.showModal(), []);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    onImport(files, String(new FormData(e.currentTarget).get("units") ?? "mm"));
  };
  const unitless = files.filter((f) => UNITLESS.test(f.name));
  const many = files.length > 1;
  return (
    <dialog ref={dialog} onClose={onCancel} aria-label="Import">
      <form onSubmit={submit}>
        <h2>Import {many ? `${files.length} files` : files[0]!.name}</h2>
        {many ? (
          <ul className="files">
            {files.map((f, i) => <li key={i}>{f.name} <span className="muted">{bytes(f.size)}</span></li>)}
          </ul>
        ) : (
          <p className="muted">{bytes(files[0]!.size)}</p>
        )}
        {unitless.length > 0 && (
          <label>
            {many ? "Unit of the STL, OBJ, PLY and BREP files (they do not say)" : "Unit of the file (it does not say)"}
            <select name="units" defaultValue="mm">
              {Object.entries(UNITS).map(([unit, name]) => <option key={unit} value={unit}>{name}</option>)}
            </select>
          </label>
        )}
        <div className="row end">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button className="primary" autoFocus>Import</button>
        </div>
      </form>
    </dialog>
  );
}
