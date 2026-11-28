#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
make_f5_ref.py —— 从一段视频/音频裁出 F5 参考对（ref-<情绪>.wav + 同名 .txt）。

用法：
  python Tools/make_f5_ref.py <输入.mp4|wav> --out Models/tts/f5ref/ref-sad.wav [--min 5 --max 10]

做什么：
  1. ffmpeg 解出 24kHz 单声道（F5 参考标准），顺便 loudnorm 归一响度；
  2. 本机 faster-whisper（中文）转写带时间戳（Models/asr/whisper-small）；
  3. 挑 5~10 秒最合适的一段：优先整句；长句取中间 max 秒并向能量低谷对齐，避免砍到半个字；
  4. BGM 粗检（说话占空比启发式）：音乐会把占空比顶到 ~100%，会打警告；
  5. 输出 wav + 同名 .txt（txt = 裁出来的那段对应的文字，F5 要求文字对得上）。

依赖：ffmpeg、faster_whisper、numpy（用 .dsh\\venv 的 python 跑）。
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True,
                          encoding="utf-8", errors="replace")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("--out", required=True)
    ap.add_argument("--min", type=float, default=5.0)
    ap.add_argument("--max", type=float, default=10.0)
    ap.add_argument("--ffmpeg", default=os.environ.get("DSH_FFMPEG", "ffmpeg"))
    ap.add_argument("--asr-device", default=os.environ.get("DSH_ASR_DEVICE", "cpu"))
    ap.add_argument("--model-dir",
                    default=os.environ.get("DSH_ASR_DIR") or
                    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "Models", "asr"))
    ap.add_argument("--model", default="small")
    a = ap.parse_args()

    if not os.path.isfile(a.input):
        print(json.dumps({"ok": False, "error": "输入文件不存在：" + a.input}))
        return 2

    tmp = tempfile.mktemp(suffix=".wav")
    r = run([a.ffmpeg, "-y", "-i", a.input, "-vn", "-ac", "1", "-ar", "24000",
             "-af", "loudnorm=I=-20:TP=-1.5", tmp])
    if not os.path.isfile(tmp):
        print(json.dumps({"ok": False, "error": "ffmpeg 解音频失败：" + (r.stderr or "")[-200:]}))
        return 1

    # ---- ASR 带时间戳 ----
    from faster_whisper import WhisperModel
    model = WhisperModel(os.path.join(a.model_dir, "whisper-" + a.model),
                         device=a.asr_device, compute_type="int8")
    segments, info = model.transcribe(tmp, language="zh", word_timestamps=True, vad_filter=True)
    segs = list(segments)
    if not segs:
        print(json.dumps({"ok": False, "error": "没转写出任何话（可能是音乐/空音频）"}))
        return 1

    # ---- 能量 + BGM 占空比粗检 ----
    import numpy as np
    import wave
    with wave.open(tmp, "rb") as w:
        sr = w.getframerate()
        y = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    win = int(sr * 0.05)
    n = len(y) // win
    rms = np.sqrt(np.mean(y[: n * win].reshape(n, win) ** 2, axis=1))
    thr = max(np.percentile(rms, 60), np.percentile(rms, 10) * 3, 1e-3)
    duty = float(np.mean(rms > thr))          # 说话占空比：音乐几乎全程有能量
    bgm_warn = duty > 0.85

    # ---- 挑窗口：优先整句；长句取中间并向能量低谷对齐 ----
    def snap(start, end):
        """边界向 ±0.25s 内的能量低谷对齐，避免砍到半个字"""
        def low(t):
            i = int(t * sr / win)
            k = max(0, min(n - 1, i))
            lo = max(0, k - 5)
            hi = min(n - 1, k + 5)
            seg = rms[lo:hi + 1]
            idx = int(np.argmin(seg))
            return (lo + idx) * win / sr          # 注意：lo 是窗口下标，要乘 win/sr 才是秒
        return low(start), low(end)

    chosen = None  # (start, end, text)
    # ① 单句长度在 [min,max] 内 → 直接用
    for s in segs:
        d = s.end - s.start
        if a.min - 0.5 <= d <= a.max:
            chosen = (s.start, s.end, s.text.strip())
            break
    # ② 超长句 → 取中间 max 秒
    if chosen is None:
        s = max(segs, key=lambda x: x.end - x.start)
        d = s.end - s.start
        if d > a.max:
            mid = (s.start + s.end) / 2
            chosen = (mid - a.max / 2, mid + a.max / 2, s.text.strip())
        else:
            chosen = (s.start, s.end, s.text.strip())
    # ③ 都比 min 短 → 双向找相邻段拼起来（缺口 <=2s 才拼，避免把两句无关的话接在一起）
    if chosen and chosen[1] - chosen[0] < a.min:
        start, end, text = chosen
        while True:
            merged = False
            for s in segs:
                near = (0 <= s.start - end <= 2.0) or (0 <= start - s.end <= 2.0)
                span = max(end, s.end) - min(start, s.start)
                if near and span <= a.max:
                    start, end = min(start, s.start), max(end, s.end)
                    text = (text + s.text).strip()
                    merged = True
                    break
            if not merged or end - start >= a.min:
                break
        chosen = (start, end, text)

    start, end, text = chosen
    start, end = snap(max(0, start - 0.05), min(len(y) / sr, end + 0.08))
    if end - start < 1.5:
        print(json.dumps({"ok": False, "error": "挑出的窗口太短（%.1fs），音频可能不适合当参考" % (end - start)}))
        return 1

    # ---- 从原输入按精确时间裁出来（避免二次解码损失） ----
    os.makedirs(os.path.dirname(os.path.abspath(a.out)) or ".", exist_ok=True)
    r = run([a.ffmpeg, "-y", "-ss", "%.3f" % start, "-to", "%.3f" % end,
             "-i", a.input, "-vn", "-ac", "1", "-ar", "24000",
             "-af", "loudnorm=I=-20:TP=-1.5,afade=t=in:st=0:d=0.02,afade=t=out:st=%.3f:d=0.05" % (end - start - 0.05),
             a.out])
    if not os.path.isfile(a.out):
        print(json.dumps({"ok": False, "error": "裁剪失败：" + (r.stderr or "")[-200:]}))
        return 1

    txt = a.out.rsplit(".", 1)[0] + ".txt"
    with open(txt, "w", encoding="utf-8") as f:
        f.write(text + "\n")

    with wave.open(a.out, "rb") as w:
        real_dur = w.getnframes() / w.getframerate()

    print(json.dumps({
        "ok": True,
        "out": os.path.abspath(a.out),
        "text": text,
        "start": round(start, 2), "end": round(end, 2),
        "dur": round(end - start, 2),
        "outDur": round(real_dur, 2),
        "lang": str(info.language), "langProb": round(float(info.language_probability), 2),
        "bgmSuspect": bgm_warn,
        "dutyCycle": round(duty, 2),
        "allSegments": [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()}
                        for s in segs],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
