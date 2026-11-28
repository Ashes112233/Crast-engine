#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
asr.py —— 本机语音识别（听得见）。

用法：
  python asr.py --file 音频路径 [--lang zh] [--model small]     # 识别一个音频文件
  python asr.py --record 秒数 [--lang zh]                      # 用麦克风录 N 秒再识别
  python asr.py --devices                                       # 列出可用的录音设备

输出：JSON 到 stdout，形如 {"ok":true,"text":"...","lang":"zh","seconds":3.2}

推理全程在本机（faster-whisper / CTranslate2），不联网、不调用任何云端接口；
只有第一次下载模型时才需要网络。
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time

NO_WINDOW = 0x08000000 if os.name == "nt" else 0   # CREATE_NO_WINDOW：别闪黑框
HERE = os.path.dirname(os.path.abspath(__file__))
# 模型目录优先听环境变量；没设就按本文件的位置推根目录（engine/ 的上一级）。
# 默认值不能再写死某个盘符：拷出来的测试副本会因此去读正式环境的文件，
# 两套环境就串了（这正是要隔离开的东西）。
MODEL_DIR = os.environ.get("DSH_ASR_DIR", os.path.join(os.path.dirname(HERE), "Models", "asr"))
DEFAULT_SIZE = os.environ.get("DSH_ASR_MODEL", "small")
FFMPEG = os.environ.get("DSH_FFMPEG", "ffmpeg")

_model_cache = {}


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def get_model(size=DEFAULT_SIZE):
    key = (size, MODEL_DIR)
    if key in _model_cache:
        return _model_cache[key]
    from faster_whisper import WhisperModel
    # 1) 本地目录优先（完全离线，不联网校验）
    local = os.path.join(MODEL_DIR, "whisper-%s" % size)
    if os.path.exists(os.path.join(local, "model.bin")):
        try:
            if os.environ.get("DSH_ASR_DEVICE") == "cuda":
                m = WhisperModel(local, device="cuda", compute_type="int8_float16")
            else:
                m = WhisperModel(local, device="cpu", compute_type="int8")
            _model_cache[key] = m
            return m
        except Exception as e:
            log("[asr] 本地目录加载失败，回退缓存：%s" % e)
    # 2) 退回 HF 缓存：已经下过了，禁止再联网校验（离线运行）
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
    dev = os.environ.get("DSH_ASR_DEVICE", "cpu")     # 想用显卡就设 DSH_ASR_DEVICE=cuda
    if dev == "cuda":
        try:
            m = WhisperModel(size, device="cuda", compute_type="int8_float16", download_root=MODEL_DIR)
            _model_cache[key] = m
            return m
        except Exception as e:
            log("[asr] GPU 不可用，转 CPU：%s" % e)
    m = WhisperModel(size, device="cpu", compute_type="int8", download_root=MODEL_DIR)
    _model_cache[key] = m
    return m


def to_wav16k(src, out):
    """任意音频 → 16kHz 单声道 wav（whisper 吃的格式）"""
    cmd = [FFMPEG, "-y", "-i", src, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", out]
    r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120, creationflags=NO_WINDOW)
    if r.returncode != 0 or not os.path.exists(out):
        raise RuntimeError("转码失败：%s" % (r.stderr or b"").decode("utf-8", "ignore")[-300:])
    return out


