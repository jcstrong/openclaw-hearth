import { Type } from "typebox";
import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";

export const HearthStateSchema = Type.Union([
  Type.Literal("connected"),
  Type.Literal("not_configured"),
  Type.Literal("unreachable"),
]);

export const HearthSourceSchema = Type.Union([
  Type.Literal("config"),
  Type.Literal("saved"),
  Type.Literal("auto-local"),
  Type.Literal("none"),
]);

export const HearthStatusOutputSchema = Type.Object(
  {
    state: HearthStateSchema,
    url: Type.String(),
    source: HearthSourceSchema,
    configuredUrl: Type.String(),
    version: Type.String(),
    displayName: Type.String(),
    hostname: Type.String(),
    error: Type.String(),
    probedLocal: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const HearthSessionOutputSchema = Type.Object(
  {
    ok: Type.Boolean(),
    state: HearthStateSchema,
    proxyUrl: Type.String(),
    targetUrl: Type.String(),
    source: HearthSourceSchema,
    configuredUrl: Type.String(),
    version: Type.String(),
    displayName: Type.String(),
    hostname: Type.String(),
    error: Type.String(),
    probedLocal: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const contract = defineFeatureContract({
  pluginId: "hearth",
  operations: {
    status: {
      kind: "query",
      description: "Check whether a formal Hearth server is configured or running locally.",
      input: Type.Object({}, { additionalProperties: false }),
      output: HearthStatusOutputSchema,
    },
    mint_session: {
      kind: "action",
      description: "Verify the active Hearth connection and mint a same-origin proxy session URL.",
      input: Type.Object({}, { additionalProperties: false }),
      output: HearthSessionOutputSchema,
    },
    connect: {
      kind: "action",
      description: "Validate, probe, save, and connect to a formal Hearth server URL.",
      input: Type.Object(
        {
          url: Type.String({ minLength: 1, maxLength: 512 }),
        },
        { additionalProperties: false },
      ),
      output: HearthSessionOutputSchema,
    },
    disconnect: {
      kind: "action",
      description: "Clear the saved Hearth server URL and revoke active proxy sessions.",
      input: Type.Object({}, { additionalProperties: false }),
      output: Type.Object(
        {
          ok: Type.Boolean(),
          remainingConfigUrl: Type.String(),
        },
        { additionalProperties: false },
      ),
    },
  },
  events: {},
});
