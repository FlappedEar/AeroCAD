// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, createProject, listProjects, login, logout, type ProjectEntry } from "./api";
import { Editor } from "./Editor";

const projectInAddress = () => /^#\/project\/([a-z0-9]+)$/.exec(location.hash)?.[1] ?? null;

export const number = (n: number) => n.toLocaleString("en-US");

/** 0 B only for nothing at all: a small file must not look empty. */
export function bytes(n: number) {
  const [value, unit] = n < 1000 ? [n, "B"] : n < 1e5 ? [n / 1e3, "kB"] : [n / 1e6, "MB"];
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${unit}`;
}

export function App() {
  const [loggedOut, setLoggedOut] = useState(false);
  const [project, setProject] = useState(projectInAddress);
  /** Asks the editor whether it can go; false when the user has to decide something first. */
  const leave = useRef<(() => Promise<boolean>) | null>(null);
  useEffect(() => {
    const follow = async () => {
      if (projectInAddress() === project) return;
      if (leave.current && !(await leave.current())) history.pushState(null, "", `#/project/${project}`);
      else setProject(projectInAddress());
    };
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, [project]);
  const onLoggedOut = useCallback(() => setLoggedOut(true), []);

  if (loggedOut) return <Login onDone={() => setLoggedOut(false)} />;
  if (project) return <Editor key={project} id={project} leave={leave} onLoggedOut={onLoggedOut} />;
  return <Projects onLoggedOut={onLoggedOut} />;
}

function Login({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    try {
      await login(String(new FormData(e.currentTarget).get("password")));
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <main className="card">
      <h1>AeroCAD</h1>
      <form onSubmit={submit}>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" autoFocus required />
        </label>
        <button className="primary" disabled={busy}>Log in</button>
        {error && <p role="alert" className="error">{error}</p>}
      </form>
    </main>
  );
}

function Projects({ onLoggedOut }: { onLoggedOut: () => void }) {
  const [projects, setProjects] = useState<ProjectEntry[] | null>(null);
  const [canLogOut, setCanLogOut] = useState(false);
  const [error, setError] = useState("");
  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) onLoggedOut();
      else setError((e as Error).message);
    },
    [onLoggedOut],
  );
  const refresh = useCallback(() => {
    setError("");
    document.title = "AeroCAD";
    listProjects().then((answer) => {
      setProjects(answer.projects);
      setCanLogOut(answer.login);
    }, fail);
  }, [fail]);
  useEffect(refresh, [refresh]);

  /** The answer takes as long as a worker needs to start; a second click must not make a second project. */
  const creating = useRef(false);
  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (creating.current) return;
    creating.current = true;
    try {
      const project = await createProject(String(new FormData(e.currentTarget).get("name")));
      location.hash = `#/project/${project.id}`;
    } catch (e) {
      creating.current = false;
      fail(e);
    }
  };
  return (
    <main className="card wide">
      <header>
        <h1>AeroCAD</h1>
        {canLogOut && <button onClick={() => logout().then(onLoggedOut, fail)}>Log out</button>}
      </header>
      {/* The first list request also determines whether this browser must log in. */}
      {projects !== null ? (
        <form className="row" onSubmit={create}>
          <input name="name" aria-label="Name of the new project" placeholder="Name of the new project" required maxLength={200} />
          <button className="primary">Create project</button>
        </form>
      ) : error ? (
        <button onClick={refresh}>Retry</button>
      ) : (
        <p role="status">Loading projects…</p>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      {projects?.length === 0 && <p className="muted">No projects yet. Create one, then import a scan.</p>}
      <ul className="projects">
        {projects?.map((p) => (
          <li key={p.id}>
            <a href={`#/project/${p.id}`}>
              <strong>{p.name}</strong>
              <span className="muted">
                {p.savedAt
                  ? `${p.parts} ${p.parts === 1 ? "part" : "parts"}, ${number(p.triangles)} triangles, saved ${new Date(p.savedAt * 1000).toLocaleString()}`
                  : "not saved yet"}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}
