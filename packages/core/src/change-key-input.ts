import { z } from "zod";
import { CHANGE_KEY } from "./change-key.ts";

/*
 * A change's key as a route's input takes it (change-key.ts): one schema, the same object in each input that has it, so
 * that the node knows a keyed route by its input and needs no list of them (isKeyed). It is the route's (api.ts), never
 * part of an input the agents' own tools are made from (team-runtime.ts' delegate_task, say): a model is shown no key.
 */

export const OnceKey = z.string().regex(CHANGE_KEY, "a change's key: 22 characters of base64url").optional();

/** Whether a route's input takes a change's key. */
export const isKeyed = (input: z.ZodType | null): boolean => input instanceof z.ZodObject && (input.shape as Record<string, unknown>).key === OnceKey;
