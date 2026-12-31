import test from "node:test";
import assert from "node:assert/strict";

import { generateSyntheticVoice } from "../docs/js/dsp/synth.js";
import { analyzeTrack, aggregateRegion } from "../docs/js/dsp/analyzer.js";
import { classifyRegion, compareRegions } from "../docs/js/dsp/classifier.js";
import { hzToNoteInfo } from "../docs/js/dsp/pitch.js";

const SR = 24000;

test("hzToNoteInfo accurately identifies concert A4 and cents", () => {
  const a4 = hzToNoteInfo(440);
  assert.equal(a4.name, "A4");
  assert.ok(Math.abs(a4.cents) < 0.01);

  const sharp = hzToNoteInfo(440 * Math.pow(2, 25 / 1200));
  assert.equal(sharp.name, "A4");
  assert.ok(Math.abs(sharp.cents - 25) < 0.2);
});

test("Chest voice (M1, A3 220 Hz) vs Head voice (M2, E4 330 Hz) harmonic separation", () => {
  const chestSig = generateSyntheticVoice("chest", 2.0, SR);
  const headSig = generateSyntheticVoice("head", 2.0, SR);

  const chestAnalysis = analyzeTrack(chestSig, SR);
  const headAnalysis = analyzeTrack(headSig, SR);

  const chestStats = aggregateRegion(chestAnalysis, chestSig, 0.2, 1.8);
  const headStats = aggregateRegion(headAnalysis, headSig, 0.2, 1.8);

  // Pitch accuracy (< 2% error)
  assert.ok(Math.abs(chestStats.medianF0 - 220) < 3, `chest f0=${chestStats.medianF0}`);
  assert.ok(Math.abs(headStats.medianF0 - 330) < 4, `head f0=${headStats.medianF0}`);

  // Spectral tilt & H1-H2 must clearly separate chest from head!
  assert.ok(
    chestStats.h1h2Corr < headStats.h1h2Corr,
    `Expected chest H1*-H2* (${chestStats.h1h2Corr}) < head (${headStats.h1h2Corr})`
  );
  assert.ok(
    chestStats.spectralTilt > headStats.spectralTilt,
    `Expected chest tilt (${chestStats.spectralTilt}) > head tilt (${headStats.spectralTilt})`
  );

  // Classifier should label chest dominant for chest and head dominant for head
  const cClass = classifyRegion(chestStats);
  const hClass = classifyRegion(headStats);
  assert.equal(cClass.valid, true);
  assert.equal(hClass.valid, true);
  assert.equal(cClass.register.dominant, "chest", `got ${JSON.stringify(cClass.register)}`);
  assert.equal(hClass.register.dominant, "head", `got ${JSON.stringify(hClass.register)}`);

  // Clean voices should be clean (high HNR)
  assert.ok(chestStats.hnrDb > 12, `chest HNR=${chestStats.hnrDb}`);
  assert.equal(cClass.technique.dominant, "clean", `got ${JSON.stringify(cClass.technique)}`);
});

test("Subharmonic / vocal fry signal triggers high SHR and comb contrast", () => {
  const chestSig = generateSyntheticVoice("chest", 2.0, SR);
  const subSig = generateSyntheticVoice("subharmonic", 2.0, SR);

  const chestStats = aggregateRegion(analyzeTrack(chestSig, SR), chestSig, 0.2, 1.8);
  const subStats = aggregateRegion(analyzeTrack(subSig, SR), subSig, 0.2, 1.8);

  assert.ok(
    subStats.shr > chestStats.shr + 0.15,
    `Expected sub SHR (${subStats.shr}) >> chest SHR (${chestStats.shr})`
  );
  const subClass = classifyRegion(subStats);
  assert.ok(
    subClass.technique.probs.frySubharmonic > subClass.technique.probs.clean ||
      subStats.shr > 0.35,
    `sub technique=${JSON.stringify(subClass.technique)} shr=${subStats.shr} contrast=${subStats.subContrastDb}`
  );
});

test("False cord emulation triggers low HNR and high LF modulation", () => {
  const fcSig = generateSyntheticVoice("falsecord", 2.0, SR);
  const chestSig = generateSyntheticVoice("chest", 2.0, SR);

  const fcStats = aggregateRegion(analyzeTrack(fcSig, SR), fcSig, 0.2, 1.8);
  const chestStats = aggregateRegion(analyzeTrack(chestSig, SR), chestSig, 0.2, 1.8);

  assert.ok(
    fcStats.lfModRatio > chestStats.lfModRatio + 0.1,
    `Expected falsecord LF mod (${fcStats.lfModRatio}) > chest (${chestStats.lfModRatio})`
  );
  assert.ok(
    fcStats.hnrDb < chestStats.hnrDb,
    `Expected falsecord HNR (${fcStats.hnrDb}) < chest (${chestStats.hnrDb})`
  );
});

test("Vibrato detector finds 5.4 Hz vibrato accurately", () => {
  const vibSig = generateSyntheticVoice("vibrato", 2.4, SR);
  const vibStats = aggregateRegion(analyzeTrack(vibSig, SR), vibSig, 0.2, 2.2);

  assert.equal(vibStats.vibrato.present, true, `vibrato=${JSON.stringify(vibStats.vibrato)}`);
  assert.ok(
    Math.abs(vibStats.vibrato.rateHz - 5.4) < 0.8,
    `rateHz=${vibStats.vibrato.rateHz}`
  );
  assert.ok(vibStats.vibrato.extentCents > 20, `extent=${vibStats.vibrato.extentCents}`);
});

test("Clipping guard catches saturated waveform and warns user", () => {
  const clipped = generateSyntheticVoice("chest", 1.2, SR);
  for (let i = 0; i < clipped.length; i++) {
    clipped[i] = Math.max(-1, Math.min(1, clipped[i] * 3.0));
  }
  const analysis = analyzeTrack(clipped, SR);
  const stats = aggregateRegion(analysis, clipped, 0.1, 1.1);
  assert.ok(stats.clipRatio > 0.05, `clipRatio=${stats.clipRatio}`);
  const cls = classifyRegion(stats);
  assert.ok(
    cls.warnings.some((w) => w.toLowerCase().includes("clipping")),
    `warnings=${JSON.stringify(cls.warnings)}`
  );
});

test("Fatigue comparison detects HNR/CPP drop and raises high risk", () => {
  const base = {
    hnrDb: 21.0,
    cppDb: 13.5,
    jitterPct: 0.4,
    shimmerPct: 2.1,
    h1h2Corr: -1.0,
    shr: 0.06,
    twangDb: -12,
    medianF0: 220,
  };
  const fatigued = {
    hnrDb: 14.5,
    cppDb: 9.8,
    jitterPct: 1.7,
    shimmerPct: 4.5,
    h1h2Corr: 2.0,
    shr: 0.18,
    twangDb: -15,
    medianF0: 215,
  };
  const cmp = compareRegions(base, fatigued);
  assert.equal(cmp.riskLevel, "high");
  assert.ok(cmp.flags.length >= 3);
});

test("Silent/tiny selection returns valid=false safely", () => {
  const silent = new Float32Array(SR);
  const stats = aggregateRegion(analyzeTrack(silent, SR), silent, 0.1, 0.5);
  const cls = classifyRegion(stats);
  assert.equal(cls.valid, false);
});
