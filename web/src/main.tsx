// SPDX-License-Identifier: GPL-3.0-or-later
import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./style.css";

// English versions of Chromium drop a comma from a number field: "1,5" would become 15.
addEventListener("keydown", (e) => {
  if (e.key !== "," || !(e.target instanceof HTMLInputElement) || e.target.type !== "number") return;
  e.preventDefault();
  document.execCommand("insertText", false, ".");
});

/** Without it, an error while drawing the page would leave a blank one. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="card">
        <p role="alert" className="error">The page has stopped working. The project is still open on the server, with your changes.</p>
        <button className="primary" onClick={() => location.reload()}>Reload the page</button>
      </main>
    );
  }
}

createRoot(document.getElementById("root")!).render(<Boundary><App /></Boundary>);
