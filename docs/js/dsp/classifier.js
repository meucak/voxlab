/**
 * Interpretable multi-feature acoustic classifier, calibration delta engine,
 * fatigue radar, and deterministic Turkish vocal coach generator.
 *
 * Design rule: Never pretend to be a black-box oracle. Always output calibrated
 * probabilities, exact evidence numbers, uncertainty flags, and vocal safety limits.
 */

function softmax(scores) {
  const keys = Object.keys(scores);
  let maxS = -Infinity;
  for (const k of keys) if (scores[k] > maxS) maxS = scores[k];
  let sum = 0;
  const exps = {};
  for (const k of keys) {
    const e = Math.exp(Math.max(-20, Math.min(20, scores[k] - maxS)));
    exps[k] = e;
    sum += e;
  }
  const out = {};
  for (const k of keys) out[k] = sum > 0 ? exps[k] / sum : 1 / keys.length;
  return out;
}

function topEntry(probs) {
  let bestK = "";
  let bestV = -1;
  for (const [k, v] of Object.entries(probs)) {
    if (v > bestV) {
      bestV = v;
      bestK = k;
    }
  }
  return { key: bestK, prob: bestV };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function classifyRegion(stats, calibration = null) {
  if (!stats || stats.duration < 0.06 || stats.rmsDb < -52) {
    return {
      valid: false,
      reason: "Sinyal çok kısa veya sessiz. En az 0.1 sn sesli bir aralık seç.",
      register: null,
      phonation: null,
      technique: null,
      evidence: [],
      tips: ["Kayıtta konuşma/şarkı içeren bir aralığı seçip tekrar analiz et."],
      warnings: [],
    };
  }

  const warnings = [];
  if (stats.clipRatio > 0.002) {
    warnings.push(
      `Kırpma (clipping) tespit edildi (%${(stats.clipRatio * 100).toFixed(2)}). Tavan yapan sinyal sahte subharmonik ve distortion üretir; mikrofon kazancını düşür.`
    );
  }
  if (stats.voicedFraction < 0.15 && stats.rmsDb > -35) {
    warnings.push(
      "Düzenli perde (voicing) oranı düşük. Bu durum gürültülü oda, nefes sesi veya yoğun extreme scream kaynaklı olabilir."
    );
  }

  const h1h2 = stats.h1h2Corr ?? stats.h1h2Raw ?? 2.0;
  const tilt = stats.spectralTilt ?? -10.0; // dB/oct
  const h1a3 = stats.h1a3 ?? 18.0;
  const hnr = stats.hnrDb ?? 10.0;
  const cpp = stats.cppDb ?? 8.0;
  const twang = stats.twangDb ?? -14.0;
  const presence = stats.presenceDb ?? -10.0;
  const shr = stats.shr ?? 0;
  const subContrast = stats.subContrastDb ?? 0;
  const ap = stats.aperiodicity ?? [0.5, 0.5, 0.5, 0.5];
  // Energy-weighted aperiodicity: ignore silent upper band (4-10 kHz) if it has negligible energy
  const airWeight = (stats.airRatioDb ?? -40) > -26 ? 1.0 : 0.15;
  const apMean = (ap[0] + ap[1] + ap[2] + ap[3] * airWeight) / (3 + airWeight);
  const lfMod = stats.lfModRatio ?? 0;
  const flatness = stats.flatness ?? 0.3;

  // Use personal calibration anchors if available
  const hasCalib =
    calibration &&
    typeof calibration.chestH1H2 === "number" &&
    typeof calibration.headH1H2 === "number" &&
    Math.abs(calibration.headH1H2 - calibration.chestH1H2) > 1.5;

  let h1h2Norm;
  if (hasCalib) {
    const mid = 0.5 * (calibration.chestH1H2 + calibration.headH1H2);
    const span = Math.max(3.0, Math.abs(calibration.headH1H2 - calibration.chestH1H2));
    h1h2Norm = clamp((h1h2 - mid) / (span * 0.5), -2.2, 2.2);
  } else {
    // Population prior for Iseli-Alwan corrected H1*-H2*:
    // ~0..+5 dB => chest/modal; +6..+9 dB => mix; >=+10 dB => head/falsetto
    h1h2Norm = clamp((h1h2 - 6.5) / 4.5, -2.2, 2.2);
  }

  // Register (M1 / Mix / M2) — meaningful primarily for clean/semi-clean pitched segments
  const chestScore =
    -1.25 * h1h2Norm +
    0.19 * (tilt + 13.5) + // flatter tilt (e.g. -8 dB/oct) => stronger upper harmonics (chest)
    -0.06 * (h1a3 - 26) +
    (stats.medianF0 && stats.medianF0 < 240 ? 0.5 : stats.medianF0 > 460 ? -0.55 : 0);

  const headScore =
    1.25 * h1h2Norm +
    -0.21 * (tilt + 13.5) + // steeper negative tilt (e.g. -22 dB/oct) => sine-like head/falsetto
    0.055 * (h1a3 - 26) +
    (stats.medianF0 && stats.medianF0 > 380 ? 0.45 : stats.medianF0 < 170 ? -0.45 : 0);

  const mixScore =
    0.55 -
    0.9 * Math.abs(h1h2Norm) +
    0.06 * clamp(twang + 18, -8, 10) +
    (stats.medianF0 && stats.medianF0 >= 240 && stats.medianF0 <= 520 ? 0.35 : -0.15);

  const regProbs = softmax({
    chest: chestScore,
    mix: mixScore,
    head: headScore,
  });
  const regTop = topEntry(regProbs);

  // Phonation (Breathy / Modal / Pressed)
  const breathyScore =
    0.65 * h1h2Norm +
    -0.15 * (hnr - 15) +
    -0.18 * (cpp - 10) +
    1.2 * (ap[2] - 0.35);

  const pressedScore =
    -0.75 * h1h2Norm +
    0.14 * (twang + 10) +
    0.1 * (tilt + 8) +
    -0.08 * (h1a3 - 16) +
    (stats.clipRatio > 0.001 ? 0.2 : 0);

  const modalScore =
    0.65 +
    0.12 * clamp(hnr - 12, -8, 12) +
    0.12 * clamp(cpp - 8, -5, 10) -
    0.45 * Math.abs(h1h2Norm);

  const phonProbs = softmax({
    breathy: breathyScore,
    modal: modalScore,
    pressed: pressedScore,
  });
  const phonTop = topEntry(phonProbs);

  // Extreme / Technique signature (Clean / Vocal Fry-Subharmonic / False Cord / Fry Scream)
  // Key insight: true tonal subharmonics have HIGH shr AND positive subContrastDb above quarter-harmonic troughs!
  const cleanScore =
    0.2 * (hnr - 10) +
    0.22 * (cpp - 7) -
    2.4 * Math.max(0, shr - 0.22) -
    2.6 * Math.max(0, apMean - 0.38) -
    1.8 * Math.max(0, flatness - 0.28) -
    1.4 * Math.max(0, lfMod - 0.28);

  const frySubScore =
    -0.35 +
    4.6 * Math.max(0, shr - 0.22) +
    0.45 * Math.max(0, subContrast - 3.0) +
    (stats.medianF0 && stats.medianF0 < 170 ? 0.55 : 0) -
    2.2 * Math.max(0, lfMod - 0.45) - // high chaotic AM rumble favors false cord over pure tonal subharmonic
    1.8 * Math.max(0, flatness - 0.22) +
    0.25 * (cpp > 3.5 ? 1 : -0.6);

  const falseCordScore =
    -0.5 +
    2.8 * Math.max(0, ap[0] - 0.25) +
    2.2 * Math.max(0, ap[1] - 0.3) +
    3.6 * Math.max(0, lfMod - 0.25) +
    -0.16 * (hnr - 8) +
    1.2 * Math.max(0, flatness - 0.025) +
    -0.06 * (presence + 18) +
    (stats.centroidHz < 1600 ? 0.55 : -0.45);

  const fryScreamScore =
    -0.65 +
    2.6 * Math.max(0, ap[2] - 0.42) +
    2.4 * Math.max(0, ap[3] - 0.45) * airWeight +
    0.18 * (presence + 10) + // bright 2-5 kHz band energy
    2.5 * Math.max(0, flatness - 0.2) +
    -0.15 * (hnr - 8) +
    (stats.centroidHz >= 1650 ? 0.8 : -0.5) +
    0.5 * Math.max(0, shr - 0.22);

  const techProbs = softmax({
    clean: cleanScore,
    frySubharmonic: frySubScore,
    falseCord: falseCordScore,
    fryScream: fryScreamScore,
  });
  const techTop = topEntry(techProbs);

  // Build transparent Turkish evidence
  const evidence = [];
  if (stats.h1h2Corr !== null) {
    evidence.push(
      `H1*−H2* = ${stats.h1h2Corr >= 0 ? "+" : ""}${stats.h1h2Corr.toFixed(1)} dB (${
        hasCalib ? "kişisel kalibre" : "varsayılan referans"
      }) — ${
        h1h2Norm < -0.5
          ? "kalın tel kapanması / göğüs eğilimi"
          : h1h2Norm > 0.5
          ? "ince/açık kenar / kafa veya nefesli eğilim"
          : "dengeli orta bölge / mix olasılığı"
      }.`
    );
  }
  if (stats.spectralTilt !== null) {
    evidence.push(
      `Spektral eğim = ${stats.spectralTilt.toFixed(1)} dB/okt (${
        stats.spectralTilt > -8 ? "parlak / üst harmonikler güçlü" : stats.spectralTilt < -14 ? "yumuşak / dik sönüm" : "orta eğim"
      }).`
    );
  }
  evidence.push(
    `HNR = ${hnr.toFixed(1)} dB, CPP = ${cpp.toFixed(1)} dB (${
      hnr >= 16 && cpp >= 9 ? "temiz periyodik ton" : hnr >= 8 ? "yarı-temiz / hafif nefesli veya pürüzlü" : "yoğun gürültü / distortion"
    }).`
  );
  if (shr > 0.25 || subContrast > 3) {
    evidence.push(
      `SHR (subharmonik oranı) = %${(shr * 100).toFixed(0)} (tarak kontrastı +${subContrast.toFixed(1)} dB) — harmonik aralarında periyot-ikileme (f₀/2) izi var.`
    );
  }
  if (lfMod > 0.25) {
    evidence.push(
      `Düşük frekans modülasyon (40–160 Hz) = %${(lfMod * 100).toFixed(0)} — false cord / yalancı tel titreşimi karakteri.`
    );
  }
  if (twang > -10) {
    evidence.push(
      `Singer's Formant / Twang (2.5–3.5 kHz) = ${twang >= 0 ? "+" : ""}${twang.toFixed(1)} dB — yüksek rezonans parlaklığı.`
    );
  }

  // Actionable coaching tips
  const tips = [];
  if (stats.pitchStdCents !== null && stats.pitchStdCents > 28 && !stats.vibrato?.present) {
    tips.push(
      `Nota sapması yüksek (±${stats.pitchStdCents.toFixed(0)} cent). Önce notayı yavaşça pipet veya dudak titretme (lip trill) ile sabitle.`
    );
  }
  if (stats.vibrato?.present) {
    tips.push(
      `Doğal vibrato algılandı: ${stats.vibrato.rateHz.toFixed(1)} Hz / ±${stats.vibrato.extentCents.toFixed(0)} cent (ideal aralık ~4.5–6.5 Hz).`
    );
  }

  if (techTop.key === "falseCord" || techTop.key === "fryScream") {
    tips.push(
      "Extreme teknik izi algılandı. Mikrofon gırtlak içi sıkışmayı doğrudan göremez — acı, yanma, gıdıklanma veya öksürük olursa ANINDA dur."
    );
    tips.push(
      "Çalışmadan 5 dk sonra hafif ve temiz bir 'a' kaydedip 'Test (Sonra)' olarak işaretle; HNR/CPP düşüşü yorgunluğu gösterir."
    );
  } else if (techTop.key === "frySubharmonic") {
    tips.push(
      "Subharmonik / vocal fry yapısı baskın. Rahat hava akışını koru ve çene/dil kökünü serbest bırak."
    );
  } else {
    if (phonTop.key === "breathy") {
      tips.push("Nefes kaçağı yüksek. Daha net kapanma için kısa 'nay' veya 'gug' egzersizlerini düşük volümde dene.");
    } else if (phonTop.key === "pressed") {
      tips.push("Sıkılmış (pressed) eğilim var. Volümü düşür, boğaz yerine nefes desteğine yaslan ve yumuşak iç çekişle sıfırla.");
    } else {
      tips.push("Temiz ve dengeli fonasyon! Bu aralığı 'Referans (Önce)' olarak işaretleyip yorgunluk kıyaslamasında kullanabilirsin.");
    }
  }

  if (!hasCalib) {
    tips.push(
      "Doğruluk artışı için: rahat bir Göğüs 'a' seçip 'Göğüs Çapası', yumuşak bir Kafa/Falsetto 'a' seçip 'Kafa Çapası' olarak kaydet."
    );
  }

  const extremeActive = techTop.key !== "clean" && techTop.prob > 0.35;

  return {
    valid: true,
    calibrated: Boolean(hasCalib),
    extremeActive,
    register: {
      probs: regProbs,
      dominant: regTop.key,
      confidence: regTop.prob,
    },
    phonation: {
      probs: phonProbs,
      dominant: phonTop.key,
      confidence: phonTop.prob,
    },
    technique: {
      probs: techProbs,
      dominant: techTop.key,
      confidence: techTop.prob,
    },
    evidence,
    tips,
    warnings,
  };
}

/**
 * Compare two analyzed regions (baseline A vs current B).
 * Used for both fatigue radar (Before vs After clean 'a') and chest vs head comparison.
 */
export function compareRegions(base, curr) {
  const delta = (a, b) => (a !== null && b !== null && Number.isFinite(a) && Number.isFinite(b) ? b - a : null);

  const dHnr = delta(base.hnrDb, curr.hnrDb);
  const dCpp = delta(base.cppDb, curr.cppDb);
  const dJitter = delta(base.jitterPct, curr.jitterPct);
  const dShimmer = delta(base.shimmerPct, curr.shimmerPct);
  const dH1h2 = delta(base.h1h2Corr ?? base.h1h2Raw, curr.h1h2Corr ?? curr.h1h2Raw);
  const dShr = delta(base.shr, curr.shr);
  const dTwang = delta(base.twangDb, curr.twangDb);
  const dF0 = delta(base.medianF0, curr.medianF0);

  // Fatigue risk scoring (valid when comparing two relatively clean vowels)
  let riskPoints = 0;
  const flags = [];
  if (dHnr !== null && dHnr < -2.0) {
    riskPoints += dHnr < -4.0 ? 2 : 1;
    flags.push(`HNR ${dHnr.toFixed(1)} dB düştü (nefes kaçağı / ödem olasılığı)`);
  }
  if (dCpp !== null && dCpp < -1.2) {
    riskPoints += dCpp < -2.5 ? 2 : 1;
    flags.push(`CPP ${dCpp.toFixed(1)} dB düştü (ses periyodikliği zayıfladı)`);
  }
  if (dJitter !== null && dJitter > 0.45) {
    riskPoints += dJitter > 1.0 ? 2 : 1;
    flags.push(`Jitter +${dJitter.toFixed(2)}% yükseldi (frekans kararsızlığı)`);
  }
  if (dShimmer !== null && dShimmer > 1.5) {
    riskPoints += 1;
    flags.push(`Shimmer +${dShimmer.toFixed(2)}% yükseldi (genlik dalgalanması)`);
  }

  let riskLevel = "low";
  let verdict = "Belirgin bir vokal yorgunluk izi yok. Dengeli görünüyor.";
  if (riskPoints >= 3) {
    riskLevel = "high";
    verdict = "Yüksek yorgunluk / zorlanma riski! Hemen mola ver, su iç ve bugünlük sert teknikleri bırak.";
  } else if (riskPoints >= 1) {
    riskLevel = "moderate";
    verdict = "Hafif kalite düşüşü var. Volümü düşür, 5–10 dk dinlenip nazik SOVT (pipet/dudak titretme) yap.";
  }

  return {
    dHnr,
    dCpp,
    dJitter,
    dShimmer,
    dH1h2,
    dShr,
    dTwang,
    dF0,
    riskPoints,
    riskLevel,
    verdict,
    flags,
  };
}

export const LABELS_TR = {
  chest: "Göğüs (M1)",
  mix: "Mix",
  head: "Kafa / Falsetto (M2)",
  breathy: "Nefesli",
  modal: "Dengeli (Modal)",
  pressed: "Sıkılmış (Pressed)",
  clean: "Temiz",
  frySubharmonic: "Fry / Subharmonik",
  falseCord: "False Cord Eğilimi",
  fryScream: "Fry Scream Eğilimi",
};
