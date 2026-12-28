import { AppError } from "@nearzero/shared";
import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";
import { unstorablePath } from "../db/storable.ts";
import type { AppEnv } from "./context.ts";

const UNREADABLE =
  "This has a hidden character that can't be saved. Type it again instead of pasting it.";

/** Parses a JSON body; one with a character that can't be saved is refused, and says where. */
export function parseJson(text: string): unknown {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new AppError("invalid_request", "The request body is not valid JSON.");
  }
  const at = unstorablePath(body);
  if (at !== null)
    throw new AppError("invalid_request", UNREADABLE, { fields: { [at || "_"]: UNREADABLE } });
  return body;
}

/** An address with a zero byte names nothing: "%00" in a path or a query is refused at once. */
export const refuseHiddenCharacters: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { pathname, search } = new URL(c.req.url);
  if (pathname.includes("%00")) {
    throw new AppError("not_found", "There is nothing at this address. Check it and try again.");
  }
  if (search.includes("%00")) throw new AppError("invalid_request", UNREADABLE);
  await next();
};

/**
 * Reads and checks a JSON body. Only JSON is accepted for changes, which (with SameSite=Lax
 * cookies) keeps other sites from submitting forms to the API. Problems come back as
 * invalid_request with one message per field, in the spec's words.
 */
export async function readBody<Schema extends z.ZodType>(
  c: Context<AppEnv>,
  schema: Schema,
): Promise<z.output<Schema>> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) {
    throw new AppError(
      "invalid_request",
      "Send the request body as JSON with Content-Type: application/json.",
    );
  }
  return check(schema, parseJson(await c.req.text()));
}

export function check<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.length > 0 ? issue.path.join(".") : "_";
    fields[key] ??= issue.message;
  }
  const first = result.error.issues[0]?.message ?? "Check what was sent and try again.";
  throw new AppError("invalid_request", first, { fields });
}
