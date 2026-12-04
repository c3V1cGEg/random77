import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Build-time only: bundles the React UI into dist/ui, served by the Node.js process.
export default defineConfig({
  root: "src/ui",
  base: "/",
  plugins: [react()],
  build: { outDir: "../../dist/ui", emptyOutDir: true },
});