def list_devices():
    """列出录音设备（ffmpeg dshow 与 sounddevice 两路都试）"""
    found = []
    try:
        r = subprocess.run([FFMPEG, "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
                            stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, timeout=30, creationflags=NO_WINDOW)
        raw = r.stderr or b""
        u = raw.decode("utf-8", "ignore")
        txt = u if "\ufffd" not in u else raw.decode("gbk", "ignore")
        for ln in txt.splitlines():
            if '"' in ln and ("audio" in ln.lower() or "麦克风" in ln or "microphone" in ln.lower()):
                m = ln.split('"')[1]
                if m and m not in found:
                    found.append(m)
    except Exception as e:
        log("[asr] dshow 枚举失败：%s" % e)
    try:
        import sounddevice as sd
        for i, d in enumerate(sd.query_devices()):
            if d.get("max_input_channels", 0) > 0:
                found.append("sd:%d:%s" % (i, d.get("name")))
    except Exception as e:
        log("[asr] sounddevice 不可用：%s" % e)
    return found


def write_wav(out, data, sr, ch=1):
    import wave
    with wave.open(out, "wb") as w:
        w.setnchannels(ch)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(data.tobytes())
    return out


LOOP_RE = r"stereo\s*mix|立体声混音|混音|what u hear|loopback|wave extensible|virtual audio"


def find_loopback_device(prefer=None):
    """找一个能采到「系统播出去的声音」的输入设备。

    优先用使用者/配置指定的名字，其次按名字猜（立体声混音、Virtual Audio…）。
    找不到就返回 None —— 由调用方决定怎么告诉使用者。
    """
    import re
    try:
        import sounddevice as sd
    except Exception:
        return None, None
    cands = []
    for i, d in enumerate(sd.query_devices()):
        if d.get("max_input_channels", 0) <= 0:
            continue
        name = str(d.get("name", ""))
        if re.search(LOOP_RE, name, re.I):
            cands.append((i, name))
    if not cands:
        return None, None
    if prefer:
        for i, name in cands:
            if prefer.lower() in name.lower():
                return i, name
    return cands[0]


def record_loopback(seconds, out, device=None, rate=16000):
    """录「电脑内部在放的声音」。

    和麦克风的区别：麦克风采的是房间里使用者说话的声音，属于私人采集，要使用者点头；
    内录取的是系统自己播出去的声音（音乐、视频、游戏音效），不涉及使用者的隐私，
    所以 gate 那边对它是放行的。

    实现上优先走「立体声混音」这类真正的输入设备；只有它没有、而 PortAudio
    又支持 WASAPI 回环时，才去抓默认播放设备的回环流。
    """
    import numpy as np
    import sounddevice as sd

    dev_id, dev_name = find_loopback_device(device)
    if dev_id is not None:
        info = sd.query_devices(dev_id)
        sr = int(info.get("default_samplerate") or 48000)
        ch = min(int(info.get("max_input_channels") or 2), 2)
        log("[asr] 内录：%s %dHz %dch" % (dev_name, sr, ch))
        data = sd.rec(int(seconds * sr), samplerate=sr, channels=ch, dtype="int16", device=dev_id)
        sd.wait()
    else:
        if not hasattr(sd, "WasapiSettings"):
            raise RuntimeError("没有内录设备，且 sounddevice 版本不支持 WASAPI 回环")
        import inspect
        if "loopback" not in inspect.signature(sd.WasapiSettings.__init__).parameters:
            raise RuntimeError(
                "这台机器没有内录设备（立体声混音未启用），且当前 PortAudio 构建不支持 WASAPI 回环。"
                "请在 Windows 声音设置里启用「立体声混音」"
            )
        host = None
        host_idx = None
        for i, a in enumerate(sd.query_hostapis()):
            if "WASAPI" in a.get("name", ""):
                host, host_idx = a, i
                break
        if host is None:
            raise RuntimeError("这台机器没有 WASAPI 音频接口")
        dev_id = host.get("default_output_device")
        if dev_id is None or dev_id < 0:
            for i, d in enumerate(sd.query_devices()):
                if d.get("hostapi") == host_idx and d.get("max_output_channels", 0) > 0:
                    dev_id = i
                    break
        if dev_id is None or dev_id < 0:
            raise RuntimeError("找不到默认播放设备")
        info = sd.query_devices(dev_id)
        sr = int(info.get("default_samplerate") or 48000)
        ch = min(int(info.get("max_output_channels") or 2), 2)
        log("[asr] WASAPI 回环：%s %dHz %dch" % (info.get("name"), sr, ch))
        data = sd.rec(int(seconds * sr), samplerate=sr, channels=ch, dtype="int16",
                      device=dev_id, extra_settings=sd.WasapiSettings(loopback=True))
        sd.wait()

    data = np.asarray(data)
    if data.ndim > 1:
        data = data.mean(axis=1).astype("int16")
    return write_wav(out, data, sr, 1)


def record_wav(seconds, out, device=None):
    """录一段音。优先 sounddevice（可指定设备名），退回 ffmpeg dshow"""
    try:
        import sounddevice as sd
        import numpy as np
        sr = 16000
        kwargs = {}
        if device:
            idx = None
            if str(device).startswith("sd:"):
                idx = int(str(device).split(":")[1])
            else:
                for i, d in enumerate(sd.query_devices()):
                    if d.get("max_input_channels", 0) > 0 and device.lower() in str(d.get("name", "")).lower():
                        idx = i
                        break
            if idx is None:
                raise RuntimeError("找不到录音设备：%s" % device)
            kwargs["device"] = idx
        data = sd.rec(int(seconds * sr), samplerate=sr, channels=1, dtype="int16", **kwargs)
        sd.wait()
        return write_wav(out, data, sr, 1)
    except Exception as e:
        log("[asr] sounddevice 录音失败，改 ffmpeg：%s" % e)
    devs = list_devices()
    dev = None
    for d in devs:
        if d.startswith("sd:"):
            continue
        dev = d
        break
    if not dev:
        raise RuntimeError("找不到录音设备（麦克风）。")
    cmd = [FFMPEG, "-y", "-f", "dshow", "-i", "audio=%s" % dev, "-t", str(int(seconds)),
           "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", out]
    r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                        timeout=int(seconds) + 30, creationflags=NO_WINDOW)
    if r.returncode != 0 or not os.path.exists(out):
        raise RuntimeError("录音失败：%s" % (r.stderr or b"").decode("utf-8", "ignore")[-300:])
    return out


