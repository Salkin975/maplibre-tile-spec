import type { FilterSpecification } from "@maplibre/maplibre-gl-style-spec";
import type { MltColumnLayer, MltNamedColumn } from "../../../columns/columnTypes";
import type { SelectionVector } from "../../../vector/filter/selectionVector";
import { scanSelection } from "../../../vector/filter/selectionVectorUtils";
import type { SINGLE_PART_GEOMETRY_TYPE } from "../../../vector/geometry/geometryType";
import { executeSubjectNode, typeNameOf, type ColumnTarget, type FilterSubject } from "../execution/filterExecution";
import { getNormalizedFilter } from "../filterCache";
import type { NormalizedFilter } from "../normalizedFilter";
import { columnTypeName, resolveColumnExecutor } from "./columnKernel";

/** The feature ids as a column, so the same kernels as for the properties run on them. */
function idColumn(layer: MltColumnLayer): MltNamedColumn | undefined {
    const ids = layer.ids;
    if (!ids) return undefined;
    if (ids.values instanceof Float64Array) {
        return { name: "$id", type: "f64", values: ids.values, ...(ids.present && { present: ids.present }) };
    }
    return { name: "$id", type: "u64", values: ids.values, ...(ids.present && { present: ids.present }) };
}

function findColumn(layer: MltColumnLayer, target: ColumnTarget): MltNamedColumn | undefined {
    if (target.kind === "id") return idColumn(layer);
    // Like the lazy property lookup, the last column of a name wins
    for (let index = layer.properties.length - 1; index >= 0; index--) {
        if (layer.properties[index].name === target.name) return layer.properties[index];
    }
    return undefined;
}

/** Selects the features of a single-part geometry type, the multi-part type is the single one plus three. */
function selectGeometryType(types: Uint8Array, singleType: SINGLE_PART_GEOMETRY_TYPE): SelectionVector {
    const multiType = singleType + 3;
    return scanSelection(types.length, (index) => types[index] === singleType || types[index] === multiType);
}

function columnSubject(layer: MltColumnLayer): FilterSubject {
    return {
        numFeatures: layer.featureCount,
        geometryFilter() {
            const types = layer.geometry.types;
            return (type) => selectGeometryType(types, type);
        },
        resolveLeaf(target, operator, values) {
            const column = findColumn(layer, target);
            return column ? resolveColumnExecutor(column, layer.featureCount, operator, values) : undefined;
        },
        typeNameReader(target) {
            const column = findColumn(layer, target);
            if (!column) return undefined;
            const typeName = columnTypeName(column);
            const present = column.present;
            if (!present) return () => typeName;
            return (index) => (((present[index >> 3] >> (index & 7)) & 1) === 1 ? typeName : typeNameOf(null));
        },
    };
}

function collectPropertyNames(node: NormalizedFilter, names: Set<string>): void {
    if (node.kind === "compound") {
        for (const child of node.children) collectPropertyNames(child, names);
    } else if (node.kind !== "constant" && node.target.kind === "property") {
        names.add(node.target.name);
    }
}

/**
 * The names of the properties a style filter reads, `undefined` if the filter is not supported. Lets a caller
 * decode only these columns for {@link filterColumns}.
 */
export function filterPropertyNames(filter: FilterSpecification | undefined, zoom: number): string[] | undefined {
    const normalized = getNormalizedFilter(filter, zoom);
    if (!normalized) return undefined;
    const names = new Set<string>();
    collectPropertyNames(normalized, names);
    return [...names];
}

/**
 * Evaluates a style filter on the columns of one layer of the column contract. Returns the selection of matching
 * features, or `undefined` if the filter is not supported, then the caller evaluates the whole layer itself.
 */
export function filterColumns(
    layer: MltColumnLayer,
    filter: FilterSpecification | undefined,
    zoom: number,
): SelectionVector | undefined {
    const normalized = getNormalizedFilter(filter, zoom);
    if (!normalized) return undefined;
    return executeSubjectNode(columnSubject(layer), normalized, undefined);
}
