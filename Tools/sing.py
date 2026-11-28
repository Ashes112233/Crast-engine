#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
「唱歌」—— 用 SAPI 按音符逐字唱，再用自定义音色 RVC 换成她的音色。
2026-10-30：F5 是说话克隆、不跟旋律，所以「唱首歌」以前只是念歌词。
这里用最简单可靠的办法把旋律做出来：SAPI prosody pitch 标定过
（0 半音=100%、2=120%、4=140%、5=150%），每个字按音符给音高，逐字拼接后 RVC 换声。

用法：
  python Tools/sing.py --song birthday --out Logs/speech/sing.wav [--device cpu] [--pitch 0]
  --song: birthday | twinkle | two-tigers
输出最后一行 JSON：{"ok":true,"out":"...","ms":1234}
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
ROOT = os.path.dirname(HERE)
PY = os.path.join(ROOT, "Models", "rvc-venv", "Scripts", "python.exe")
PS = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"

# 旋律：每个字一个半音数（相对音级）。SAPI pitch 百分比 ≈ 100 + 10 × 半音（实测标定）。
# twinkle 用 -2 起（转换后整体低一点），避免 +7/+9 超过 SAPI 的 +5 半音上限。
MELODIES = {
    "birthday": {
        "name": "生日快乐",
        "lyrics": "祝你生日快乐祝你生日快乐",
        "notes": [0, 0, 2, 0, 5, 4, 0, 0, 2, 0, 5, 4],
        "phrase": 6,
    },
    "twinkle": {
        "name": "小星星",
        "lyrics": "一闪一闪亮晶晶",
        "notes": [-2, -2, 3, 3, 5, 5, 3],
        "phrase": 7,
    },
    "two-tigers": {
        "name": "两只老虎",
        "lyrics": "两只老虎两只老虎",
        "notes": [0, 2, 4, 0, 0, 2, 4, 0],
        "phrase": 4,
    },
}


def ssml_of(mel):
    parts = []
    for i, (ch, st) in enumerate(zip(mel["lyrics"], mel["notes"])):
        # SAPI 的 pitch/rate 都是相对百分比（-50%~+50%），不是绝对百分比；绝对写法会被 SAPI 忽略 → 没旋律。
        pct = max(-50, min(50, 10 * st))
        parts.append('<prosody rate="slow" pitch="%+d%%">%s</prosody>' % (pct, ch))
        brk = 480 if (mel["phrase"] and (i + 1) % mel["phrase"] == 0 and i + 1 < len(mel["lyrics"])) else 230
        parts.append('<break time="%dms"/>' % brk)
    return ('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">'
            + "".join(parts) + "</speak>")


def sapi_sing(mel, out_wav):
    ssml = ssml_of(mel)
    script = (
        "Add-Type -AssemblyName System.Speech;"
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;"
        "$v = ($s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh*' } | Select-Object -First 1).VoiceInfo.Name;"
        "if ($v) { $s.SelectVoice($v) };"
        "$s.Rate = 0; $s.Volume = 100; $s.SetOutputToWaveFile('%s');"
        "$ssml = '%s';"
        "try { $s.SpeakSsml($ssml) } catch { [Console]::Error.WriteLine('SSML_FAIL: ' + $_.Exception.Message) };"
        "$s.Dispose();" % (out_wav.replace("'", "''"), ssml.replace("'", "''"))
    )
    b64 = __import__("base64").b64encode(script.encode("utf-16le")).decode("ascii")
    r = subprocess.run([PS, "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", b64],
                       capture_output=True, timeout=120, creationflags=NO_WINDOW)
    if not os.path.isfile(out_wav) or os.path.getsize(out_wav) < 2000:
        raise RuntimeError("SAPI 没生成有效 wav：%s" % r.stderr.decode("utf-8", "ignore")[-300:])


def rvc_convert(src, out, model_dir, device, pitch):
    r = subprocess.run(
        [PY, os.path.join(ROOT, "Tools", "rvc_synth.py"),
         "--input", src, "--output", out,
         "--model-dir", model_dir, "--device", device, "--pitch", str(pitch)],
        capture_output=True, timeout=600, creationflags=NO_WINDOW,
    )
    if r.returncode != 0 or not os.path.isfile(out):
        raise RuntimeError("RVC 失败：%s" % (r.stderr.decode("utf-8", "ignore") or r.stdout.decode("utf-8", "ignore"))[-300:])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--song", default="birthday")
    ap.add_argument("--out", required=True)
    ap.add_argument("--model-dir", default=os.path.join(ROOT, "Models", "voices", "voicepack2"))
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--pitch", type=int, default=0)
    a = ap.parse_args()
    mel = MELODIES.get(a.song)
    if not mel:
        print(json.dumps({"ok": False, "error": "未知旋律：%s（可用：%s）" % (a.song, "/".join(MELODIES))}, ensure_ascii=False))
        return 1
    t0 = time.time()
    os.makedirs(os.path.dirname(os.path.abspath(a.out)) or ".", exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="soul-sing-")
    src = os.path.join(tmp, "sapi.wav")
    try:
        sapi_sing(mel, src)
        rvc_convert(src, a.out, a.model_dir, a.device, a.pitch)
        ms = int((time.time() - t0) * 1000)
        print(json.dumps({"ok": True, "out": a.out, "song": mel["name"], "ms": ms}, ensure_ascii=False))
        return 0
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)[:300]}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