# 置信度门槛：whisper 论文给的判定区间，这里稍微收紧着用。
NO_SPEECH_MAX = 0.6      # 高于此值：这段其实没有语音（安静 / 噪声 / 纯音乐）
COMPRESSION_MAX = 2.4    # 高于此值：模型在原地复读（最典型的幻听）
LOGPROB_MIN = -1.0       # 低于此值：连解码本身都没把握


def pick_trusted(segs):
    """按 whisper 自己给的置信度指标筛一遍，只留下敢信的段。

    为什么非要这一步：whisper 在「听不到人声」时会一本正经地编出内容。
    实测喂它一段纯正弦音，它吐出的是「字幕by索兰娅」——语气像句真话。
    普通 transcription 工具这样无所谓，但她是要把听到的内容当作使用者真的
    说过的话、还要接话的：幻听会被当成「你刚说了 XX」，代价太大。
    宁可让她说「没听清」，也不能让她在安静的房间里幻听。
    """
    trusted, dropped, confs = [], [], []
    for s in segs:
        t = (s.text or "").strip()
        if not t:
            continue
        nsp = float(getattr(s, "no_speech_prob", 0) or 0)
        cr = float(getattr(s, "compression_ratio", 0) or 0)
        lp = float(getattr(s, "avg_logprob", 0) or 0)
        if nsp > NO_SPEECH_MAX:
            dropped.append({"by": "no_speech", "v": round(nsp, 2), "text": t[:20]})
        elif cr > COMPRESSION_MAX:
            dropped.append({"by": "compression", "v": round(cr, 2), "text": t[:20]})
        elif lp < LOGPROB_MIN:
            dropped.append({"by": "logprob", "v": round(lp, 2), "text": t[:20]})
        else:
            trusted.append(s)
            confs.append(lp)
    return trusted, {
        "dropped": dropped,
        "confidence": round(sum(confs) / len(confs), 2) if confs else 0.0,
        "reason": "没听清（置信度不足）" if (dropped and not trusted) else "",
    }


