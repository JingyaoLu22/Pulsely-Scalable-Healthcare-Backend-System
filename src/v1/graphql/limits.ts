/**
 * Bounding what a GraphQL client may make the server do (Ch 12 Ex 2).
 *
 * A GraphQL endpoint lets the CLIENT author server workload, so the workload is
 * measured BEFORE a single resolver runs:
 *   depth       the deepest field nesting. The schema has a cycle
 *               (Patient → encounters → Encounter → patient → …), so without a
 *               limit one small request can nest arbitrarily deep.
 *   complexity  every field costs 1, and a list field multiplies its subtree by
 *               the size it may return (`first`, or the schema's default for it).
 *               Aliases count separately: `a: worklist … b: worklist …` costs twice,
 *               which defeats alias amplification.
 * Complexity is also what the rate limiter charges (ADR-011 b: cost is work, not requests).
 */
import {
  getNamedType,
  isListType,
  isObjectType,
  getNullableType,
  Kind,
  valueFromASTUntyped,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValueNode,
} from 'graphql';

export interface Workload {
  depth: number;
  complexity: number;
}

/** `first` for this field: literal, then supplied variable, then the variable's default, then the schema's default. */
function listSize(field: GraphQLField<unknown, unknown>, args: readonly { name: { value: string }; value: ValueNode }[], vars: Readonly<Record<string, unknown>>, varDefaults: ReadonlyMap<string, unknown>): number {
  const node = args.find((a) => a.name.value === 'first')?.value;
  let v: unknown;
  if (node?.kind === Kind.VARIABLE) v = vars[node.name.value] ?? varDefaults.get(node.name.value);
  else if (node) v = valueFromASTUntyped(node);
  if (v === undefined || v === null) {
    // graphql 17: an SDL-built default is an unparsed LITERAL (`first: Int = 20`), a code-built one a value.
    // Missing the literal case would silently cost every defaulted list as 1 element, i.e. 20x too cheap.
    const def = field.args.find((a) => a.name === 'first')?.default;
    v = def?.literal ? valueFromASTUntyped(def.literal) : def?.value;
  }
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 1;
}

export function measure(schema: GraphQLSchema, doc: DocumentNode, operationName: string | undefined, vars: Readonly<Record<string, unknown>>): Workload {
  const fragments = new Map<string, FragmentDefinitionNode>();
  let op: OperationDefinitionNode | undefined;
  for (const def of doc.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
    if (def.kind === Kind.OPERATION_DEFINITION && (operationName === undefined || def.name?.value === operationName)) op ??= def;
  }
  const root = schema.getQueryType();
  if (!op || !root) return { depth: 0, complexity: 0 };
  const varDefaults = new Map<string, unknown>(
    (op.variableDefinitions ?? []).flatMap((d) => (d.defaultValue ? [[d.variable.name.value, valueFromASTUntyped(d.defaultValue)] as const] : [])),
  );

  /** Cost and depth of one selection set on `type`, each field weighed once (the caller multiplies). */
  const walk = (set: SelectionSetNode, type: GraphQLObjectType, visiting: ReadonlySet<string>): Workload => {
    let complexity = 0;
    let depth = 0;
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value.startsWith('__')) {
          complexity += 1; // meta-fields: blocked in production (no introspection); counted, not expanded
          depth = Math.max(depth, 1);
          continue;
        }
        const field = type.getFields()[sel.name.value];
        if (!field) continue; // validation already rejected unknown fields
        const child = getNamedType(field.type);
        let cost = 1;
        let d = 1;
        if (sel.selectionSet && isObjectType(child)) {
          const inner = walk(sel.selectionSet, child, visiting);
          const n = isListType(getNullableType(field.type)) ? listSize(field, sel.arguments ?? [], vars, varDefaults) : 1;
          cost += n * inner.complexity;
          d += inner.depth;
        }
        complexity += cost;
        depth = Math.max(depth, d);
      } else {
        const frag = sel.kind === Kind.FRAGMENT_SPREAD ? fragments.get(sel.name.value) : sel;
        const name = sel.kind === Kind.FRAGMENT_SPREAD ? sel.name.value : '';
        if (!frag || (name && visiting.has(name))) continue; // cycles are a validation error anyway
        const cond = frag.typeCondition ? schema.getType(frag.typeCondition.name.value) : type;
        if (!isObjectType(cond)) continue;
        const inner = walk(frag.selectionSet, cond, name ? new Set([...visiting, name]) : visiting);
        complexity += inner.complexity;
        depth = Math.max(depth, inner.depth);
      }
    }
    return { complexity, depth };
  };
  return walk(op.selectionSet, root, new Set());
}
