import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 插件整页构建。content 和 background 由 scripts/build-extension.mjs 单独打包成单文件。
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: { outDir: "dist", emptyOutDir: true },
});
