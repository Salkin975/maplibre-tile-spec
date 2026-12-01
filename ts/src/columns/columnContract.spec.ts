import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import decodeTile from "../mltDecoder";
import { encodeTile } from "../encoding/mltEncoder";
import { GEOMETRY_TYPE } from "../vector/geometry/geometryType";
import { GeometryVector } from "../vector/geometry/geometryVector";
import { decodeTileColumns, layerColumns } from "./decodeTileColumns";
import type { MltColumnLayer, MltColumnTile } from "./columnTypes";

const TILE_DIR = path.resolve(__dirname, "../../../test/expected/0x01");

function fixtureTiles(): { name: string; data: Uint8Array }[] {
    const simple = readdirSync(path.join(TILE_DIR, "simple"))
        .filter((file) => file.endsWith(".mlt"))
        .map((file) => `simple/${file}`);
    const others = ["omt/4_8_10.mlt", "omt/10_530_682.mlt", "omt/14_8299_10748.mlt", "amazon_here/5_16_10.mlt"];
    return [...simple, ...others].map((name) => ({ name, data: readFileSync(path.join(TILE_DIR, name)) }));
}

const TILES = fixtureTiles();

/** The invariants every layer of the column contract holds, whatever tile it comes from. */
function expectConsistentLayer(layer: MltColumnLayer): void {
    const count = layer.featureCount;
    const expectPresentBits = (present: Uint8Array | undefined) => {
        if (present) expect(present.length).toBeGreaterThanOrEqual(Math.ceil(count / 8));
    };

    expect(layer.version).toBe(1);
    expect(layer.geometry.dimension).toBe(2);
    expect(layer.geometry.types).toHaveLength(count);
    expect(layer.geometry.vertices.length % 2).toBe(0);

    if (layer.ids) {
        expect(layer.ids.values).toHaveLength(count);
        expectPresentBits(layer.ids.present);
    }

    for (const column of layer.properties) {
        if ("codes" in column) {
            expect(column.codes).toHaveLength(count);
            for (const code of column.codes) {
                if (code >= column.dictionary.length) throw new Error(`${column.name}: code ${code} out of range`);
            }
        } else {
            expect(column.values).toHaveLength(count);
        }
        expectPresentBits(column.present);
    }
}

/**
 * The vertices of the columns are the ones of the geometry vector, in feature order, without the point
 * that closes a ring (the vector adds it when it builds the coordinates, the wire does not hold it).
 */
function expectVerticesMatchVector(data: Uint8Array, tile: MltColumnTile): void {
    const tables = decodeTile(data);
    expect(tile.layers).toHaveLength(tables.length);

    tables.forEach((table, layerIndex) => {
        const geometryVector = table.geometryVector;
        if (!(geometryVector instanceof GeometryVector)) return;

        const { types, vertices } = tile.layers[layerIndex].geometry;
        const expected: number[] = [];
        geometryVector.getGeometries().forEach((rings, featureIndex) => {
            const isPolygon =
                types[featureIndex] === GEOMETRY_TYPE.POLYGON || types[featureIndex] === GEOMETRY_TYPE.MULTIPOLYGON;
            for (const ring of rings) {
                const end = isPolygon ? ring.length - 1 : ring.length;
                for (let i = 0; i < end; i++) expected.push(ring[i].x, ring[i].y);
            }
        });

        expect(vertices).toHaveLength(expected.length);
        for (let i = 0; i < expected.length; i++) {
            if (vertices[i] !== expected[i]) throw new Error(`layer ${table.name}: vertex ${i} differs`);
        }
    });
}

