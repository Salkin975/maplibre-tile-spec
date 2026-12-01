import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import decodeTile from "../../../mltDecoder";
import { decodeTileColumns, layerColumns } from "../../../columns/decodeTileColumns";
import type { MltColumnLayer, MltNamedColumn } from "../../../columns/columnTypes";
import { FlatSelectionVector } from "../../../vector/filter/flatSelectionVector";
import type { SelectionVector } from "../../../vector/filter/selectionVector";
import { complementSelection } from "../../../vector/filter/selectionVectorUtils";
import { GEOMETRY_TYPE } from "../../../vector/geometry/geometryType";
import { columnFilter, type ColumnFilter, type ColumnTarget } from "./columnFilter";

const TILE_DIR = path.resolve(__dirname, "../../../../../test/expected/0x01");

function selected(selection: SelectionVector): number[] {
    return Array.from({ length: selection.limit }, (_, i) => selection.getIndex(i));
}

function bits(...values: number[]): Uint8Array {
    const present = new Uint8Array(Math.ceil(values.length / 8));
    values.forEach((value, i) => {
        if (value) present[i >> 3] |= 1 << (i & 7);
    });
    return present;
}

/** Three features: Point, Polygon, MultiLineString with the given columns. */
function layer(properties: MltNamedColumn[], ids?: MltColumnLayer["ids"]): MltColumnLayer {
    return {
        name: "layer",
        extent: 4096,
        version: 1,
        featureCount: 3,
        geometry: {
            types: new Uint8Array([GEOMETRY_TYPE.POINT, GEOMETRY_TYPE.POLYGON, GEOMETRY_TYPE.MULTILINESTRING]),
            dimension: 2,
            vertices: new Int32Array(0),
        },
        properties,
        ...(ids && { ids }),
    };
}

const property = (name: string): ColumnTarget => ({ kind: "property", name });
const ID: ColumnTarget = { kind: "id" };

