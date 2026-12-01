import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { FilterSpecification } from "@maplibre/maplibre-gl-style-spec";
import decodeTile from "../../../mltDecoder";
import { decodeTileColumns, layerColumns } from "../../../columns/decodeTileColumns";
import type { MltColumnLayer, MltNamedColumn } from "../../../columns/columnTypes";
import type FeatureTable from "../../../vector/featureTable";
import type { SelectionVector } from "../../../vector/filter/selectionVector";
import { GEOMETRY_TYPE } from "../../../vector/geometry/geometryType";
import { filterFeatureTable } from "../execution/tableFilter";
import { filterColumns, filterPropertyNames } from "./filterColumns";

const TILE_DIR = path.resolve(__dirname, "../../../../../test/expected/0x01");

function selected(selection: SelectionVector | undefined): number[] | undefined {
    return selection ? Array.from(selection.selectionValues()) : undefined;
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

const on = (columns: MltColumnLayer, filter: unknown) =>
    selected(filterColumns(columns, filter as FilterSpecification, 0));

describe("filterColumns", () => {
    test("compares number columns of every width, strictly typed", () => {
        const columns = layer([
            { name: "rank", type: "i32", values: new Int32Array([1, 5, 9]) },
            { name: "big", type: "i64", values: new Float64Array([10, 20, 30]) },
            { name: "unsafe", type: "u64", values: new BigUint64Array([1n, 2n ** 60n, 3n]) },
        ]);
        expect(on(columns, ["==", "rank", 5])).toEqual([1]);
        expect(on(columns, [">=", "rank", 5])).toEqual([1, 2]);
        expect(on(columns, ["!=", "rank", 5])).toEqual([0, 2]);
        expect(on(columns, ["==", "rank", "5"])).toEqual([]);
        expect(on(columns, ["in", "big", 10, 30])).toEqual([0, 2]);
        expect(on(columns, ["<", "unsafe", 3])).toEqual([0]);
        expect(on(columns, [">", "unsafe", 1e15])).toEqual([1]);
    });

    test("reads booleans and plain strings", () => {
        const columns = layer([
            { name: "on", type: "bool", values: new Uint8Array([1, 0, 1]) },
            { name: "name", type: "string", values: ["a", "b", "c"] },
        ]);
        expect(on(columns, ["==", "on", true])).toEqual([0, 2]);
        expect(on(columns, ["!in", "name", "a", "c"])).toEqual([1]);
        expect(on(columns, ["<", "name", "c"])).toEqual([0, 1]);
    });

    test("matches a code column once per dictionary entry", () => {
        const columns = layer([
            {
                name: "class",
                type: "string",
                codes: new Uint32Array([0, 1, 0]),
                dictionary: ["road", "park"],
                present: bits(1, 1, 0),
            },
        ]);
        expect(on(columns, ["==", "class", "road"])).toEqual([0]);
        expect(on(columns, ["!=", "class", "road"])).toEqual([1, 2]);
        expect(on(columns, ["in", "class", "road", "park"])).toEqual([0, 1]);
    });

    test("answers has and null matching from the present bitmap", () => {
        const columns = layer([
            { name: "rank", type: "i32", values: new Int32Array([1, 0, 3]), present: bits(1, 0, 1) },
        ]);
        expect(on(columns, ["has", "rank"])).toEqual([0, 2]);
        expect(on(columns, ["!has", "rank"])).toEqual([1]);
        expect(on(columns, ["!=", "rank", 1])).toEqual([1, 2]);
    });

    test("selects geometry types, single and multi-part alike", () => {
        const columns = layer([]);
        expect(on(columns, ["==", "$type", "Polygon"])).toEqual([1]);
        expect(on(columns, ["==", "$type", "LineString"])).toEqual([2]);
        expect(on(columns, ["in", "$type", "Point", "Polygon"])).toEqual([0, 1]);
        expect(on(columns, ["!=", "$type", "Point"])).toEqual([1, 2]);
    });

    test("filters on ids", () => {
        const columns = layer([], { values: new Float64Array([7, 8, 9]) });
        expect(on(columns, ["==", "$id", 8])).toEqual([1]);
        expect(on(columns, ["has", "$id"])).toEqual([0, 1, 2]);
        expect(on(layer([]), ["has", "$id"])).toEqual([]);
        const unsafe = layer([], { values: new BigUint64Array([1n, 2n ** 60n, 3n]) });
        expect(on(unsafe, [">", "$id", 2])).toEqual([1, 2]);
    });

    test("combines with all, any, none and a missing column", () => {
        const columns = layer([
            { name: "rank", type: "i32", values: new Int32Array([1, 5, 9]) },
            { name: "name", type: "string", values: ["a", "b", "c"] },
        ]);
        expect(on(columns, ["all", [">", "rank", 1], ["==", "name", "c"]])).toEqual([2]);
        expect(on(columns, ["any", ["==", "rank", 1], ["==", "name", "c"]])).toEqual([0, 2]);
        expect(on(columns, ["none", ["==", "rank", 1], ["==", "name", "c"]])).toEqual([1]);
        expect(on(columns, ["==", "missing", "x"])).toEqual([]);
        expect(on(columns, ["!=", "missing", "x"])).toEqual([0, 1, 2]);
        expect(on(columns, ["==", ["typeof", ["get", "name"]], "string"])).toEqual([0, 1, 2]);
    });

    test("returns undefined for a filter that cannot be planned", () => {
        const columns = layer([{ name: "rank", type: "i32", values: new Int32Array([1, 5, 9]) }]);
        expect(on(columns, ["within", {}])).toBeUndefined();
        expect(on(columns, ["==", ["to-string", ["get", "rank"]], "5"])).toBeUndefined();
    });
});

describe("filterColumns parity with filterFeatureTable", () => {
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

    /** A literal the style spec filter can compare against, taken from a value of the column. */
    function literal(value: unknown): string | number | boolean | undefined {
        if (typeof value === "bigint") return Number(value);
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
        return undefined;
    }

    function filtersFor(table: FeatureTable): unknown[] {
        const filters: unknown[] = [
            ["==", "$type", "Polygon"],
            ["!=", "$type", "Point"],
            ["in", "$type", "Point", "LineString"],
            ["!in", "$type", "Polygon"],
            ["==", "no_such_property", "x"],
            ["!=", "no_such_property", "x"],
            ["has", "no_such_property"],
            ["!has", "no_such_property"],
            ["all", ["!=", "$type", "Point"], ["has", "no_such_property"]],
        ];

        const idVector = table.idVector;
        if (idVector) {
            const id = literal(idVector.getValue(0));
            filters.push(["has", "$id"], ["!has", "$id"]);
            if (id !== undefined) filters.push(["==", "$id", id], [">", "$id", id], ["!in", "$id", id]);
        }

        for (const vector of table.propertyVectors.slice(0, 12)) {
            const name = vector.name;
            const samples = [0, 1, Math.floor(vector.size / 2), vector.size - 1]
                .map((index) => literal(vector.getValue(index)))
                .filter((value, index, all) => value !== undefined && all.indexOf(value) === index);
            filters.push(
                ["has", name],
                ["!has", name],
                ["!", ["has", name]],
                ["==", ["typeof", ["get", name]], "string"],
            );
            if (samples.length === 0) continue;

            const [first, second = first] = samples;
            filters.push(
                ["==", name, first],
                ["!=", name, first],
                ["in", name, first, second],
                ["!in", name, first, second],
                [">", name, first],
                [">=", name, first],
                ["<", name, second],
                ["<=", name, second],
                ["all", ["has", name], ["!=", name, first]],
                ["any", ["==", name, first], ["==", name, second], ["==", "$type", "Point"]],
                ["none", ["==", name, first], ["==", "$type", "Polygon"]],
                ["match", ["get", name], [first, second], true, false],
                ["case", ["==", ["get", name], first], true, false],
            );
        }
        return filters;
    }

    for (const stringCodes of [false, true]) {
        test.each(tiles)(`%s, stringCodes ${stringCodes}`, (name) => {
            const data = readFileSync(path.join(TILE_DIR, name));
            const tables = decodeTile(data);
            const layers = decodeTileColumns(data, { stringCodes }).layers;

            tables.forEach((table, layerIndex) => {
                for (const filter of filtersFor(table)) {
                    const expected = selected(filterFeatureTable(table, filter as FilterSpecification, 10));
                    const actual = selected(filterColumns(layers[layerIndex], filter as FilterSpecification, 10));
                    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                        throw new Error(
                            `${name} layer ${table.name} filter ${JSON.stringify(filter)}: ` +
                                `columns ${JSON.stringify(actual)?.slice(0, 80)} != table ${JSON.stringify(expected)?.slice(0, 80)}`,
                        );
                    }
                }
            });
        });
    }

    test.each(tiles)("%s, columns of the decoded table restricted to the filter", (name) => {
        const data = readFileSync(path.join(TILE_DIR, name));
        const eager = decodeTileColumns(data, { stringCodes: true }).layers;

        decodeTile(data).forEach((table, layerIndex) => {
            for (const filter of filtersFor(table)) {
                const spec = filter as FilterSpecification;
                const properties = filterPropertyNames(spec, 10) ?? [];
                const layer = layerColumns(table, { properties, stringCodes: true }, { lazyGeometry: true });

                expect(selected(filterColumns(layer, spec, 10))).toEqual(selected(filterFeatureTable(table, spec, 10)));
            }
            // The lazy geometry says the same as the eager one
            const lazy = layerColumns(table, {}, { lazyGeometry: true }).geometry;
            expect(lazy.types).toEqual(eager[layerIndex].geometry.types);
            expect(lazy.vertices).toEqual(eager[layerIndex].geometry.vertices);
            expect(lazy.partOffsets).toEqual(eager[layerIndex].geometry.partOffsets);
        });
    });

    test("names the properties a filter reads", () => {
        const filter = ["all", ["==", "a", 1], ["any", ["has", "b"], ["==", "$type", "Point"]], ["==", "$id", 3]];
        expect(filterPropertyNames(filter as FilterSpecification, 0)?.sort()).toEqual(["a", "b"]);
        expect(filterPropertyNames(["within", {}] as unknown as FilterSpecification, 0)).toBeUndefined();
    });
});
