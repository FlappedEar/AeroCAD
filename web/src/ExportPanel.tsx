// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { cancelTask, downloadExport, type ExportCheckOrder, type ExportReport, type ExportSelection, type Part, type Project, type Task } from "./api";
import { number } from "./App";
import { Icon } from "./icons";

export const exportable = (part: Part) => part.kind === "body" || part.kind === "imported";

/** Checks a part as a task of the project. Null when the server was restarted meanwhile. */
type Check = (order: ExportCheckOrder, signal: AbortSignal) => Promise<Task | null>;

export function ExportPanel({ project, selected, onSelect, onClose, onCheck, busy }: {
  project: Project; selected: number | null; onSelect: (id: number) => void; onClose: () => void; onCheck: Check; busy: boolean;
}) {
  const parts = project.parts.filter(exportable);
  const part = parts.find((p) => p.id === selected) ?? parts.find((p) => p.kind === "body") ?? parts[0];
  const [format, setFormat] = useState<ExportSelection["format"]>("stl");
  const variant = project.variants.items.find((v) => v.id === project.variants.active);
  return (
    <aside className="panel" aria-label="Export">
      <header>
        <h2>Export</h2>
        <button className="tool" aria-label="Close export" onClick={onClose}><Icon name="close" /></button>
      </header>
      <p>Variant <strong>{variant?.name}</strong> · Revision {project.revision} · mm</p>
      <form onSubmit={(e) => e.preventDefault()}>
        <label className="wide">Part to export
          <select value={part?.id ?? ""} onChange={(e) => onSelect(Number(e.target.value))}>
            {parts.map((p) => <option key={p.id} value={p.id}>{p.name} · #{p.id}{!p.visible && " (hidden)"}</option>)}
          </select>
        </label>
        <label className="wide">File format
          <select value={format} onChange={(e) => setFormat(e.target.value as ExportSelection["format"])}>
            <option value="stl">STL · binary mesh</option>
            <option value="step">STEP · exact geometry</option>
          </select>
        </label>
        {part && !busy && project.timeline.editing === null
          ? <Approval key={`${selected}-${part.id}-${format}`} project={project} part={part.id} format={format} onCheck={onCheck} />
          : <p className="wide">Finish editing and choose a body or an imported part.</p>}
      </form>
    </aside>
  );
}

function Approval({ project, part, format, onCheck }: {
  project: Project; part: number; format: ExportSelection["format"]; onCheck: Check;
}) {
  const [report, setReport] = useState<ExportReport>();
  const [accepted, setAccepted] = useState(false);
  const [pending, setPending] = useState<"check" | "download" | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const run = async (check?: string) => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPending(check ? "download" : "check");
    setError("");
    try {
      if (!check) {
        setAccepted(false);
        setReport(undefined);
        const ended = await onCheck({ kind: "export_check", part, format }, signal);
        if (signal.aborted) return;
        if (!ended) setError("The check was lost: the server was restarted.");
        else if (ended.state === "failed") setError(ended.message);
        else if (ended.kind === "export_check") setReport(ended.result ?? undefined);
      } else {
        const selection = { part, format, expectedRevision: project.revision };
        const { file, name } = await downloadExport(project.id, selection, check, accepted, signal);
        if (signal.aborted) return;
        const link = document.createElement("a");
        link.href = URL.createObjectURL(file);
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      }
    } catch (e) {
      if (!signal.aborted) {
        setReport(undefined);
        setError(e instanceof Error ? e.message : "Export failed");
      }
    } finally {
      if (!signal.aborted) setPending(null);
    }
  };
  const task = pending === "check" && project.task?.kind === "export_check" ? project.task : null;
  return (
    <>
      <button type="button" className="wide" disabled={!!pending} onClick={() => void run()}>Check export</button>
      {pending && (
        <div className="wide" role="status" aria-label="Preparing export">
          <p>{pending === "download" ? "Writing the file…" : task?.state === "stopping" ? "Cancelling…" : task?.text || "Checking…"}</p>
          <progress max={100} value={task?.total ? task.done : undefined} />
          {pending === "check" && (
            <button type="button" disabled={task?.state !== "running"}
              onClick={() => cancelTask(project.id).catch((e: Error) => setError(e.message))}>Cancel</button>
          )}
        </div>
      )}
      {error && <p className="wide warning" role="alert">{error}</p>}
      {report && (
        <div className="wide" aria-live="polite">
          <strong>{report.part.name} · {report.summary}</strong>
          {report.part.watertight !== undefined && <p>Watertight mesh · {report.part.watertight ? "Yes" : "No"}</p>}
          {report.part.facetError !== undefined && (
            <p>Largest sampled facet deviation · {report.part.facetError.toFixed(3)} mm · {number(report.part.triangles ?? 0)} triangles</p>
          )}
          {report.part.validBrep !== undefined && <p>Valid B-rep · {report.part.validBrep ? "Yes" : "No"}</p>}
          {report.part.errors.map((message, i) => <p role="alert" key={i}>{message}</p>)}
          {report.part.warnings.map((message, i) => <p className="warning" key={i}>{message}</p>)}
          {report.check && report.part.warnings.length > 0 && (
            <label className="check"><input type="checkbox" checked={accepted} disabled={!!pending}
              onChange={(e) => setAccepted(e.target.checked)} />I accept these export warnings</label>
          )}
        </div>
      )}
      {report?.check && <button type="button" className="wide primary"
        disabled={!!pending || (report.part.warnings.length > 0 && !accepted)}
        onClick={() => void run(report.check!)}>Download {format.toUpperCase()}</button>}
      {report?.check && !window.isSecureContext && (
        <p className="wide muted">This page has no HTTPS, so Chrome can hold the file back as an insecure download.
          Check the downloads list. If blocked, use a trusted connection and check the export again.</p>
      )}
    </>
  );
}
