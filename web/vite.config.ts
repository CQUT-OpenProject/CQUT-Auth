import { defineConfig } from "vite-plus";
import { resolve } from "node:path";

export function resolveDevelopmentHost(env: NodeJS.ProcessEnv) {
  return env["VITE_DEV_HOST"] ?? "127.0.0.1";
}

export default defineConfig({
  root: resolve(import.meta.dirname),
  base: "/manage/",
  publicDir: resolve(import.meta.dirname, "public"),
  server: {
    host: resolveDevelopmentHost(process.env),
    port: 5173,
    strictPort: true,
    watch: { usePolling: true },
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3003",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, "../dist/management"),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "refine",
              test: /node_modules[\\/](?:@refinedev|@tanstack|react-router)[\\/]/,
            },
          ],
        },
      },
      checks: { moduleLevelDirective: false },
    },
  },
});
