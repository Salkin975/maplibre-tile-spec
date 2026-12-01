import type FeatureTable from "../../../vector/featureTable";
import { ConstSelectionVector } from "../../../vector/filter/constSelectionVector";
import { FlatSelectionVector } from "../../../vector/filter/flatSelectionVector";
import { type SelectionVector } from "../../../vector/filter/selectionVector";
import {
    intersectSelectionVectors,
    invertSelectionVector,
    scanSelection,
    unionSelectionVectors,
} from "../../../vector/filter/selectionVectorUtils";
import { SINGLE_PART_GEOMETRY_TYPE } from "../../../vector/geometry/geometryType";
import type Vector from "../../../vector/vector";
import {
    isNegatedOperator,
    matchesNull,
    type ColumnarComparisonOperator,
    type ValueComparisonOperator,
} from "../filterUtils";
import {
    type FilterTarget,
    type NormalizedFilter,
    type NormalizedLeaf,
    type NormalizedTypeCheck,
} from "../normalizedFilter";
import { resolveVectorExecutor } from "./filterKernel";

const GEOMETRY_TYPE_BY_NAME: Record<string, SINGLE_PART_GEOMETRY_TYPE> = {
    Point: SINGLE_PART_GEOMETRY_TYPE.POINT,
    MultiPoint: SINGLE_PART_GEOMETRY_TYPE.POINT,
    LineString: SINGLE_PART_GEOMETRY_TYPE.LINESTRING,
    MultiLineString: SINGLE_PART_GEOMETRY_TYPE.LINESTRING,
    Polygon: SINGLE_PART_GEOMETRY_TYPE.POLYGON,
    MultiPolygon: SINGLE_PART_GEOMETRY_TYPE.POLYGON,
};

/** A leaf or id/property target, the geometry type is answered by the subject's geometry filter. */
export type ColumnTarget = Exclude<FilterTarget, { kind: "geometry-type" }>;

/** Narrows an incoming selection, or scans every row when there is none. */
export type LeafExecutor = (selection?: SelectionVector) => SelectionVector;

/**
 * What a filter is executed on: a feature table, or the columns of the column contract. The composition of a
 * filter (`all`, `any`, `none`, constants) is the same for both, only the leaves read the data.
 */
export interface FilterSubject {
    readonly numFeatures: number;
    /** Selects the features of a geometry type, `undefined` when there is no geometry column. */
    geometryFilter(): ((type: SINGLE_PART_GEOMETRY_TYPE) => SelectionVector) | undefined;
    /** The executor of a leaf on a property or id column, `undefined` when the tile has no such column. */
    resolveLeaf(
        target: ColumnTarget,
        operator: ColumnarComparisonOperator,
        values: readonly unknown[],
    ): LeafExecutor | undefined;
    /** Reads what `typeof` says of each feature's value in a column, `undefined` when the tile has no such column. */
    typeNameReader(target: ColumnTarget): ((index: number) => string) | undefined;
}

/** Selects every feature when `isMatch` is true, none otherwise. */
function constantSelection(isMatch: boolean, numFeatures: number): SelectionVector {
    return isMatch ? ConstSelectionVector.full(numFeatures) : ConstSelectionVector.empty(numFeatures);
}

/** Narrows `resolvedSelection` to the incoming selection, or passes it through when unselected. */
function restrict(selection: SelectionVector | undefined, resolvedSelection: SelectionVector): SelectionVector {
    return selection ? intersectSelectionVectors(selection, resolvedSelection) : resolvedSelection;
}

export function typeNameOf(value: unknown): string {
    if (value === null || value === undefined) return "null";
    const typeName = typeof value;
    return typeName === "bigint" ? "number" : typeName;
}

function resolveLeafVector(table: FeatureTable, target: ColumnTarget): Vector | undefined {
    if (target.kind === "id") return table.idVector;
    return table.getPropertyVector(target.name);
}

function featureTableSubject(table: FeatureTable): FilterSubject {
    return {
        get numFeatures() {
            return table.numFeatures;
        },
        geometryFilter() {
            const geometryVector = table.geometryVector;
            return geometryVector ? (type) => geometryVector.filter(type) : undefined;
        },
        resolveLeaf(target, operator, values) {
            const vector = resolveLeafVector(table, target);
            return vector ? resolveVectorExecutor(vector, operator, values) : undefined;
        },
        typeNameReader(target) {
            const vector = resolveLeafVector(table, target);
            return vector ? (index) => typeNameOf(vector.getValue(index)) : undefined;
        },
    };
}

