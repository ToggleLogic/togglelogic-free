/*
 * ToggleLogic (Free Tier) — location of the routing outcomes file.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import path from "node:path";

// 2.4.0-rc.6: routing outcome lines live in a sibling of the routing log:
// "<dir>/<name>-outcomes<ext>" (togglelogic-routing.log -> togglelogic-routing-outcomes.log).
export function outcomePathFor(routingLogPath) {
  const ext = path.extname(routingLogPath);
  return `${routingLogPath.slice(0, routingLogPath.length - ext.length)}-outcomes${ext}`;
}
