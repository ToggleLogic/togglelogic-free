/*
 * ToggleLogic (Free Tier) — test preload: run every test with a temporary home and state directory.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
// 2.7.1-rc.2: tests that register the plugin with default paths must never read
// or write the operator's real state (for example the persisted provider-refusal
// state). Each test process gets its own empty home, removed at exit.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const home = mkdtempSync(path.join(os.tmpdir(), "togglelogic-test-home-"));
process.env.HOME = home;
process.env.OPENCLAW_STATE_DIR = path.join(home, ".openclaw");
process.on("exit", () => { try { rmSync(home, { recursive: true, force: true }); } catch {} });