describe("decodeTileColumns contract", () => {
    for (const stringCodes of [false, true]) {
        describe(`stringCodes: ${stringCodes}`, () => {
            test.each(TILES)("$name holds the layer invariants", ({ data }) => {
                const tile = decodeTileColumns(data, { stringCodes });
                expect(tile.layers.length).toBeGreaterThan(0);
                tile.layers.forEach(expectConsistentLayer);
            });
        });
    }

    test.each(TILES)("$name has the vertices of the geometry vector", ({ data }) => {
        expectVerticesMatchVector(data, decodeTileColumns(data));
    });

    test("stringCodes only turns dictionary columns into codes", () => {
        const data = TILES.find((tile) => tile.name === "omt/14_8299_10748.mlt").data;
        const withCodes = decodeTileColumns(data, { stringCodes: true });
        const withoutCodes = decodeTileColumns(data);

        const columns = withCodes.layers.flatMap((layer) => layer.properties);
        expect(columns.some((column) => "codes" in column)).toBe(true);
        expect(withoutCodes.layers.flatMap((layer) => layer.properties).some((column) => "codes" in column)).toBe(
            false,
        );

        // Codes and dictionary say the same strings as the plain column
        withCodes.layers.forEach((layer, layerIndex) => {
            layer.properties.forEach((column, columnIndex) => {
                if (!("codes" in column)) return;
                const plain = withoutCodes.layers[layerIndex].properties[columnIndex];
                if (!("values" in plain) || plain.type !== "string") throw new Error(`${column.name} is not a string`);
                for (let i = 0; i < column.codes.length; i++) {
                    const hasValue = !column.present || ((column.present[i >> 3] >> (i & 7)) & 1) === 1;
                    if (hasValue && column.dictionary[column.codes[i]] !== plain.values[i]) {
                        throw new Error(`${column.name}: feature ${i} differs`);
                    }
                }
            });
        });
    });

    test("layers and properties restrict what is decoded", () => {
        const data = TILES.find((tile) => tile.name === "omt/4_8_10.mlt").data;
        const all = decodeTileColumns(data);
        const layerName = all.layers.find((layer) => layer.properties.length > 1).name;
        const propertyName = all.layers.find((layer) => layer.name === layerName).properties[0].name;

        const restricted = decodeTileColumns(data, { layers: [layerName], properties: [propertyName] });
        expect(restricted.layers.map((layer) => layer.name)).toEqual([layerName]);
        expect(restricted.layers[0].properties.map((column) => column.name)).toEqual([propertyName]);
        expect(restricted.layers[0].featureCount).toBe(
            all.layers.find((layer) => layer.name === layerName).featureCount,
        );
    });
});

describe("decodeTileColumns number and string columns", () => {
    const point = { type: "Point", coordinates: [1, 2] } as const;

    function decodeLayer(features: Parameters<typeof encodeTile>[0][number]["features"], propertyTypes = {}) {
        const data = encodeTile([{ name: "layer", features }], { propertyTypes });
        return decodeTileColumns(data, { stringCodes: true }).layers[0];
    }

    test("64-bit ids are numbers when every id is a safe integer", () => {
        const layer = decodeLayer([
            { id: 1, geometry: point },
            { id: 2n ** 40n, geometry: point },
        ]);
        expect(layer.ids?.values).toBeInstanceOf(Float64Array);
        expect(Array.from(layer.ids.values)).toEqual([1, 2 ** 40]);
    });

    test("64-bit ids stay BigUint64Array when one id is not a safe integer", () => {
        const layer = decodeLayer([
            { id: 1n, geometry: point },
            { id: 2n ** 60n + 1n, geometry: point },
        ]);
        expect(layer.ids?.values).toBeInstanceOf(BigUint64Array);
        expect(Array.from(layer.ids.values)).toEqual([1n, 2n ** 60n + 1n]);
    });

    test("64-bit properties follow the same safe-integer rule", () => {
        const safe = decodeLayer([{ geometry: point, properties: { big: 5n } }], { big: "int64" });
        const unsafe = decodeLayer([{ geometry: point, properties: { big: 2n ** 60n + 1n } }], { big: "int64" });
        expect(safe.properties[0]).toMatchObject({ name: "big", type: "i64" });
        expect(safe.properties[0]).toHaveProperty("values", new Float64Array([5]));
        expect(unsafe.properties[0]).toMatchObject({ name: "big", type: "i64" });
        expect(unsafe.properties[0]).toHaveProperty("values", new BigInt64Array([2n ** 60n + 1n]));
    });

    test("a plain string column stays string[] even with stringCodes", () => {
        const layer = decodeLayer([
            { geometry: point, properties: { name: "a" } },
            { geometry: point, properties: { name: "b" } },
        ]);
        expect(layer.properties[0]).toEqual({ name: "name", type: "string", values: ["a", "b"] });
    });

    test("a missing value clears its bit in present", () => {
        const layer = decodeLayer([
            { geometry: point, properties: { rank: 7 } },
            { geometry: point, properties: { rank: null } },
            { geometry: point, properties: { rank: 9 } },
        ]);
        const column = layer.properties[0];
        expect(column.present).toBeDefined();
        const bits = [0, 1, 2].map((i) => (column.present[i >> 3] >> (i & 7)) & 1);
        expect(bits).toEqual([1, 0, 1]);
    });
});

describe("layerColumns", () => {
    test.each(TILES)("$name: the lazy geometry says the same as the eager one", ({ data }) => {
        const eager = decodeTileColumns(data).layers;
        decodeTile(data).forEach((table, layerIndex) => {
            const lazy = layerColumns(table, {}, { lazyGeometry: true }).geometry;
            expect(lazy.types).toEqual(eager[layerIndex].geometry.types);
            expect(lazy.vertices).toEqual(eager[layerIndex].geometry.vertices);
            expect(lazy.partOffsets).toEqual(eager[layerIndex].geometry.partOffsets);
        });
    });
});
