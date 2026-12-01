import decodeTile, { scanLayerBlocks } from "../mltDecoder";
import type FeatureTable from "../vector/featureTable";
import type Vector from "../vector/vector";
import type { IdVector } from "../vector/idVector";
import { BooleanFlatVector } from "../vector/flat/booleanFlatVector";
import { DoubleFlatVector } from "../vector/flat/doubleFlatVector";
import { FloatFlatVector } from "../vector/flat/floatFlatVector";
import { Int32FlatVector } from "../vector/flat/int32FlatVector";
import { Int64FlatVector } from "../vector/flat/int64FlatVector";
import { StringFlatVector } from "../vector/flat/stringFlatVector";
import { Int32ConstVector } from "../vector/constant/int32ConstVector";
import { Int64ConstVector } from "../vector/constant/int64ConstVector";
import { Int32SequenceVector } from "../vector/sequence/int32SequenceVector";
import { Int64SequenceVector } from "../vector/sequence/int64SequenceVector";
import { StringDictionaryVector } from "../vector/dictionary/stringDictionaryVector";
import { StringFsstDictionaryVector } from "../vector/fsst-dictionary/stringFsstDictionaryVector";
import { GeometryVector } from "../vector/geometry/geometryVector";
import type { GpuVector } from "../vector/geometry/gpuVector";
import { GEOMETRY_TYPE } from "../vector/geometry/geometryType";
import { VertexBufferType } from "../vector/geometry/vertexBufferType";
import { decodeZOrderCurve } from "../vector/geometry/zOrderCurve";
import type { TopologyVector } from "../vector/geometry/topologyVector";
import type {
    DecodeTileColumnsOptions,
    MltColumn,
    MltColumnLayer,
    MltColumnTile,
    MltGeometryColumns,
    MltNamedColumn,
} from "./columnTypes";

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Decodes the layers of a tile into the column contract, see {@link MltColumnTile}. */
export function decodeTileColumns(data: Uint8Array, options: DecodeTileColumnsOptions = {}): MltColumnTile {
    const layerNames = options.layers;
    const tables =
        layerNames === undefined
            ? decodeTile(data)
            : scanLayerBlocks(data)
                  .filter((block) => layerNames.includes(block.name))
                  .flatMap((block) => decodeTile(block.bytes));
    return { layers: tables.map((table) => layerColumns(table, options)) };
}

/**
 * Builds the column contract of one already decoded layer, for callers that hold the table anyway.
 *
 * With `lazyGeometry` the geometry types are read at once, but the topology and vertices only when first read.
 */
