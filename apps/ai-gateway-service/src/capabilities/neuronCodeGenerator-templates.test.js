import { describe, expect, it } from "vitest";
import { generateFallbackCode } from "./neuronCodeGenerator-templates.js";

describe("neuron fallback generation", () => {
  it("marks fallback source incomplete and throws rather than returning a pass-through success", async () => {
    const source = generateFallbackCode({
      capabilityId: "summarize-text",
      displayName: "Summarize text",
      description: "Summarize provided text.",
      inputs: { text: { type: "string", required: true } },
    });
    expect(source).toContain("NEURON_FALLBACK_NOT_IMPLEMENTED");
    expect(source).not.toContain('status: "pass_through"');
    const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    const neuron = module.createSummarizeTextNeuron();
    await expect(neuron.execute({ text: "hello" })).rejects.toMatchObject({
      code: "NEURON_FALLBACK_NOT_IMPLEMENTED",
      capabilityId: "summarize-text",
      fallbackOnly: true,
    });
    await expect(neuron.execute({})).rejects.toThrow("缺少必需参数: text");
  });
});
