import { describe, it, expect } from "vitest";
import {
  serializePrompt,
  deserializePrompt,
} from "../serialization/promptAdapter";

const SC_ID = "abcd1234-0000-0000-0000-000000000000"; // uuid8 = "abcd1234"

const base = {
  projectKey: "sc-proj",
  name: "summarizer",
  type: "text" as const,
  prompt: "Summarize: {{input}}",
  config: { temperature: 0.2 },
  tags: ["b", "a"],
  labels: ["production"],
  commitMessage: "init",
  sourceControlId: SC_ID,
};

describe("prompt adapter", () => {
  it("round-trips a text prompt", () => {
    const { files } = serializePrompt(base);
    const draft = deserializePrompt(files);
    expect(draft.name).toBe("summarizer");
    expect(draft.type).toBe("text");
    expect(draft.prompt).toBe("Summarize: {{input}}");
    expect(draft.config).toEqual({ temperature: 0.2 });
    expect(draft.labels).toEqual(["production"]);
    expect(draft.sourceControlId).toBe(SC_ID);
  });

  it("extracts the text body to a sibling .prompt.txt file with name + uuid8 path", () => {
    const { files } = serializePrompt(base);
    const paths = files.map((f) => f.path).sort();
    expect(paths).toEqual([
      "sc-proj/prompts/summarizer-abcd1234.prompt.txt",
      "sc-proj/prompts/summarizer-abcd1234.yaml",
    ]);
    const body = files.find((f) => f.path.endsWith(".prompt.txt"))!.content;
    expect(body).toBe("Summarize: {{input}}");
  });

  it("url-encodes the entity name in the path", () => {
    const { files } = serializePrompt({ ...base, name: "a b/c" });
    const paths = files.map((f) => f.path).sort();
    expect(paths).toEqual([
      "sc-proj/prompts/a%20b%2Fc-abcd1234.prompt.txt",
      "sc-proj/prompts/a%20b%2Fc-abcd1234.yaml",
    ]);
  });

  it("produces deterministic yaml regardless of key order", () => {
    const a = serializePrompt(base).files.find((f) =>
      f.path.endsWith(".yaml"),
    )!.content;
    const b = serializePrompt({
      ...base,
      config: { temperature: 0.2 },
    }).files.find((f) => f.path.endsWith(".yaml"))!.content;
    expect(a).toBe(b);
  });

  it("round-trips a chat prompt", () => {
    const chat = {
      ...base,
      type: "chat" as const,
      prompt: [{ role: "system", content: "hi" }],
    };
    const { files } = serializePrompt(chat);
    const draft = deserializePrompt(files);
    expect(draft.type).toBe("chat");
    expect(draft.prompt).toEqual([{ role: "system", content: "hi" }]);
    expect(draft.sourceControlId).toBe(SC_ID);
  });
});
