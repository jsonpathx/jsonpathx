import { stepPathString, stepPointer, type EvalContext } from "../evaluator/context.js";

export type ResultPayload = {
  value: unknown;
  path: string;
  pointer: string;
  parent: unknown;
  parentProperty: string | number | undefined;
  parentChain?: { property: string | number; parent: unknown }[];
};

export type AllTypesResult = ResultPayload[];

export function buildPayload(context: EvalContext): ResultPayload {
  return {
    value: context.value,
    path: stepPathString(context.step),
    pointer: stepPointer(context.step),
    parent: context.parent,
    parentProperty: context.parentProperty,
    parentChain: context.parentChain
  };
}
