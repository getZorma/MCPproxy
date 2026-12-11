import { defineConfig } from 'drizzle-kit';

// Only `generate` is used. Never run `drizzle-kit push`: migrations are reviewed SQL files.
export default defineConfig({
  dialect: 'mysql',
  schema: './src/schema/index.ts',
  out: './drizzle',
  breakpoints: true,
});
