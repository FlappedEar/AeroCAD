// SPDX-License-Identifier: GPL-3.0-or-later
// The desktop application's icons, drawn as masks so they take the text colour.
import type { CSSProperties } from "react";

const files = import.meta.glob<string>(
  "../../src/app/icons/{undo,redo,import,export,fit,home,visible,hidden,mesh,body,close,timeline-back,wind-tunnel,isolate,fit-selection,rename,duplicate,delete,menu,measure,section,repair,ortho,perspective,brush,surface,move,deviation,thickness,orbit,pan,zoom,grid,timeline-start,timeline-end,chevron-right,warning,tool,mesh-to-body,box,cylinder,sphere,torus,fillet,chamfer,shell,combine,sketch,extrude,revolve,hole,sweep,loft,mirror,pattern,circular-pattern,pipe,rib,coil,thread,scale,plane,axis,grow,select-click,line,rectangle,center-rectangle,rectangle-3point,circle,circle-2point,circle-3point,arc,center-arc,tangent-arc,polygon,slot,ellipse,spline,point,elliptical_arc,conic,cp-spline,arc-slot,arc-slot-3pt,circle-2tangent,circle-3tangent,text,airfoil,dimension,coincident,horizontal,vertical,parallel,perpendicular,collinear,tangent,equal,concentric,midpoint,symmetric,fix,trim,extend,break,offset,stretch,project,intersect,construction,parameters}.svg",
  { eager: true, query: "?url", import: "default" },
);

export function Icon({ name, color }: { name: string; color?: string }) {
  const url = files[`../../src/app/icons/${name}.svg`];
  return <span className="icon" aria-hidden style={{ "--icon": `url("${url}")`, color: color || undefined } as CSSProperties} />;
}
