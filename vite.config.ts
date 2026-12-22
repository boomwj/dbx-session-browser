import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig(({ mode }) => {
  const isSidecar = mode === "sidecar";
  return {
    plugins: [vue()],
    base: "./",
    define: {
      __PLUGIN_VARIANT__: JSON.stringify(isSidecar ? "sidecar" : "universal"),
    },
    build: {
      outDir: isSidecar ? "build/ui-sidecar" : "build/ui-universal",
      emptyOutDir: true,
      sourcemap: false,
      target: "es2022",
    },
  };
});
