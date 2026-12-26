import { defineConfig } from "@playwright/test";

export default defineConfig({ testDir: "./suite", testMatch: "owners.fixture.ts" });
