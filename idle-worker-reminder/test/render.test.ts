import test from "node:test";
import assert from "node:assert/strict";
import { reminderBody } from "../shared/render.ts";

// Real host prop shape (PluginTimelineItemProps): the payload is item.data, not a top-level `data`.
const hostProps = {
  agentId: "a1",
  item: { type: "plugin", kind: "idle-worker-reminder", version: 1, data: { text: "worker abcdef12 idle ~10 min: archive if accepted", at: "2026-11-28T14:38:35.587Z" } },
  theme: {},
  layout: { compact: false, platform: "web" },
  timestamp: new Date(),
};

test("shows the reminder text from item.data", () => {
  assert.equal(reminderBody(hostProps), "worker abcdef12 idle ~10 min: archive if accepted");
});
test("missing or malformed payload does not throw and shows nothing", () => {
  assert.equal(reminderBody({}), null);
  assert.equal(reminderBody({ item: {} }), null);
  assert.equal(reminderBody({ item: { data: null } }), null);
  assert.equal(reminderBody({ item: { data: {} } }), null);
  assert.equal(reminderBody({ item: { data: { text: 5 as unknown as string } } }), null);
  assert.equal(reminderBody(undefined as never), null);
});
test("the old top-level `data` shape is not what the host sends", () => {
  assert.equal(reminderBody({ data: { text: "x" } } as never), null);
});