def transcribe(path, lang=None, size=DEFAULT_SIZE):
    t0 = time.time()
    wav = os.path.join(tempfile.gettempdir(), "dsh-asr-%d.wav" % os.getpid())
    src = path
    if not path.lower().endswith(".wav"):
        src = to_wav16k(path, wav)
    elif os.path.getsize(path) > 0:
        # wav 也统一重采样，避免 8k/立体声之类的怪格式
        try:
            src = to_wav16k(path, wav)
        except Exception as e:
            log("[asr] wav 重采样失败，直接用原文件：%s" % e)
            src = path
    model = get_model(size)
    # 直接喂 16k 单声道 float32 数组：绕开 av 解码（不同版本 av 的参数不兼容，这里自建通路更稳）
    import wave
    import numpy as np
    with wave.open(src, "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        raw = w.readframes(w.getnframes())
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    segments, info = model.transcribe(
        audio, language=lang, beam_size=5,
        vad_filter=True, vad_parameters={"min_silence_duration_ms": 400},
        initial_prompt="以下是普通话的句子，可能夹杂少量英文术语。",
    )
    segs = list(segments)
    trusted, q = pick_trusted(segs)
    text = "".join(s.text for s in trusted).strip()
    if q["dropped"]:
        log("[asr] 丢弃 %d 段不可信转写：%s" % (len(q["dropped"]), q["dropped"]))
    try:
        if os.path.exists(wav):
            os.remove(wav)
    except Exception:
        pass
    return {
        "ok": True,
        "text": text,
        "lang": getattr(info, "language", lang or "?"),
        "langProb": round(float(getattr(info, "language_probability", 0) or 0), 2),
        # 她会把听到的内容原话说出来，所以「这句能不能信」必须一起带出去，
        # 让她知道自己没听清，而不是把幻听当成使用者真的说了什么。
        "confidence": q["confidence"],
        "dropped": len(q["dropped"]),
        "reason": q["reason"],
        "seconds": round(time.time() - t0, 1),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file")
    ap.add_argument("--record", type=float)
    ap.add_argument("--lang", default=None)
    ap.add_argument("--model", default=DEFAULT_SIZE)
    ap.add_argument("--devices", action="store_true")
    ap.add_argument("--device", default=None, help="指定录音设备名（默认用系统默认麦克风）")
    ap.add_argument("--loopback", type=float, default=None, help="录电脑内部在放的声音，不是麦克风")
    a = ap.parse_args()
    try:
        if a.devices:
            print(json.dumps({"ok": True, "devices": list_devices()}, ensure_ascii=False))
            return
        if a.loopback:
            out = os.path.join(tempfile.gettempdir(), "dsh-loop-%d.wav" % os.getpid())
            record_loopback(max(1.0, a.loopback), out, a.device)
            r = transcribe(out, a.lang, a.model)
            try:
                os.remove(out)
            except Exception:
                pass
            r["source"] = "loopback"
            print(json.dumps(r, ensure_ascii=False))
            return
        if a.record:
            out = os.path.join(tempfile.gettempdir(), "dsh-rec-%d.wav" % os.getpid())
            record_wav(max(1.0, a.record), out, a.device)
            r = transcribe(out, a.lang, a.model)
            try:
                os.remove(out)
            except Exception:
                pass
            r["source"] = "microphone"
            print(json.dumps(r, ensure_ascii=False))
            return
        if a.file:
            if not os.path.exists(a.file):
                print(json.dumps({"ok": False, "error": "文件不存在：" + a.file}, ensure_ascii=False))
                sys.exit(2)
            print(json.dumps(transcribe(a.file, a.lang, a.model), ensure_ascii=False))
            return
        print(json.dumps({"ok": False, "error": "给 --file 或 --record 或 --devices"}, ensure_ascii=False))
        sys.exit(2)
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)[:400]}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
