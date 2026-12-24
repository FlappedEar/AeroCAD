// SPDX-License-Identifier: GPL-3.0-or-later
// The desktop application's icons, drawn as masks so they take the text colour.
import type { CSSProperties } from "react";

const files = import.meta.glob<string>(
  "../../src/app/icons/{undo,redo,import,fit,home,visible,hidden,mesh,body,close,timeline-back,wind-tunnel}.svg",
  { eager: true, query: "?url", import: "default" },
);

export function Icon({ name }: { name: string }) {
  const url = files[`../../src/app/icons/${name}.svg`];
  return <span className="icon" aria-hidden style={{ "--icon": `url("${url}")` } as CSSProperties} />;
}
