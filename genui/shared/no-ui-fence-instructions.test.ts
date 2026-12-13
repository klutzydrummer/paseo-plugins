import { describe, expect, it } from "vitest";
import { buildFullInstructions } from "./instructions";

// Root cause (r9): agents copied "```ui" examples and old "write a ```ui block" wording.
// The delivered text must route ui specs through render_ui and never show a ```ui fence to copy.
describe("delivered genui instructions", () => {
  for (const web of [true, false]) {
    const text = buildFullInstructions(web);

    it(`has no \`\`\`ui fence to copy (web lookups ${web})`, () => {
      expect(text).not.toMatch(/^\s*```ui/m);
    });

    it(`routes ui specs through render_ui and keeps \`\`\`app a fence (web lookups ${web})`, () => {
      expect(text).toContain("Send every ui spec through the mcp__paseo__render_ui tool");
      expect(text).toContain("Never write a ```ui fence in a reply");
      expect(text).toContain("```app blocks stay in the reply");
    });

    it(`has no old optional-tool or write-a-block wording (web lookups ${web})`, () => {
      expect(text).not.toContain("Write each ui spec as");
      expect(text).not.toContain("render_ui tool is optional");
      expect(text).not.toContain("each fence below");
    });
  }
});