function executeGeometryTypeLeaf(
    subject: FilterSubject,
    leaf: NormalizedLeaf,
    selection: SelectionVector | undefined,
): SelectionVector {
    // Existence operators never target the geometry type, normalization folds them to constants
    const isNegated = isNegatedOperator(leaf.operator as ValueComparisonOperator);
    const filterGeometry = subject.geometryFilter();
    if (!filterGeometry) {
        // No geometry column, so nothing matches a positive geometry-type predicate
        return restrict(selection, constantSelection(isNegated, subject.numFeatures));
    }

    // Maps the style geometry names to the vector geometry types
    const geometryTypes = (leaf.values as string[])
        .map((geometryTypeName) => GEOMETRY_TYPE_BY_NAME[geometryTypeName])
        .filter((geometryType): geometryType is SINGLE_PART_GEOMETRY_TYPE => geometryType !== undefined);

    const matchingSelection = unionSelectionVectors(geometryTypes.map(filterGeometry), subject.numFeatures);

    const resolvedSelection = isNegated
        ? invertSelectionVector(matchingSelection, subject.numFeatures)
        : matchingSelection;
    return restrict(selection, resolvedSelection);
}

function executeMissingVectorLeaf(
    leaf: NormalizedLeaf,
    numFeatures: number,
    selection: SelectionVector | undefined,
): SelectionVector {
    const isFullMatch =
        leaf.operator === "has" ? false : leaf.operator === "!has" ? true : matchesNull(leaf.operator, leaf.values);

    return restrict(selection, constantSelection(isFullMatch, numFeatures));
}

function executeLeaf(
    subject: FilterSubject,
    leaf: NormalizedLeaf,
    selection: SelectionVector | undefined,
): SelectionVector {
    if (leaf.target.kind === "geometry-type") return executeGeometryTypeLeaf(subject, leaf, selection);

    const executor = subject.resolveLeaf(leaf.target, leaf.operator, leaf.values);
    if (!executor) return executeMissingVectorLeaf(leaf, subject.numFeatures, selection);

    return executor(selection);
}

function executeTypeCheck(
    subject: FilterSubject,
    node: NormalizedTypeCheck,
    selection: SelectionVector | undefined,
): SelectionVector {
    const readTypeName = subject.typeNameReader(node.target);

    const matchingSelection = readTypeName
        ? scanSelection(subject.numFeatures, (index) => readTypeName(index) === node.typeName)
        : constantSelection(node.typeName === "null", subject.numFeatures);

    const resolvedSelection = node.isNegated
        ? invertSelectionVector(matchingSelection, subject.numFeatures)
        : matchingSelection;
    return restrict(selection, resolvedSelection);
}

function executeAll(
    subject: FilterSubject,
    children: NormalizedFilter[],
    selection: SelectionVector | undefined,
): SelectionVector {
    let currentSelection = selection;
    for (const child of children) {
        currentSelection = executeSubjectNode(subject, child, currentSelection);
        if (currentSelection.limit === 0) break;
    }
    return currentSelection ?? ConstSelectionVector.full(subject.numFeatures);
}

function cloneSelection(selection: SelectionVector | undefined): SelectionVector | undefined {
    if (!selection || selection instanceof ConstSelectionVector) return selection;
    // Copies only the live range
    return new FlatSelectionVector(selection.selectionValues().slice());
}

function executeAny(
    subject: FilterSubject,
    children: NormalizedFilter[],
    selection: SelectionVector | undefined,
): SelectionVector {
    return unionSelectionVectors(
        children.map((child) => executeSubjectNode(subject, child, cloneSelection(selection))),
        subject.numFeatures,
    );
}

function executeNone(
    subject: FilterSubject,
    children: NormalizedFilter[],
    selection: SelectionVector | undefined,
): SelectionVector {
    const matchingSelection = executeAny(subject, children, selection);
    const invertedSelection = invertSelectionVector(matchingSelection, subject.numFeatures);
    return restrict(selection, invertedSelection);
}

/** Evaluates a normalized filter on the subject, restricted to `selection` if given. */
export function executeSubjectNode(
    subject: FilterSubject,
    node: NormalizedFilter,
    selection: SelectionVector | undefined,
): SelectionVector {
    if (node.kind === "constant") {
        return restrict(selection, constantSelection(node.value, subject.numFeatures));
    }
    if (node.kind === "leaf") {
        return executeLeaf(subject, node, selection);
    }
    if (node.kind === "type-check") {
        return executeTypeCheck(subject, node, selection);
    }
    switch (node.operator) {
        case "all":
            return executeAll(subject, node.children, selection);
        case "any":
            return executeAny(subject, node.children, selection);
        case "none":
            return executeNone(subject, node.children, selection);
    }
}

/** Evaluates a normalized filter on the table, restricted to `selection` if given. */
export function executeNode(
    table: FeatureTable,
    node: NormalizedFilter,
    selection: SelectionVector | undefined,
): SelectionVector {
    return executeSubjectNode(featureTableSubject(table), node, selection);
}