describe("columnFilter", () => {
    test("compares number columns of every width, strictly typed", () => {
        const filter = columnFilter(
            layer([
                { name: "rank", type: "i32", values: new Int32Array([1, 5, 9]) },
                { name: "big", type: "i64", values: new Float64Array([10, 20, 30]) },
                { name: "unsafe", type: "u64", values: new BigUint64Array([1n, 2n ** 60n, 3n]) },
            ]),
        );
        expect(selected(filter.compare(property("rank"), "==", 5))).toEqual([1]);
        expect(selected(filter.compare(property("rank"), ">=", 5))).toEqual([1, 2]);
        expect(selected(filter.compare(property("rank"), "!=", 5))).toEqual([0, 2]);
        expect(selected(filter.compare(property("rank"), "==", "5"))).toEqual([]);
        expect(selected(filter.in(property("big"), [10, 30]))).toEqual([0, 2]);
        expect(selected(filter.compare(property("unsafe"), "<", 3))).toEqual([0]);
        expect(selected(filter.compare(property("unsafe"), ">", 1e15))).toEqual([1]);
    });

    test("compares floats at their precision, unsigned values above 2^31 and never orders NaN", () => {
        const filter = columnFilter(
            layer([
                { name: "f", type: "f32", values: new Float32Array([0.5, 1.5, 0.1]) },
                { name: "d", type: "f64", values: new Float64Array([1.5, Number.NaN, 3.5]) },
                { name: "big", type: "u32", values: new Uint32Array([1, 3000000000, 4000000000]) },
            ]),
        );
        expect(selected(filter.compare(property("f"), "==", 1.5))).toEqual([1]);
        // 0.1 is not representable in single precision, so it does not equal the double 0.1
        expect(selected(filter.compare(property("f"), "==", 0.1))).toEqual([]);
        expect(selected(filter.compare(property("d"), ">", 1))).toEqual([0, 2]);
        expect(selected(filter.compare(property("d"), "!=", 1.5))).toEqual([1, 2]);
        expect(selected(filter.compare(property("big"), ">", 2000000000))).toEqual([1, 2]);
    });

    test("narrows candidates by a nullable code column past the first byte of present bits", () => {
        const name = ["x", null, "y", "x", "x", null, "y", "x", null, "y", "x"];
        const filter = columnFilter({
            ...layer([
                {
                    name: "name",
                    type: "string",
                    codes: new Uint32Array(name.map((value) => (value === "y" ? 1 : 0))),
                    dictionary: ["x", "y"],
                    present: bits(...name.map((value) => (value === null ? 0 : 1))),
                },
            ]),
            featureCount: name.length,
        });
        const candidates = new FlatSelectionVector(new Uint32Array([0, 2, 3, 5, 6, 8, 9]));
        expect(selected(filter.compare(property("name"), "==", "x", candidates))).toEqual([0, 3]);
        expect(selected(filter.compare(property("name"), "!=", "x", candidates))).toEqual([2, 5, 6, 8, 9]);
        expect(selected(filter.in(property("name"), ["y"], candidates))).toEqual([2, 6, 9]);
    });

    test("reads booleans and plain strings", () => {
        const filter = columnFilter(
            layer([
                { name: "on", type: "bool", values: new Uint8Array([1, 0, 1]) },
                { name: "name", type: "string", values: ["a", "b", "c"] },
            ]),
        );
        expect(selected(filter.compare(property("on"), "==", true))).toEqual([0, 2]);
        expect(selected(filter.in(property("name"), ["a", "c"]))).toEqual([0, 2]);
        expect(selected(filter.compare(property("name"), "<", "c"))).toEqual([0, 1]);
    });

    test("matches a code column once per dictionary entry", () => {
        const filter = columnFilter(
            layer([
                {
                    name: "class",
                    type: "string",
                    codes: new Uint32Array([0, 1, 0]),
                    dictionary: ["road", "park"],
                    present: bits(1, 1, 0),
                },
            ]),
        );
        expect(selected(filter.compare(property("class"), "==", "road"))).toEqual([0]);
        expect(selected(filter.compare(property("class"), "!=", "road"))).toEqual([1, 2]);
        expect(selected(filter.in(property("class"), ["road", "park"]))).toEqual([0, 1]);
    });

    test("answers has and null matching from the present bitmap", () => {
        const filter = columnFilter(
            layer([{ name: "rank", type: "i32", values: new Int32Array([1, 0, 3]), present: bits(1, 0, 1) }]),
        );
        expect(selected(filter.has(property("rank")))).toEqual([0, 2]);
        expect(selected(filter.compare(property("rank"), "!=", 1))).toEqual([1, 2]);
        expect(selected(filter.in(property("rank"), [null]))).toEqual([1]);
    });

    test("selects geometry types, single and multi-part alike", () => {
        const filter = columnFilter(layer([]));
        expect(selected(filter.geometryType(["Polygon"]))).toEqual([1]);
        expect(selected(filter.geometryType(["LineString"]))).toEqual([2]);
        expect(selected(filter.geometryType(["Point", "Polygon"]))).toEqual([0, 1]);
        expect(selected(filter.geometryType(["Unknown"]))).toEqual([]);
    });

    test("filters on ids", () => {
        const filter = columnFilter(layer([], { values: new Float64Array([7, 8, 9]) }));
        expect(selected(filter.compare(ID, "==", 8))).toEqual([1]);
        expect(selected(filter.has(ID))).toEqual([0, 1, 2]);
        expect(selected(columnFilter(layer([])).has(ID))).toEqual([]);
        const unsafe = columnFilter(layer([], { values: new BigUint64Array([1n, 2n ** 60n, 3n]) }));
        expect(selected(unsafe.compare(ID, ">", 2))).toEqual([1, 2]);
    });

    test("treats a column the layer does not have as missing on every feature", () => {
        const filter = columnFilter(layer([]));
        expect(selected(filter.compare(property("missing"), "==", "x"))).toEqual([]);
        expect(selected(filter.compare(property("missing"), "!=", "x"))).toEqual([0, 1, 2]);
        expect(selected(filter.in(property("missing"), ["x", null]))).toEqual([0, 1, 2]);
        expect(selected(filter.has(property("missing")))).toEqual([]);
        expect(selected(filter.typeOf(property("missing"), "null"))).toEqual([0, 1, 2]);
    });

    test("names the type of each value as typeof does", () => {
        const filter = columnFilter(
            layer([
                { name: "name", type: "string", values: ["a", "", "c"], present: bits(1, 0, 1) },
                { name: "rank", type: "u8", values: new Uint8Array([1, 2, 3]) },
            ]),
        );
        expect(selected(filter.typeOf(property("name"), "string"))).toEqual([0, 2]);
        expect(selected(filter.typeOf(property("name"), "null"))).toEqual([1]);
        expect(selected(filter.typeOf(property("rank"), "number"))).toEqual([0, 1, 2]);
    });

    test("tests only the candidates and leaves them as they were", () => {
        const filter = columnFilter(layer([{ name: "rank", type: "i32", values: new Int32Array([1, 5, 9]) }]));
        const candidates = new FlatSelectionVector(new Uint32Array([1, 2]));

        expect(selected(filter.compare(property("rank"), ">", 1, candidates))).toEqual([1, 2]);
        expect(selected(filter.compare(property("rank"), "==", 9, candidates))).toEqual([2]);
        expect(selected(filter.geometryType(["Point"], candidates))).toEqual([]);
        expect(selected(filter.has(property("missing"), candidates))).toEqual([]);
        expect(selected(filter.compare(property("missing"), "!=", 1, candidates))).toEqual([1, 2]);
        expect(selected(candidates)).toEqual([1, 2]);
    });
});

