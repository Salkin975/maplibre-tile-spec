import type { GEOMETRY_TYPE } from "../vector/geometry/geometryType";

/**
 * The column contract of the MLT decoders: a tile as typed arrays, one value per feature, no object per feature.
 * The shape follows `decodeTileColumns` of `@maplibre/mlt-wasm`, with these differences:
 *
 * - `i64`, `u64` and ids come as `Float64Array` when every value is a safe integer and as `BigInt64Array`/`BigUint64Array`
 *   only when a value is not, so no two ids collide. The type therefore depends on the data.
 * - A string column stored as a dictionary can come as codes, see {@link MltStringCodesColumn}.
 * - Only the v1 part: vertices are 2D and there are no m-values.
 */

/** The array each column type comes as, one value per feature. `bool` comes as `0`/`1`. */
interface MltColumnValuesByType {
    bool: Uint8Array;
    i8: Int8Array;
    u8: Uint8Array;
    i32: Int32Array;
    u32: Uint32Array;
    i64: Float64Array | BigInt64Array;
    u64: Float64Array | BigUint64Array;
    f32: Float32Array;
    f64: Float64Array;
    string: string[];
}

/** The type a property column was stored as. */
export type MltColumnType = keyof MltColumnValuesByType;

export type MltColumnValues = MltColumnValuesByType[MltColumnType];

/**
 * A slot whose feature has no value holds `0` or `""`; `present` says which slots those are.
 * `present` is one bit per feature, LSB-first, and is left out when every feature has a value.
 */
export interface MltColumn<V extends MltColumnValues = MltColumnValues> {
    readonly values: V;
    readonly present?: Uint8Array;
}

/** A property column, checking `type` narrows `values` to its array. */
export type MltValueColumn = {
    [T in MltColumnType]: MltColumn<MltColumnValuesByType[T]> & {
        readonly name: string;
        readonly type: T;
    };
}[MltColumnType];

/**
 * A string column that was stored as a dictionary, as one code per feature and the table of distinct values.
 * Only produced when `stringCodes` is asked for, and only for columns stored as a dictionary.
 * A slot whose feature has no value holds code `0`; `present` says which slots those are.
 */
export interface MltStringCodesColumn {
    readonly name: string;
    readonly type: "string";
    readonly codes: Uint32Array;
    readonly dictionary: readonly string[];
    readonly present?: Uint8Array;
}

export type MltNamedColumn = MltValueColumn | MltStringCodesColumn;

/**
 * A layer's geometry as decoded, 2D.
 *
 * Offset arrays are cumulative: entry `i` starts item `i` and entry `i + 1` ends it.
 * Each level indexes into the next, and the last one present indexes vertices.
 * Which levels exist depends on the geometry types of the layer, an array a layer does not need is left out.
 */
export interface MltGeometryColumns {
    /** The geometry type of each feature, which keeps the single vs multi distinction. */
    readonly types: Uint8Array;
    readonly dimension: 2;
    readonly geometryOffsets?: Uint32Array;
    readonly partOffsets?: Uint32Array;
    readonly ringOffsets?: Uint32Array;
    /** `x, y` per vertex in tile coordinates, interleaved. A polygon ring's closing vertex is not stored. */
    readonly vertices: Int32Array;
    /** Cumulative triangle counts per polygon feature, for a tessellated layer. */
    readonly triangleOffsets?: Uint32Array;
    /** Three vertex indices per triangle, counted from the layer's first vertex. */
    readonly indexBuffer?: Uint32Array;
}

export interface MltColumnLayer {
    readonly name: string;
    readonly extent: number;
    /** The wire version the layer was stored in. */
    readonly version: 1;
    readonly featureCount: number;
    readonly geometry: MltGeometryColumns;
    /** Left out when the layer has no id column. */
    readonly ids?: MltColumn<Float64Array | BigUint64Array>;
    /** In wire order, or in the order asked for when `properties` is given. */
    readonly properties: readonly MltNamedColumn[];
}

export interface MltColumnTile {
    /** In wire order; layer names need not be unique. */
    readonly layers: readonly MltColumnLayer[];
}

export interface DecodeTileColumnsOptions {
    /**
     * Decode only the layers with one of these names, every one that has it. The other layers are skipped
     * without being decoded. Every layer is decoded when left out.
     */
    readonly layers?: readonly string[];
    /** Decode only the property columns with one of these names. Every property is decoded when left out. */
    readonly properties?: readonly string[];
    /**
     * Return a string column that is stored as a dictionary as {@link MltStringCodesColumn}.
     * A string column that is not stored as a dictionary stays `string[]`.
     */
    readonly stringCodes?: boolean;
}

/** The geometry type of a feature, as `GEOMETRY_TYPE` numbers it. */
export type MltGeometryType = GEOMETRY_TYPE;
