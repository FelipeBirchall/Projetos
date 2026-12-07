import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  test: {
    environment: "node",
    include: ["testes/**/*.test.ts"],
    setupFiles: ["testes/preparacao.ts"],
    testTimeout: 180_000, // geração de chaves RSA fica lenta com vários arquivos de teste rodando juntos
    hookTimeout: 60_000,
  },
});
