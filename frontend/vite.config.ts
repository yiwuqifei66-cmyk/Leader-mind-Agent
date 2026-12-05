import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

function localPort(variable: string, fallback: number) {
  const port = Number(process.env[variable] || fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${variable} must be an integer from 1 to 65535`);
  }
  return port;
}

export default defineConfig({
  plugins: [tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: localPort("WORKBENCH_UI_PORT", 5173),
    strictPort: true,
    proxy: {
      "/api": { target: `http://127.0.0.1:${localPort("WORKBENCH_PORT", 3001)}`, changeOrigin: false },
    },
  },
});
