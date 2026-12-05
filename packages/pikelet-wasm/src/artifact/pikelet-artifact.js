'use strict';
// The sketch artifact layer (spec/SKETCH_PROFILE.md): the index profile a
// .pikelet's vector search runs on. Internal to the package (no export
// subpath); the engine entry points expose it as Pikelet.SketchArtifact and
// friends, and complete/builder re-exports what the CLI builds packs with.
//   pikelet-artifact-common.js  read budgets + range validation, range sources
//                               (NodeFileRangeSource), result heap, snapshot
//                               parsing (parseUint8Snapshot), SHA-256 helpers
//   pikelet-artifact-sketch.js  .pikelet-sketch reader (PikeletSketchArtifact),
//                               builders, and createSketchScanner
// The .pikelet-range profile was retired in 0.16 (archive/v0 at the v0.17.0 tag).

const { NodeFileRangeSource, parseUint8Snapshot } = require('./pikelet-artifact-common.js');
const {
    PikeletSketchArtifact, MAX_RECOMMENDED_RERANK, createSketchScanner,
    buildSketchArtifact, buildSketchArtifactBytes, buildSketchArtifactFile, exportSketchArtifact,
} = require('./pikelet-artifact-sketch.js');

module.exports = {
    PikeletSketchArtifact,
    MAX_RECOMMENDED_RERANK,
    createSketchScanner,
    NodeFileRangeSource,
    buildSketchArtifact,
    buildSketchArtifactBytes,
    buildSketchArtifactFile,
    exportSketchArtifact,
    parseUint8Snapshot,
};
