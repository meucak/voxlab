# VOXLAB — Vokal Akustik & Teknik Laboratuvarı

Sıfır harici bağımlılıklı, %100 istemci tarafı (Web Worker DSP) çalışan web tabanlı vokal analiz ve koçluk laboratuvarı.

## Özellikler

- **Ham Mikrofon Kaydı:** `echoCancellation`, `noiseSuppression` ve `autoGainControl` kapalı (`AudioWorklet` ham PCM Float32 yakalama, Opus sıkıştırmasız). Canlı osiloskop ve clipping uyarısı.
- **Ses Dosyası Yükleme & Test Sinyali:** WAV, MP3, OGG, FLAC, M4A, WEBM yükleme (sürükle-bırak dahil) + 5 sentetik doğrulama sinyali (`Göğüs`, `Kafa`, `Subharmonik/Fry`, `False Cord`, `Vibrato`).
- **Media Player & Bölge Seçimi:** Oynat/Duraklat/Durdur, hız (`0.5×–1.5×`), döngü, fareyle sürükleyerek aralık seçme/kenardan boyutlandırma **veya manuel başlangıç/bitiş saniyesi girişi**, işaretli aralık kaydetme (`Referans`, `Test`, `Göğüs Çapası`, `Kafa Çapası`).
- **Akustik DSP Motoru (Web Worker):**
  - FFT hızlandırmalı YIN perde (f0) takibi + oktav-sıçrama yumuşatma + cent sapması + vibrato hızı/derinliği
  - **Formant düzeltmeli `H1*−H2*`** (analitik Iseli–Alwan F1 düzeltmesi), `H1−A3`, spektral eğim, Singer's Formant/Twang (`2.5–3.5 kHz`)
  - **Subharmonik (SHR) + çeyrek-harmonik tarak kontrastı** ve oktav-kilitli çift/tek harmonik kontrolü (`f₀/2` tespiti)
  - **HNR**, **CPP** (Cepstral Peak Prominence), **Jitter/Shimmer**, 4-bant **aperiyodiklik (D4C)** ve **40–160 Hz AM modülasyon** (false cord göstergesi)
  - Kişisel kalibrasyon (`localStorage`) + iki bölge karşılaştırma / **vokal yorgunluk radarı** (`ΔHNR`, `ΔCPP`, `ΔJitter`, `ΔShimmer`)
  - Kayıpsız 16-bit PCM `.wav` ve `.json` rapor dışa aktarma
- **Arayüz:** `S25 Piyano` mat stüdyo donanım teması (piyano tuşu yok — sadece sıcak kehribar LED `#E59A24` + bordo keçe ayırıcı `#7D2222`, `A−/A+` ölçekleme ve zoom-güvenli `rem` yerleşimi, `tabular-nums`, boşta %0 CPU/GPU on-demand Canvas 2D).

## Canlı Web (GitHub Pages)

https://meucak.github.io/voxlab/

HTTPS üzerinden çalıştığı için mikrofon kaydı (ham PCM, `AEC/NS/AGC` kapalı) doğrudan her cihazda çalışır.

## Yerel Kurulum (Opsiyonel Docker)

```bash
docker compose up -d --build
```

Tarayıcıda aç: `http://localhost:8101`

## Testler

```bash
docker run --rm -v "$(pwd):/app" -w /app node:22-alpine node --test tests/dsp.test.mjs
```

## Kısayollar

`Space` Oynat/Duraklat · `R` Kayıt · `L` Döngü · `[` / `]` Aralık Baş/Bit · `Esc` Seçimi Temizle · `+`/`−` veya Tekerlek: Zoom
