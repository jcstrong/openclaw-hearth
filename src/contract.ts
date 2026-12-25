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

const ErrorParamsSchema = Type.Record(Type.String(), Type.String());

/**
 * Machine-readable failure shared by every operation output (mirrors `ErrorInfo` in i18n):
 * a stable `code` plus placeholder values, so each client renders it in its own language.
 */
export const HearthErrorInfoSchema = Type.Object(
  {
    code: Type.String(),
    params: Type.Optional(ErrorParamsSchema),
    cause: Type.Optional(
      Type.Object(
        { code: Type.String(), params: Type.Optional(ErrorParamsSchema) },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

/** BCP 47 language tag supplied by the Control UI (`host.locale`). */
export const HearthLocaleInputSchema = Type.Optional(Type.String({ minLength: 2, maxLength: 35 }));

/**
 * What the Control UI knows about itself and the gateway needs to render the embedded
 * Hearth for it: where the Control UI is served from, and how it looks right now.
 */
export const HearthClientContextSchema = Type.Object(
  {
    /** Origin the browser shows for the Control UI (`window.location.origin`). */
    origin: Type.Optional(Type.String({ minLength: 8, maxLength: 300 })),
    /** Color scheme the Control UI is shown in. */
    scheme: Type.Optional(Type.Union([Type.Literal("dark"), Type.Literal("light")])),
    /** OpenClaw palette as CSS custom property values, keyed by Hearth token name. */
    tokens: Type.Optional(Type.Record(Type.String(), Type.String({ maxLength: 160 }))),
  },
  { additionalProperties: false },
);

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
    errorInfo: Type.Optional(HearthErrorInfoSchema),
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
    errorInfo: Type.Optional(HearthErrorInfoSchema),
    /** Language tag bound to this proxy session; empty when the client sent none. */
    locale: Type.String(),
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
      input: Type.Object({ locale: HearthLocaleInputSchema }, { additionalProperties: false }),
      output: HearthStatusOutputSchema,
    },
    mint_session: {
      kind: "action",
      description:
        "Verify the active Hearth connection and mint a same-origin proxy session URL for the embedded, sandboxed Hearth.",
      input: Type.Object(
        { locale: HearthLocaleInputSchema, client: Type.Optional(HearthClientContextSchema) },
        { additionalProperties: false },
      ),
      output: HearthSessionOutputSchema,
    },
    connect: {
      kind: "action",
      description: "Validate, probe, save, and connect to a formal Hearth server URL.",
      input: Type.Object(
        {
          url: Type.String({ minLength: 1, maxLength: 512 }),
          locale: HearthLocaleInputSchema,
          client: Type.Optional(HearthClientContextSchema),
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