export function layerColumns(
    table: FeatureTable,
    options: DecodeTileColumnsOptions = {},
    { lazyGeometry = false }: { lazyGeometry?: boolean } = {},
): MltColumnLayer {
    const geometry = table.geometryVector;
    if (!geometry) throw new Error(`Layer "${table.name}" has no geometry column`);

    const idVector = table.idVector;
    const layer = {
        name: table.name,
        extent: table.extent,
        version: 1 as const,
        featureCount: table.numFeatures,
        geometry: lazyGeometry ? lazyGeometryColumns(geometry) : geometryColumns(geometry),
        properties: propertyColumns(table, options),
    };
    return idVector ? { ...layer, ids: idColumn(idVector) } : layer;
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

function propertyColumns(table: FeatureTable, options: DecodeTileColumnsOptions): MltNamedColumn[] {
    const stringCodes = options.stringCodes ?? false;
    let vectors: Vector[];
    if (options.properties === undefined) {
        vectors = table.propertyVectors;
    } else {
        vectors = [];
        for (const name of new Set(options.properties)) {
            const vector = table.getPropertyVector(name);
            if (vector) vectors.push(vector);
        }
    }

    const columns: MltNamedColumn[] = [];
    for (const vector of vectors) {
        const column = propertyColumn(vector, stringCodes);
        if (column) columns.push(column);
    }
    return columns;
}

/** The bits of the rows that have a value, `undefined` when every row has one. */
function presentBits(vector: Vector): { present: Uint8Array } | undefined {
    const nullability = vector.nullability;
    return nullability ? { present: nullability.getBuffer() } : undefined;
}

/** A column of any other kind than the ones below (a MAP column) is not passed on. */
function propertyColumn(vector: Vector, stringCodes: boolean): MltNamedColumn | undefined {
    const name = vector.name;
    const present = presentBits(vector);

    if (vector instanceof StringDictionaryVector || vector instanceof StringFsstDictionaryVector) {
        if (stringCodes) {
            const dictionary = new Array<string>(vector.dictionaryOffsets.length - 1);
            for (let code = 0; code < dictionary.length; code++) dictionary[code] = vector.getDictionaryValue(code);
            return { name, type: "string", codes: vector.indices, dictionary, ...present };
        }
        return { name, type: "string", values: stringValues(vector), ...present };
    }
    if (vector instanceof StringFlatVector) {
        return { name, type: "string", values: stringValues(vector), ...present };
    }
    if (vector instanceof BooleanFlatVector) {
        const values = new Uint8Array(vector.size);
        for (let i = 0; i < values.length; i++) values[i] = vector.getValue(i) ? 1 : 0;
        return { name, type: "bool", values, ...present };
    }
    if (vector instanceof FloatFlatVector) {
        return { name, type: "f32", values: vector.rawData, ...present };
    }
    if (vector instanceof DoubleFlatVector) {
        return { name, type: "f64", values: vector.rawData, ...present };
    }
    if (
        vector instanceof Int32FlatVector ||
        vector instanceof Int32ConstVector ||
        vector instanceof Int32SequenceVector
    ) {
        const isSigned = vector.rawData instanceof Int32Array;
        const values = vector instanceof Int32FlatVector ? vector.rawData : expandInt32(vector, isSigned);
        return isSigned
            ? { name, type: "i32", values: values as Int32Array, ...present }
            : { name, type: "u32", values: values as Uint32Array, ...present };
    }
    if (
        vector instanceof Int64FlatVector ||
        vector instanceof Int64ConstVector ||
        vector instanceof Int64SequenceVector
    ) {
        const isSigned = vector.rawData instanceof BigInt64Array;
        const raw = vector instanceof Int64FlatVector ? vector.rawData : expandInt64(vector, isSigned);
        return raw instanceof BigInt64Array
            ? { name, type: "i64", values: safeOrBigInt(raw), ...present }
            : { name, type: "u64", values: safeOrBigInt(raw), ...present };
    }
    return undefined;
}

function stringValues(vector: Vector<Uint8Array, string>): string[] {
    const values = new Array<string>(vector.size);
    for (let i = 0; i < values.length; i++) values[i] = vector.getValue(i) ?? "";
    return values;
}

function expandInt32(vector: Int32ConstVector | Int32SequenceVector, isSigned: boolean): Int32Array | Uint32Array {
    const values = isSigned ? new Int32Array(vector.size) : new Uint32Array(vector.size);
    for (let i = 0; i < values.length; i++) values[i] = vector.getValue(i) ?? 0;
    return values;
}

function expandInt64(
    vector: Int64ConstVector | Int64SequenceVector,
    isSigned: boolean,
): BigInt64Array | BigUint64Array {
    const values = isSigned ? new BigInt64Array(vector.size) : new BigUint64Array(vector.size);
    for (let i = 0; i < values.length; i++) values[i] = vector.getValue(i) ?? 0n;
    return values;
}

/**
 * The values as numbers when every one is a safe integer, as they are otherwise. A value that is not
 * safe cannot be held exactly as a number, so two such values could collide.
 */
function safeOrBigInt<T extends BigInt64Array | BigUint64Array>(values: T): Float64Array | T {
    for (let i = 0; i < values.length; i++) {
        const value = values[i];
        if (value > MAX_SAFE || value < -MAX_SAFE) return values;
    }
    const numbers = new Float64Array(values.length);
    for (let i = 0; i < values.length; i++) numbers[i] = Number(values[i]);
    return numbers;
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

function idColumn(vector: IdVector): MltColumn<Float64Array | BigUint64Array> {
    const present = presentBits(vector);

    if (vector instanceof DoubleFlatVector) return { values: vector.rawData, ...present };
    if (
        vector instanceof Int64FlatVector ||
        vector instanceof Int64ConstVector ||
        vector instanceof Int64SequenceVector
    ) {
        const isSigned = vector.rawData instanceof BigInt64Array;
        const raw = vector instanceof Int64FlatVector ? vector.rawData : expandInt64(vector, isSigned);
        const values = safeOrBigInt(raw);
        // An id is never negative, a signed one that is not safe is reinterpreted as unsigned
        return {
            values:
                values instanceof BigInt64Array
                    ? new BigUint64Array(values.buffer, values.byteOffset, values.length)
                    : values,
            ...present,
        };
    }

    const values = new Float64Array(vector.size);
    for (let i = 0; i < values.length; i++) values[i] = vector.getValue(i) ?? 0;
    return { values, ...present };
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

function asInt32(buffer: Int32Array | Uint32Array): Int32Array {
    return buffer instanceof Int32Array ? buffer : new Int32Array(buffer.buffer, buffer.byteOffset, buffer.length);
}

function topologyColumns(topology: TopologyVector | undefined): Partial<MltGeometryColumns> {
    if (!topology) return {};
    return {
        ...(topology.geometryOffsets && { geometryOffsets: topology.geometryOffsets }),
        ...(topology.partOffsets && { partOffsets: topology.partOffsets }),
        ...(topology.ringOffsets && { ringOffsets: topology.ringOffsets }),
    };
}

function geometryTypes(geometry: GeometryVector | GpuVector): Uint8Array {
    const types = new Uint8Array(geometry.numGeometries);
    for (let i = 0; i < types.length; i++) types[i] = geometry.geometryType(i);
    return types;
}

/**
 * Like {@link geometryColumns}, but the topology and vertices are only built when first read. For a caller that
 * filters on the columns and mostly needs the geometry types, not the vertices.
 */
function lazyGeometryColumns(geometry: GeometryVector | GpuVector): MltGeometryColumns {
    const types = geometryTypes(geometry);
    let columns: MltGeometryColumns | undefined;
    const resolve = () => (columns ??= geometryColumns(geometry, types));
    return {
        types,
        dimension: 2,
        get geometryOffsets() {
            return resolve().geometryOffsets;
        },
        get partOffsets() {
            return resolve().partOffsets;
        },
        get ringOffsets() {
            return resolve().ringOffsets;
        },
        get vertices() {
            return resolve().vertices;
        },
        get triangleOffsets() {
            return resolve().triangleOffsets;
        },
        get indexBuffer() {
            return resolve().indexBuffer;
        },
    };
}

function geometryColumns(geometry: GeometryVector | GpuVector, types = geometryTypes(geometry)): MltGeometryColumns {
    if (geometry instanceof GeometryVector) {
        return {
            types,
            dimension: 2,
            vertices: flatVertices(geometry),
            ...topologyColumns(geometry.topologyVector),
        };
    }

    // A pre-tessellated layer
    const topology = geometry.topologyVector;
    if (!topology?.partOffsets) {
        throw new Error("A pre-tessellated layer without outline topology is not supported");
    }
    return {
        types,
        dimension: 2,
        vertices: asInt32(geometry.vertexBuffer),
        ...topologyColumns(topology),
        triangleOffsets: geometry.triangleOffsets,
        indexBuffer: indicesFromLayerStart(types, topology, geometry.triangleOffsets, geometry.indexBuffer),
    };
}

/** The vertices as `x, y` pairs, with a vertex dictionary and Morton codes expanded. */
function flatVertices(geometry: GeometryVector): Int32Array {
    const { vertexBuffer, vertexOffsets, mortonSettings } = geometry;
    if (!vertexOffsets || vertexOffsets.length === 0) return asInt32(vertexBuffer);

    const vertices = new Int32Array(vertexOffsets.length * 2);
    if (geometry.vertexBufferType === VertexBufferType.MORTON && mortonSettings) {
        for (let i = 0; i < vertexOffsets.length; i++) {
            const vertex = decodeZOrderCurve(
                vertexBuffer[vertexOffsets[i]],
                mortonSettings.numBits,
                mortonSettings.coordinateShift,
            );
            vertices[2 * i] = vertex.x;
            vertices[2 * i + 1] = vertex.y;
        }
        return vertices;
    }
    for (let i = 0; i < vertexOffsets.length; i++) {
        const offset = vertexOffsets[i] * 2;
        vertices[2 * i] = vertexBuffer[offset];
        vertices[2 * i + 1] = vertexBuffer[offset + 1];
    }
    return vertices;
}

/** Item `i` of an offset level, or `i` itself when the layer has no such level. */
function at(level: Uint32Array | undefined, i: number): number {
    return level === undefined ? i : level[i];
}

/**
 * The triangle indices counted from the layer's first vertex. A v1 tile counts them from the first vertex of the
 * polygon feature they belong to.
 */
function indicesFromLayerStart(
    types: Uint8Array,
    topology: TopologyVector,
    triangleOffsets: Uint32Array,
    indexBuffer: Uint32Array,
): Uint32Array {
    const rebased = new Uint32Array(indexBuffer);
    let polygon = 0;
    for (let feature = 0; feature < types.length; feature++) {
        if (types[feature] !== GEOMETRY_TYPE.POLYGON && types[feature] !== GEOMETRY_TYPE.MULTIPOLYGON) continue;

        const firstVertex = at(topology.ringOffsets, at(topology.partOffsets, at(topology.geometryOffsets, feature)));
        const end = triangleOffsets[polygon + 1] * 3;
        for (let i = triangleOffsets[polygon] * 3; i < end; i++) rebased[i] += firstVertex;
        polygon++;
    }
    return rebased;
}
