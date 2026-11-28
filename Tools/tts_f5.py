#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
F5-TTS 本地语音克隆（自定义音色）—— 替代「SAPI/Piper 念稿 + RVC 换音色」的旧链路。

为什么：RVC 只换音色，吐字/停顿/语气继承源 TTS，所以听起来「有点呆」。
F5-TTS 是零样本声音克隆：给 5~10 秒自定义音色原声 + 对应文字，就能用她的音色直接「说话」，
韵律/停顿是模型生成的，不再受 SAPI 机械节奏影响。

两种用法：
  1) 常驻 worker（Soul 正常走这个，模型只加载一次）：
       python Tools/tts_f5.py --serve --ref-audio ref.wav --ref-text-file ref.txt \
           --model-dir Models/tts/f5/F5TTS_v1_Base [--device cuda|cpu]
     stdin 一行一个 JSON：{"text":"...","out":"D:/.../x.wav"}
     stdout 一行一个 JSON：{"ok":true,"ms":1200,"dur":4.1}
  2) 单次：
       python Tools/tts_f5.py --text-file in.txt --out out.wav ...（参数同上）

依赖（不污染 rvc-venv）：f5 的 Python 包装在 Models/f5lib，用 PYTHONPATH 指向它，
torch 复用 rvc-venv 的 CUDA 版。模型在 Models/tts/f5/。
"""
import argparse
import io
import json
import os
import sys
import time

# ---- 让 f5lib 能被 import（调用方一般也会设 PYTHONPATH；这里兜底） ----
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
F5LIB = os.path.join(ROOT, "Models", "f5lib")
if os.path.isdir(F5LIB) and F5LIB not in sys.path:
    sys.path.insert(0, F5LIB)
# 语音模型请自行下载；如需镜像，由部署者自行设置 HF_ENDPOINT 环境变量。


def log(msg):
    sys.stderr.write("[f5] %s\n" % msg)
    sys.stderr.flush()


def load_engine(a):
    from f5_tts.api import F5TTS
    import torch

    # offload：模型常驻 CPU，每次合成前才搬上 GPU、合成完搬回。
    # 原因：8G 卡上 Ollama 常驻 5.6GB，F5 再常驻 1.2GB 就只剩几十 MB —— 聊天会 OOM。
    # 配合 speech.mjs 在合成前让 Ollama 卸模型、合成后预热回来，VRAM 才够用。
    device = a.device
    if a.offload:
        device = "cpu"
    if device == "cuda" and not torch.cuda.is_available():
        device = "cpu"
    t0 = time.time()
    eng = F5TTS(model="F5TTS_v1_Base",
                ckpt_file=os.path.join(a.model_dir, "model_1250000.safetensors"),
                vocab_file=os.path.join(a.model_dir, "vocab.txt"),
                device=device)
    ref_text = ""
    if a.ref_text_file and os.path.isfile(a.ref_text_file):
        ref_text = io.open(a.ref_text_file, encoding="utf-8").read().strip()
    elif a.ref_text:
        ref_text = a.ref_text.strip()
    log("就绪（加载 %.1fs，offload=%s，参考音频 %s，参考文字 %d 字）"
        % (time.time() - t0, bool(a.offload), os.path.basename(a.ref_audio), len(ref_text)))
    return eng, ref_text


def split_text(text, max_len=90):
    """按标点切成 <=max_len 的小段：F5 一次生成太长会失真/变慢。"""
    import re
    parts = re.split(r'(?<=[。！？；…!?;])', text)
    chunks, cur = [], ''
    for p in parts:
        p = p.strip()
        if not p:
            continue
        if len(cur) + len(p) <= max_len:
            cur += p
        else:
            if cur:
                chunks.append(cur)
            while len(p) > max_len:
                chunks.append(p[:max_len])
                p = p[max_len:]
            cur = p
    if cur:
        chunks.append(cur)
    return chunks or [text]


# ---------------- 情绪参考音频（2026-10-31 迭代 4）----------------
# F5 的语气/韵律**完全来自参考音频**：只用一条平静旁白当参考，任何情绪都会念成旁白味。
# 所以按情绪换参考对（开心的话用开心的原声参考、难过的话用难过的参考），模型不用重载，
# 每句只有参考预处理的几十毫秒开销。参考对来源：
#   1) --refs-json 指向的 JSON：{ "happy": {"audio":"...","text":"..."或"text_file":"..."}, ... }
#   2) 请求级直传 ref_audio/ref_text（speech.mjs 直接给绝对路径，最省事）
# 没命中的情绪 / 没配参考 → 用 --ref-audio 的默认参考（旧行为）。

def load_ref_map(a):
    """读 refs.json → {emotion_key: (audio_path, text)}。失败返回空 dict（不致命）。"""
    refs = {}
    if not a.refs_json or not os.path.isfile(a.refs_json):
        return refs
    try:
        data = json.load(io.open(a.refs_json, encoding="utf-8"))
        base = os.path.dirname(os.path.abspath(a.refs_json))
        for key, item in (data or {}).items():
            if not isinstance(item, dict):
                continue
            audio = item.get("audio") or item.get("audio_file")
            if not audio:
                continue
            audio = audio if os.path.isabs(audio) else os.path.join(base, audio)
            if not os.path.isfile(audio):
                log("refs.json：参考音频不存在，跳过 %s（%s）" % (key, audio))
                continue
            text = item.get("text")
            tf = item.get("text_file") or item.get("textFile")
            if text is None and tf:
                tf = tf if os.path.isabs(tf) else os.path.join(base, tf)
                try:
                    text = io.open(tf, encoding="utf-8").read().strip()
                except Exception:
                    text = ""
            refs[str(key).strip().lower()] = (audio, text or "")
    except Exception as e:
        log("refs.json 读取失败（忽略）：%s" % str(e)[:120])
    return refs


def postprocess(wav, sr):
    """压掉 F5 生成的过长内部停顿 + 裁首尾静音 + 峰值归一。
    2026-10-30 实测：F5 输出里 0.4~1.4 秒的句内停顿很常见，语音占比只有 58~74%，
    听起来就是「卡」。压到最多 0.30s、并给首尾 60ms 余量，语速连贯很多。
    2026-10-31 再修：静音阈值从 -35dB 放到 -28dB——实测 F5 的句内停顿只有
    -35.6dB（相对 95 分位），恰好卡在旧阈值外 → 0.86s 的停顿漏过压缩
    （使用者反馈「语音停顿有点问题」的真因之一）。"""
    import numpy as np
    m = np.asarray(wav, dtype=np.float32).reshape(-1)
    peak = float(np.abs(m).max()) if len(m) else 0.0
    if peak > 0:
        m = m / peak * 0.9
    win = max(1, int(sr * 0.01))
    n = len(m) // win
    if n < 3:
        return m
    rms = np.sqrt(np.mean(m[: n * win].reshape(n, win) ** 2, axis=1))
    ref = float(np.percentile(rms, 95)) or 1e-9
    # 2026-10-31 深夜回滚：阈值/上限恢复最初版本（-35dB、0.30s）。
    # 默认停顿参数下的音色更符合预期，改造停顿（-28dB/0.22s）那版被否。
    silent = (20 * np.log10(np.maximum(rms / ref, 1e-9))) < -35
    keep_max = max(1, int(0.30 * sr / win))
    pieces, i = [], 0
    while i < n:
        if silent[i]:
            j = i
            while j < n and silent[j]:
                j += 1
            pieces.append(m[i * win:min(j, i + keep_max) * win])
            i = j
        else:
            pieces.append(m[i * win:(i + 1) * win])
            i += 1
    out = np.concatenate(pieces) if pieces else m
    # 首尾处理（2026-10-30 再修）：
    #  · 开头留 80ms
    #  · 找到最后一个「明显有声」的 10ms 窗（阈值 2% 峰值；F5 的 -45dB 噪声底会把
    #    “有声”拖到文件末尾，导致以前留 60ms 的尾巴其实没留出来，听感是话没说完就断）
    #  · 之后补 250ms 静音 + 再补 80ms 零尾巴，并对音频本体做 120ms 余弦淡出
    win2 = max(1, int(sr * 0.01))
    n2 = len(out) // win2
    if n2 >= 3:
        r2 = np.sqrt(np.mean(out[: n2 * win2].reshape(n2, win2) ** 2, axis=1))
        peak2 = float(r2.max()) or 1e-9
        voiced = np.where(r2 >= max(peak2 * 0.02, 1e-4))[0]
        if len(voiced):
            start = max(0, voiced[0] * win2 - int(0.08 * sr))
            end = min(len(out), (voiced[-1] + 1) * win2 + int(0.25 * sr))
            out = out[start:end]
    # 音频本体淡出 120ms（余弦），再补 80ms 静音；播放器/转码在结尾就不会“啪”一下
    fade_out = min(len(out), max(1, int(sr * 0.12)))
    if fade_out:
        out[-fade_out:] *= np.cos(np.linspace(0, np.pi / 2, fade_out))
    fin = max(1, int(sr * 0.03))
    if len(out) > fin:
        out[:fin] *= np.linspace(0, 1, fin)
    out = np.concatenate([out, np.zeros(int(0.08 * sr), dtype=out.dtype)])
    return out


def apply_prosody_shift(wav, sr, pitch, formant):
    """音高 + 共振峰联动变调（迭代 11）。

    「夹」= formant>1（声道变小，共振峰整体上移）；「有力」= formant<1 + 降音高。
    做法：numpy 重采样（时长 ÷formant，F0 与共振峰 ×formant）→ Praat 单次 PSOLA
    同时把时长拉回、并补足剩余音高差（重采样已贡献 formant 那部分）。
    2026-10-31 踩坑：Praat 老版 "Change gender" 实测卡顿、formant<1 时音量被削到 40%
    （使用者听成「没声音」）；旧 Praat 也没有 "Change sampling rate" 命令，所以走 numpy 重采样。
    返回 (波形, 采样率)。"""
    import numpy as np
    import parselmouth
    from parselmouth import praat
    wav = np.asarray(wav, dtype="float32").reshape(-1)
    F = float(formant or 1.0)
    pitch = float(pitch or 0.0)
    if abs(pitch) < 0.5 and abs(F - 1.0) < 0.01:
        return wav, int(sr)
    target_dur = len(wav) / float(sr)
    work = wav
    if abs(F - 1.0) > 0.01:
        from scipy import signal
        new_len = max(16, int(round(len(wav) / F)))
        work = signal.resample(wav, new_len).astype("float32")   # 时长 ÷F，F0/共振峰 ×F
    snd = parselmouth.Sound(work, sampling_frequency=float(sr))
    dur = snd.duration
    # 2026-10-31 迭代 12：步长 0.01→0.005 + 音高曲线 5 点平滑。
    # 实测原实现把 PSOLA 能量突变从 7 抬到 14（听感「卡」）；平滑后压回 8。
    manip = praat.call(snd, "To Manipulation", 0.005, 75, 600)
    if abs(F - 1.0) > 0.01:
        dt = praat.call("Create DurationTier", "t", 0.0, dur)
        ratio = target_dur / dur            # ≈ F，把时长拉回原长
        praat.call(dt, "Add point", 0.0, ratio)
        praat.call(dt, "Add point", dur, ratio)
        praat.call([manip, dt], "Replace duration tier")
        factor = (2 ** (pitch / 12.0)) / F   # 剩余音高差（formant 部分已由重采样给出）
    else:
        factor = 2 ** (pitch / 12.0)
    if abs(factor - 1.0) > 0.01:
        pt = praat.call(manip, "Extract pitch tier")
        n = int(praat.call(pt, "Get number of points"))
        xs = [float(praat.call(pt, "Get time from index", i)) for i in range(1, n + 1)]
        ys = [float(praat.call(pt, "Get value at index", i)) for i in range(1, n + 1)]
        # 平滑：去掉 PSOLA 放大后的锯齿，避免「卡」
        if len(ys) > 5:
            ys2 = []
            for i in range(len(ys)):
                lo, hi = max(0, i - 2), min(len(ys), i + 3)
                ys2.append(float(np.mean(ys[lo:hi])))
            ys = ys2
        pt2 = praat.call("Create PitchTier", "t2", 0.0, dur)
        for x, val in zip(xs, ys):
            praat.call(pt2, "Add point", x, val * factor)
        praat.call([manip, pt2], "Replace pitch tier")
    res = praat.call(manip, "Get resynthesis (overlap-add)")
    out = np.asarray(res.values, dtype="float32").reshape(-1)
    # 防削波：重采样+PSOLA 会轻微抬高峰值，超过 0.98 就整体压到 0.95
    peak = float(np.abs(out).max()) if len(out) else 0.0
    if peak > 0.98:
        out = out * (0.95 / peak)
    return out, int(sr)


def synth(eng, ref_audio, ref_text, text, out, a):
    import numpy as np
    import soundfile as sf
    import torch
    t0 = time.time()
    use_gpu = bool(a.offload) and a.device == "cuda" and torch.cuda.is_available()
    try:
        if use_gpu:
            t1 = time.time()
            eng.ema_model.half().to("cuda")
            eng.vocoder.to("cuda")
            eng.device = "cuda"
            log("模型搬上 GPU %.1fs" % (time.time() - t1))
        chunks = split_text(text)
        audios, sr = [], None
        for c in chunks:
            wav, sr, _ = eng.infer(
                ref_file=ref_audio,
                ref_text=ref_text,
                gen_text=c,
                nfe_step=int(a.nfe or 32),
                cfg_strength=float(a.cfg or 2.0),
                cross_fade_duration=0.15,
                speed=float(a.speed or 1.0),
                show_info=lambda *_: None,
            )
            audios.append(wav)
    finally:
        if use_gpu:
            try:
                eng.ema_model.float().to("cpu")
                eng.vocoder.to("cpu")
                eng.device = "cpu"
                torch.cuda.empty_cache()
                log("模型搬回 CPU，显存已还")
            except Exception as e:
                log("搬回 CPU 失败（忽略）：%s" % str(e)[:120])
    if len(audios) == 1:
        wav = audios[0]
    else:
        gap = np.zeros(int(sr * 0.15), dtype=audios[0].dtype)
        merged = []
        for i, w in enumerate(audios):
            if i:
                merged.append(gap)
            merged.append(w)
        wav = np.concatenate(merged)
    wav = postprocess(wav, sr)
    # 情绪变调（迭代 2）+ 音色风格（迭代 11）：音高半音 + 共振峰比例。
    # 一次 PSOLA 完成（重采样贡献共振峰与部分音高，剩余音高差由 pitch tier 补）。
    pitch = float(getattr(a, "pitch", 0) or 0)
    formant = float(getattr(a, "formant", 1.0) or 1.0)
    try:
        wav, sr_out = apply_prosody_shift(wav, sr, pitch, formant)
        if abs(formant - 1.0) > 0.01:
            log("[f5] 音色变调 formant=%.2f pitch=%+.1f 半音" % (formant, pitch))
        elif abs(pitch) >= 0.5:
            log("[f5] 情绪变调 %+.1f 半音" % pitch)
    except Exception as e:
        sr_out = sr
        log("[f5] 变调失败（忽略，按原调输出）：%s" % str(e)[:120])
    sf.write(out, wav, sr_out)
    return int((time.time() - t0) * 1000), round(len(wav) / sr_out, 2)


def serve(a):
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    # ⚠️ f5 的 load_vocoder 会往 stdout 打一行「Download Vocos...」，
    # 但 stdout 是 JSON 行协议的通道 —— 加载期间把 stdout 临时改到 stderr，
    # 否则 Node 端 JSON.parse 直接炸（2026-10-30 实测踩过）。
    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        eng, ref_text = load_engine(a)
        ref_map = load_ref_map(a)
    finally:
        sys.stdout = real_stdout
    print(json.dumps({"ready": True, "device": getattr(eng, "device", a.device),
                      "refs": sorted(ref_map.keys())}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            print(json.dumps({"ok": False, "error": "bad json"}), flush=True)
            continue
        text, out = req.get("text"), req.get("out")
        if not text or not out:
            print(json.dumps({"ok": False, "error": "缺 text/out"}), flush=True)
            continue
        try:
            os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
            # 语速（2026-10-31）：PAD/段内情绪会按请求传 speed；不传就用 CLI 默认。
            # 范围夹在 0.5~1.5，防止上游算错把一句话拉成 0.1 倍或 10 倍。
            spd = req.get("speed")
            try:
                spd = max(0.5, min(1.5, float(spd))) if spd is not None else float(a.speed or 1.0)
            except (TypeError, ValueError):
                spd = float(a.speed or 1.0)
            # 情绪变调（2026-10-31 迭代 2）：PAD/离散情绪算出半音数，这里只做请求级透传。
            pit = req.get("pitch")
            try:
                pit = max(-6.0, min(6.0, float(pit))) if pit is not None else float(a.pitch or 0.0)
            except (TypeError, ValueError):
                pit = float(a.pitch or 0.0)
            # 共振峰比例（迭代 11）：>1 = 声道变小（「夹」），<1 = 声道变大（「有力」）；1 = 不改。
            fmt = req.get("formant")
            try:
                fmt = max(0.85, min(1.20, float(fmt))) if fmt is not None else float(a.formant or 1.0)
            except (TypeError, ValueError):
                fmt = float(a.formant or 1.0)
            # 情绪参考音频（迭代 4）：请求级 ref（refs 里的情绪名）> 请求级直传路径 > 默认参考
            ref_key = str(req.get("ref") or "").strip().lower()
            pair = ref_map.get(ref_key) if ref_key else None
            ref_audio, ref_txt = pair if pair else (a.ref_audio, ref_text)
            if req.get("ref_audio"):
                ref_audio = req["ref_audio"]
                ref_key = req.get("ref") or os.path.basename(ref_audio)
            if req.get("ref_text") is not None:
                ref_txt = req["ref_text"]
            req_a = argparse.Namespace(**{**vars(a), "speed": spd, "pitch": pit, "formant": fmt})
            # 合成期间同样别让任何 print 混进 JSON 通道
            sys.stdout = sys.stderr
            try:
                ms, dur = synth(eng, ref_audio, ref_txt, text, out, req_a)
            finally:
                sys.stdout = real_stdout
            print(json.dumps({"ok": True, "ms": ms, "dur": dur,
                              "ref": os.path.basename(ref_audio)}), flush=True)
        except Exception as e:
            sys.stdout = real_stdout
            log("合成失败：%s" % str(e)[:200])
            print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--serve", action="store_true")
    ap.add_argument("--text-file", default="")
    ap.add_argument("--text", default="")
    ap.add_argument("--out", default="")
    ap.add_argument("--ref-audio", required=True)
    ap.add_argument("--ref-text", default="")
    ap.add_argument("--ref-text-file", default="")
    ap.add_argument("--refs-json", default="", help="情绪 → 参考音频对 的 JSON 映射（serve 模式按请求级 ref 选用）")
    ap.add_argument("--model-dir", default=os.path.join(ROOT, "Models", "tts", "f5", "F5TTS_v1_Base"))
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--offload", action="store_true", help="模型常驻 CPU，合成时才搬上 GPU（8G 显存跟 Ollama 共用时必须开）")
    ap.add_argument("--nfe", default=32)
    ap.add_argument("--cfg", default=2.0)
    ap.add_argument("--speed", default=1.0)
    ap.add_argument("--pitch", default=0.0, help="情绪变调（半音），0 = 不变；serve 模式可被请求级 pitch 覆盖")
    ap.add_argument("--formant", default=1.0, help="共振峰比例：>1 声道变小（夹/软萌），<1 声道变大（有力/低沉）；1 = 不改")
    a = ap.parse_args()
    if a.serve:
        return serve(a)
    text = a.text or (io.open(a.text_file, encoding="utf-8").read() if a.text_file else "")
    if not text or not a.out:
        log("单次模式需要 --text/--text-file 与 --out")
        return 2
    eng, ref_text = load_engine(a)
    ms, dur = synth(eng, a.ref_audio, ref_text, text, a.out, a)
    log("完成 %dms，%ss → %s" % (ms, dur, a.out))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as e:
        sys.stderr.write("[f5] 未预期错误：%s\n" % e)
        sys.exit(1)
