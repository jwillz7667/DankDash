/**
 * GeoJSON parse helpers reject malformed PostGIS payloads with a typed
 * RepositoryError (audit L-24), never a built-in TypeError.
 */
import { RepositoryError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { parsePoint, parsePolygon } from '../src/schema/geo.js';

describe('geo parse helpers', () => {
  it('parses a well-formed point and polygon', () => {
    expect(parsePoint('{"type":"Point","coordinates":[-93.2,44.9]}')).toEqual({
      type: 'Point',
      coordinates: [-93.2, 44.9],
    });
    expect(parsePolygon('{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}')).toEqual({
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    });
  });

  it.each([
    ['point of the wrong type', () => parsePoint('{"type":"Polygon","coordinates":[]}')],
    ['polygon of the wrong type', () => parsePolygon('{"type":"Point","coordinates":[0,0]}')],
    ['polygon with a non-array ring', () => parsePolygon('{"type":"Polygon","coordinates":[1]}')],
    [
      'polygon with a bad coordinate',
      () => parsePolygon('{"type":"Polygon","coordinates":[[[0,"x"]]]}'),
    ],
  ])('rejects a %s with RepositoryError', (_label, parse) => {
    expect(parse).toThrow(RepositoryError);
  });
});
