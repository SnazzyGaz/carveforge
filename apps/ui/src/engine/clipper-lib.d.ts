// Minimal typings for clipper-lib 6.4.2 (Angus Johnson's Clipper, JavaScript port; Boost Software License).
declare module 'clipper-lib' {
  export interface IntPoint {
    X: number;
    Y: number;
  }
  export type Path = IntPoint[];
  export type Paths = Path[];
  const ClipperLib: {
    Clipper: {
      new (initOptions?: number): {
        AddPath(path: Path, polyType: number, closed: boolean): boolean;
        AddPaths(paths: Paths, polyType: number, closed: boolean): boolean;
        Execute(clipType: number, solution: Paths | unknown, subjFillType?: number, clipFillType?: number): boolean;
      };
      Area(path: Path): number;
      Orientation(path: Path): boolean;
      PointInPolygon(pt: IntPoint, path: Path): number;
      CleanPolygons(paths: Paths, distance?: number): Paths;
      SimplifyPolygons(paths: Paths, fillType?: number): Paths;
      PolyTreeToPaths(tree: unknown): Paths;
      OpenPathsFromPolyTree(tree: unknown): Paths;
    };
    ClipperOffset: new (miterLimit?: number, arcTolerance?: number) => {
      AddPaths(paths: Paths, joinType: number, endType: number): void;
      Execute(solution: Paths, delta: number): void;
    };
    PolyTree: new () => unknown;
    ClipType: { ctIntersection: number; ctUnion: number; ctDifference: number; ctXor: number };
    PolyType: { ptSubject: number; ptClip: number };
    PolyFillType: { pftEvenOdd: number; pftNonZero: number; pftPositive: number; pftNegative: number };
    JoinType: { jtSquare: number; jtRound: number; jtMiter: number };
    EndType: { etOpenSquare: number; etOpenRound: number; etOpenButt: number; etClosedLine: number; etClosedPolygon: number };
  };
  export default ClipperLib;
}