describe("complementSelection", () => {
    test("selects every feature the selection leaves out", () => {
        expect(selected(complementSelection(new FlatSelectionVector(new Uint32Array([1])), 3))).toEqual([0, 2]);
    });

    test("stays within the candidates", () => {
        const candidates = new FlatSelectionVector(new Uint32Array([0, 2, 3]));
        const selection = new FlatSelectionVector(new Uint32Array([2]));
        expect(selected(complementSelection(selection, 5, candidates))).toEqual([0, 3]);
        expect(selected(candidates)).toEqual([0, 2, 3]);
    });
});

describe("columnFilter on real tiles", () => {
    const simple = readdirSync(path.join(TILE_DIR, "simple"))
        .filter((file) => file.endsWith(".mlt"))
        .map((file) => `simple/${file}`);
    const tiles = [
        ...simple,
        "omt/4_8_10.mlt",
        "omt/10_530_682.mlt",
        "omt/14_8299_10748.mlt",
        "amazon_here/5_16_10.mlt",
    ];

    /** A literal to compare against, taken from a value of the column. */
    function literal(value: unknown): string | number | boolean | undefined {
        if (typeof value === "bigint") return Number(value);
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
        return undefined;
    }

    /** Every method on the first columns of a layer, with operands taken from the decoded table. */
    function run(filter: ColumnFilter, table: ReturnType<typeof decodeTile>[number]): number[][] {
        const results: number[][] = [selected(filter.geometryType(["Polygon"])), selected(filter.has(ID))];
        for (const vector of table.propertyVectors.slice(0, 12)) {
            const target = property(vector.name);
            results.push(selected(filter.has(target)), selected(filter.typeOf(target, "string")));
            const samples = [0, Math.floor(vector.size / 2), vector.size - 1]
                .map((index) => literal(vector.getValue(index)))
                .filter((value, index, all) => value !== undefined && all.indexOf(value) === index);
            if (samples.length === 0) continue;
            const [first, second = first] = samples;
            results.push(
                selected(filter.compare(target, "==", first)),
                selected(filter.compare(target, "!=", first)),
                selected(filter.compare(target, ">", first)),
                selected(filter.compare(target, "<=", second)),
                selected(filter.in(target, [first, second])),
            );
        }
        return results;
    }

    test.each(tiles)("%s: codes, plain strings and the decoded table give the same selections", (name) => {
        const data = readFileSync(path.join(TILE_DIR, name));
        const plain = decodeTileColumns(data, { stringCodes: false }).layers;
        const codes = decodeTileColumns(data, { stringCodes: true }).layers;

        decodeTile(data).forEach((table, layerIndex) => {
            const expected = run(columnFilter(plain[layerIndex]), table);
            expect(run(columnFilter(codes[layerIndex]), table)).toEqual(expected);
            const fromTable = layerColumns(table, { stringCodes: true }, { lazyGeometry: true });
            expect(run(columnFilter(fromTable), table)).toEqual(expected);
        });
    });
});
