/**
 * Structural detection of the Host's delegation tool, independent of its
 * configured name or registration order.
 *
 * @module
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
/**
 * A delegation tool is the tool whose output is an activation record and whose
 * input takes the parent's instruction (`prompt`) plus a short `description`.
 */
export declare function isDelegationDefinition(definition: ToolDefinition | undefined): definition is ToolDefinition;
/**
 * Pick the delegation tool from a model step's declarations. When both a
 * regular and a fork variant are declared, the regular one is the default;
 * otherwise the first matching declaration is used under its real name.
 */
export declare function findDelegationDefinition(definitions: readonly ToolDefinition[]): ToolDefinition | undefined;
