// SPDX-License-Identifier: GPL-3.0-or-later
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: { assetsInlineLimit: 0, chunkSizeWarningLimit: 1200 },
  server: {
    port: 8796,
    // The icons are shared with the desktop application.
    fs: { allow: [".."] },
    proxy: { "/api": { target: "http://127.0.0.1:8797", ws: true } },
  },
});
