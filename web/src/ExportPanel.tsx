// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { checkExport, downloadExport, type ExportReport, type ExportSelection, type Part, type Project } from "./api";
import { Icon } from "./icons";

export const exportable = (part: Part) => part.kind === "body" || part.kind === "imported";

/** Keep the server name unless truncation, sanitising or a case-insensitive disk
 *  could erase the distinction between the two designs. Leave room for UTF-8. */
function downloadName(name: string, project: Project, part: number, format: string) {
  const { active, items } = project.variants;
  const label = items.find(v => v.id === active)?.name;
  if (items.length < 2 || !label) return name;
  const folded = (s: string) => s.normalize().toLowerCase();
  if (name.endsWith(` - ${label}.${format}`) && new TextEncoder().encode(name).length <= 240
      && !items.some(v => v.id !== active && folded(v.name) === folded(label))) return name;
  const short = (s: string, limit: number) => Array.from(s.replace(/[\\/:*?"<>|]+/g, "-"))
    .slice(0, limit).join("").replace(/[ .]+$/, "") || "part";
  const body = project.parts.find(p => p.id === part)?.name ?? `part-${part}`;
  return `v${active} - ${short(body, 32)} - ${short(label, 20)}.${format}`;
}

export function ExportPanel({ project, selected, onSelect, onClose, busy }: {
  project: Project; selected: number | null; onSelect: (id: number) => void; onClose: () => void; busy: boolean;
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
          ? <Approval key={`${selected}-${part.id}-${format}`} project={project} part={part.id} format={format} />
          : <p className="wide">Finish editing and choose a body or an imported part.</p>}
      </form>
    </aside>
  );
}

function Approval({ project, part, format }: { project: Project; part: number; format: ExportSelection["format"] }) {
  const [report, setReport] = useState<ExportReport>();
  const [accepted, setAccepted] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const run = async (check?: string) => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const selection = { part, format, expectedRevision: project.revision };
    setPending(true);
    setError("");
    try {
      if (!check) {
        setAccepted(false);
        setReport(undefined);
        const result = await checkExport(project.id, selection, signal);
        if (!signal.aborted) setReport(result);
      } else {
        const { file, name } = await downloadExport(project.id, selection, check, accepted, signal);
        if (signal.aborted) return;
        const link = document.createElement("a");
        link.href = URL.createObjectURL(file);
        link.download = downloadName(name, project, part, format);
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      }
    } catch (e) {
      if (!signal.aborted) {
        setReport(undefined);
        setError(e instanceof Error ? e.message : "Export failed");
      }
    } finally {
      if (!signal.aborted) setPending(false);
    }
  };
  return (
    <>
      <button type="button" className="wide" disabled={pending} onClick={() => void run()}>Check export</button>
      {pending && <progress className="wide" aria-label="Preparing export" />}
      {error && <p className="wide warning" role="alert">{error}</p>}
      {report && (
        <div className="wide" aria-live="polite">
          <strong>{report.part.name} · {report.summary}</strong>
          {report.part.watertight !== undefined && <p>Watertight mesh · {report.part.watertight ? "Yes" : "No"}</p>}
          {report.part.validBrep !== undefined && <p>Valid B-rep · {report.part.validBrep ? "Yes" : "No"}</p>}
          {report.part.errors.map((message, i) => <p role="alert" key={i}>{message}</p>)}
          {report.part.warnings.map((message, i) => <p className="warning" key={i}>{message}</p>)}
          {report.check && report.part.warnings.length > 0 && (
            <label className="check"><input type="checkbox" checked={accepted} disabled={pending}
              onChange={(e) => setAccepted(e.target.checked)} />I accept these export warnings</label>
          )}
        </div>
      )}
      {report?.check && <button type="button" className="wide primary"
        disabled={pending || (report.part.warnings.length > 0 && !accepted)}
        onClick={() => void run(report.check!)}>Download {format.toUpperCase()}</button>}
    </>
  );
}
