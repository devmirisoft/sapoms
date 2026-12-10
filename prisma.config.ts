import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",

  migrations: {
    path: "prisma/migrations",
  },

  datasource: {
    // CLI (migrate) needs a direct connection; pgbouncer transaction pooling hangs it. App runtime uses DATABASE_URL.
    url: process.env.DIRECT_URL || env("DATABASE_URL"),
  },
});