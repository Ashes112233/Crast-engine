#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
歌曲「AI 翻唱」：保留伴奏，只把人声换成自定义音色（或任意 RVC 模型）。
流程：demucs 分离人声/伴奏 → RVC 转换人声 → ffmpeg 混回伴奏。

用法：
  python Tools/cover.py --song "<SONG_FILE>" --out "<PROJECT_ROOT>/Soul/Logs/covers/xxx_voice.mp3"
可选：
  --pitch 0      人声整体变调（半音；源是男声想更像女声可 +4~+6）
  --clip 40      只处理前 40 秒（试听用；不传=整首）
  --model-dir    RVC 模型目录，默认 Models/voices/voicepack2
  --device cuda|cpu   RVC 推理设备（默认 cpu，避免和 Ollama 抢显存）
  --keep-temp    保留中间文件

依赖（已装好）：Models/seplib（demucs）、Models/rvc-venv（torch/RVC）、ffmpeg 在 PATH。
"""
import argparse
import os
import subprocess
import sys
import tempfile


NO_WINDOW = 0x08000000 if os.name == 'nt' else 0
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PY = os.path.join(ROOT, "Models", "rvc-venv", "Scripts", "python.exe")
SEPLIB = os.path.join(ROOT, "Models", "seplib")


def run(cmd, env=None, timeout=1800, label=""):
    print("[cover] %s %s" % (label, " ".join(str(c) for c in cmd[1:4])), flush=True)
    e = dict(os.environ)
    e.update(env or {})
    r = subprocess.run(cmd, env=e, timeout=timeout, creationflags=NO_WINDOW)
    if r.returncode != 0:
        raise RuntimeError("%s 失败（exit %s）" % (label or cmd[0], r.returncode))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--song", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--pitch", type=int, default=0)
    ap.add_argument("--clip", type=float, default=0, help="只处理前 N 秒（0=整首）")
    ap.add_argument("--start", type=float, default=0, help="从第 N 秒开始（配合 --clip 做副歌试听）")
    ap.add_argument("--model-dir", default=os.path.join("Models", "voices", "voicepack2"))
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--protect", type=float, default=0.28,
                    help="音色保护 0~0.5：越小越贴自定义音色原声（翻唱建议 0.1~0.2），越大越保留源声")
    ap.add_argument("--keep-temp", action="store_true")
    ap.add_argument("--vocal-gain", type=float, default=1.0)
    ap.add_argument("--instrument-gain", type=float, default=1.0)
    a = ap.parse_args()

    os.makedirs(os.path.dirname(os.path.abspath(a.out)) or ".", exist_ok=True)
    work = tempfile.mkdtemp(prefix="soul-cover-")
    print("[cover] 工作目录：%s" % work, flush=True)

    # 1) 可选裁剪
    song = os.path.abspath(a.song)
    if a.clip and a.clip > 0:
        cut = os.path.join(work, "clip.wav")
        run(["ffmpeg", "-y", "-v", "error", "-ss", str(max(0, a.start)), "-t", str(a.clip),
             "-i", song, "-ar", "44100", "-ac", "2", cut], label="裁剪")
        song = cut

    # 2) demucs 分离（htdemucs，two-stems=vocals）
    sep_dir = os.path.join(work, "sep")
    run([PY, "-m", "demucs.separate", "-n", "htdemucs", "--two-stems=vocals", "-o", sep_dir, song],
        env={"PYTHONPATH": SEPLIB, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"},
        label="demucs 分离")

    # demucs 输出 <sep>/htdemucs/<song名>/vocals.wav 和 no_vocals.wav
    vocals = no_vocals = None
    for root, _dirs, files in os.walk(sep_dir):
        for f in files:
            if f == "vocals.wav":
                vocals = os.path.join(root, f)
            elif f == "no_vocals.wav":
                no_vocals = os.path.join(root, f)
    if not vocals or not no_vocals:
        raise RuntimeError("demucs 没有产出 vocals/no_vocals：%s" % sep_dir)
    print("[cover] 人声：%s\n[cover] 伴奏：%s" % (vocals, no_vocals), flush=True)

    # 3) RVC 转换人声（长音频由 RVC 管线自己切片）
    conv = os.path.join(work, "vocals_voicepack.wav")
    run([PY, os.path.join(ROOT, "Tools", "rvc_synth.py"),
         "--input", vocals, "--output", conv,
         "--model-dir", os.path.join(ROOT, a.model_dir),
         "--device", a.device, "--pitch", str(a.pitch),
         "--protect", str(a.protect)],
        label="RVC 换声")

    # 4) 混回伴奏（保持两者原电平，最后限幅）
    filt = ("[0:a]volume=%s[bg];[1:a]volume=%s[vo];"
            "[bg][vo]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95[out]"
            % (a.instrument_gain, a.vocal_gain))
    run(["ffmpeg", "-y", "-v", "error",
         "-i", no_vocals, "-i", conv,
         "-filter_complex", filt, "-map", "[out]",
         "-ar", "44100", a.out], label="混音输出")

    print("[cover] 完成 → %s" % os.path.abspath(a.out), flush=True)
    if not a.keep_temp:
        try:
            import shutil
            shutil.rmtree(work, ignore_errors=True)
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        sys.stderr.write("[cover] 失败：%s\n" % e)
        sys.exit(1)
