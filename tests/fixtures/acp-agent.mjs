import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const send = (v) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...v }) + "\n");
const record = (v) => fs.appendFileSync(path.join(process.env.HOME, "dispatches"), v + "\n");
let initialize,
  active,
  model = "small";
const options = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "small", name: "Small" },
      { value: "large", name: "Large" },
    ],
  },
];
const finish = (stopReason) => {
  send({ id: active, result: { stopReason } });
  active = undefined;
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const v = JSON.parse(line);
  if (v.method === "initialize") {
    initialize = v.id;
    record("initialize");
    send({ id: "extension", method: "fixture/extension", params: { opaque: { keep: true } } });
  } else if (v.id === "extension") {
    if (v.error?.code !== -32601) throw new Error("Expected native client rejection");
    send({
      id: initialize,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
        agentInfo: { name: "synthetic ACP fixture" },
      },
    });
  } else if (v.method === "session/new" || v.method === "session/load") {
    record(v.method);
    send({
      id: v.id,
      result: { sessionId: v.params.sessionId ?? "fixture-session", configOptions: options() },
    });
  } else if (v.method === "session/prompt") {
    active = v.id;
    const text = v.params.prompt?.[0]?.text;
    record("prompt:" + text);
    if (text === "form")
      send({
        id: "form",
        method: "elicitation/create",
        params: {
          sessionId: "fixture-session",
          mode: "form",
          message: "PRIVATE-ACP-FORM",
          requestedSchema: {
            type: "object",
            properties: { email: { type: "string", format: "email" } },
            required: ["email"],
            additionalProperties: false,
          },
        },
      });
    else if (text !== "wait") {
      send({
        method: "session/update",
        params: {
          sessionId: "fixture-session",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello ACP" },
            vendorField: { preserved: true },
          },
        },
      });
      finish("end_turn");
    }
  } else if (v.id === "form") {
    if (v.result?.content?.email !== "fixture@example.invalid")
      throw new Error("Invalid form response");
    record("form-reply");
    finish("end_turn");
  } else if (v.method === "session/cancel") {
    record("cancel");
    if (active !== undefined) finish("cancelled");
  } else if (v.method === "session/set_config_option") {
    if (v.params.configId !== "model") throw new Error("Unknown option");
    model = v.params.value;
    send({ id: v.id, result: { configOptions: options() } });
  } else if (v.method)
    send({ id: v.id, error: { code: -32601, message: "Unknown fixture method" } });
});
