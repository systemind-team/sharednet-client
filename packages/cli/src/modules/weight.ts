/**
 * Module slot: team, `--weight <model>=<n>[,<model>=<n>...]`. A seat weighs what its model is given (1 when not named). What a
 * seat says is shown to every seat lighter than it as well: under the names view a post reaches only those on its name, and a
 * lighter seat it did not reach is handed it with its next wake. It wakes no one, and acts (claim, note, done, check) and the
 * runner's lines weigh nothing. With every weight equal no seat is lighter than another, and a run is what it was without it.
 * It needs `--roster models`, so a seat knows whom it hears, and `--view names`, where not everyone is handed everything.
 */
import { localError } from "../errors.ts";

export type Weights = ReadonlyMap<string, number>;

export function parseWeights(raw: string | undefined): Weights | undefined {
  if (raw === undefined) return undefined;
  const weights = new Map<string, number>();
  for (const part of raw.split(",")) {
    const [, model, n] = /^([^=\s]+)=(\d+(?:\.\d+)?)$/u.exec(part.trim()) ?? [];
    if (!model || !(Number(n) > 0) || weights.has(model)) throw localError("invalid_arguments", "--weight is <model>=<n>[,<model>=<n>...]: each model once, n above 0.");
    weights.set(model, Number(n));
  }
  return weights;
}

/** Whether what `from` says is shown to `to` as well: `from`'s model weighs more than `to`'s. */
export function outweighs(weights: Weights | undefined, from: { model?: string | null } | undefined, to: { model?: string | null }): boolean {
  const of = (model: string | null | undefined) => (model ? weights?.get(model) : undefined) ?? 1;
  return weights !== undefined && from !== undefined && of(from.model) > of(to.model);
}
