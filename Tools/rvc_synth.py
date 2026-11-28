#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
RVC 声音转换：把一段「源音频」换成目标角色（默认：自定义音色）的声音。

两种用法：
  1) 单次调用（原来的方式，兼容老代码 / 兜底）：
       python Tools/rvc_synth.py --input src.wav --output out.wav \
           --model-dir Models/voices/voicepack --voice voicepack [--pitch 0] [--device cuda]
  2) 常驻 worker（2026-10-30 新增，Soul 正常跑都走这个）：
       python Tools/rvc_synth.py --serve --model-dir ... [--device cpu]
     启动后加载一次 torch + 模型（约 3~4 秒），之后每行 stdin 收一个 JSON 请求：
       {"input": "...", "output": "...", "pitch": 2}
     每行 stdout 回一个 JSON：
       {"ok": true, "ms": 3120, "device": "cpu"}
       {"ok": false, "error": "..."}
     第一条输出是 {"ready": true, "device": "...", "loadMs": ...}。
     stdin 关闭（父进程退出）→ 自己退出，不留孤儿进程。

  为什么要常驻：以前每次「念一下」都要新起一个 Python，重新 import torch + 加载
  hubert/权重 ≈ 4 秒，这段时间是纯等待。常驻后只付一次，之后每句只付推理本身。

设计取向 —— **宁可诚实失败，也不假装成功**：
  转换成功 → ok/退出码 0，out.wav 存在；
  环境/模型/仓库缺一样 → 说明原因、退出码非 0。
  调用方看到失败就自动回退系统语音（SAPI），她永远说得出话，只是不是自定义音色的声音。
"""
import argparse
import json
import os
import sys
import glob
import time

EXIT_OK = 0
EXIT_BAD_ARGS = 2
EXIT_NO_ENV = 3      # 没装 RVC 仓库 / torch
EXIT_NO_MODEL = 4    # 仓库在，模型包没在
EXIT_FAIL = 5        # 推理跑挂了


def log(msg):
    # 统一走 stderr，stdout 留给 JSON 结果
    sys.stderr.write("[rvc] %s\n" % msg)
    sys.stderr.flush()


# ---------------- 把推理钉在性能核（P-core）上 ----------------
# 2026-10-30 实测：同一个 RVC worker，从普通命令行起是 3.5~6 秒；从 Soul 服务里起，
# 推理会被 Windows 排到 4 个 E-core（能效核）上，慢到 13~25 秒（实测逻辑核 12~15 打满、
# P-core 闲着）。进程/线程的「电源节流」标志全是 0、CPU set 也没被限制，但调度器就是
# 把后台进程放到 E-core。显式把线程 CPU set 指到 P-core 可以改变这个选择。
# 这一步失败不影响功能，最多慢一点，所以全部 try/except 包住。


def _perf_cpu_set_ids():
    """返回性能核（EfficiencyClass 最高那一档）的 CPU set id 列表。"""
    import ctypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.GetSystemCpuSetInformation.restype = ctypes.c_bool
    need = ctypes.c_ulong(0)
    k32.GetSystemCpuSetInformation(None, 0, ctypes.byref(need), None, 0)
    if need.value <= 0:
        return []
    buf = ctypes.create_string_buffer(need.value)
    got = ctypes.c_ulong(0)
    if not k32.GetSystemCpuSetInformation(buf, need.value, ctypes.byref(got), None, 0):
        return []
    blob = buf.raw
    sets = []
    off = 0
    while off + 24 <= got.value:
        size = struct_unpack_u32(blob, off)
        if size == 0:
            break
        cid = struct_unpack_u32(blob, off + 8)
        eff = blob[off + 18]
        sets.append((cid, eff))
        off += size
    if not sets:
        return []
    best = max(eff for _, eff in sets)
    return [cid for cid, eff in sets if eff == best]


def _thread_ids(pid):
    """Toolhelp 枚举进程线程 ID。"""
    import ctypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
    k32.CreateToolhelp32Snapshot.argtypes = [ctypes.c_ulong, ctypes.c_ulong]

    class THREADENTRY32(ctypes.Structure):
        _fields_ = [("dwSize", ctypes.c_ulong), ("cntUsage", ctypes.c_ulong),
                    ("th32ThreadID", ctypes.c_ulong), ("th32OwnerProcessID", ctypes.c_ulong),
                    ("tpBasePri", ctypes.c_long), ("tpDeltaPri", ctypes.c_long),
                    ("dwFlags", ctypes.c_ulong)]

    snap = k32.CreateToolhelp32Snapshot(0x00000004, 0)
    if not snap or snap == ctypes.c_void_p(-1).value:
        return []
    te = THREADENTRY32()
    te.dwSize = ctypes.sizeof(THREADENTRY32)
    out = []
    k32.Thread32First.argtypes = [ctypes.c_void_p, ctypes.POINTER(THREADENTRY32)]
    k32.Thread32Next.argtypes = [ctypes.c_void_p, ctypes.POINTER(THREADENTRY32)]
    if k32.Thread32First(snap, ctypes.byref(te)):
        while True:
            if te.th32OwnerProcessID == pid:
                out.append(te.th32ThreadID)
            if not k32.Thread32Next(snap, ctypes.byref(te)):
                break
    k32.CloseHandle(snap)
    return out


def pin_to_performance_cores():
    """把当前进程（含已有线程、以及之后新建的线程）钉到性能核。返回一句结果描述。"""
    try:
        import ctypes
        ids = _perf_cpu_set_ids()
        if not ids:
            return "没有 CPU set 信息，跳过"
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.GetCurrentProcess.restype = ctypes.c_void_p
        k32.SetProcessDefaultCpuSets.restype = ctypes.c_bool
        k32.SetProcessDefaultCpuSets.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_ulong]
        k32.OpenThread.restype = ctypes.c_void_p
        k32.OpenThread.argtypes = [ctypes.c_uint32, ctypes.c_bool, ctypes.c_ulong]
        k32.SetThreadSelectedCpuSets.restype = ctypes.c_bool
        k32.SetThreadSelectedCpuSets.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_ulong]

        arr = (ctypes.c_uint32 * len(ids))(*ids)
        proc_ok = bool(k32.SetProcessDefaultCpuSets(k32.GetCurrentProcess(), arr, len(ids)))
        n = 0
        for tid in _thread_ids(os.getpid()):
            h = k32.OpenThread(0x0400, False, tid)  # THREAD_SET_LIMITED_INFORMATION
            if not h:
                continue
            try:
                if k32.SetThreadSelectedCpuSets(h, arr, len(ids)):
                    n += 1
            finally:
                k32.CloseHandle(h)
        return "P-core cpu-set %s：进程默认=%s，线程 %d 个" % (ids, "ok" if proc_ok else "fail", n)
    except Exception as e:
        return "钉核失败（忽略）：%s" % e


def struct_unpack_u32(blob, off):
    return int.from_bytes(blob[off:off + 4], "little")


def find_repo(explicit=None):
    """找 RVC 官方仓库的根目录；找不到返回 ''。"""
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(here)
    cands = []
    if explicit:
        cands.append(explicit)
    env = os.environ.get("RVC_HOME", "").strip()
    if env:
        cands.append(env)
    cands.append(os.path.join(root, "Models", "rvc"))
    cands.append(os.path.join(root, "Tools", "RVC"))
    for c in cands:
        if not c:
            continue
        if os.path.isdir(os.path.join(c, "infer")) and (
            os.path.isdir(os.path.join(c, "configs")) or os.path.isdir(os.path.join(c, "assets"))
        ):
            return c
    return ""


def find_model(model_dir, explicit=""):
    """在模型目录里找 .pth 权重和 .index 检索索引。"""
    if explicit and os.path.isfile(explicit):
        pth = explicit
    else:
        hits = sorted(glob.glob(os.path.join(model_dir, "*.pth")) + glob.glob(os.path.join(model_dir, "**", "*.pth"), recursive=True))
        pth = hits[0] if hits else ""
    if not pth:
        return "", ""
    idx = ""
    if explicit:
        base = os.path.splitext(os.path.basename(explicit))[0]
        cand = os.path.join(model_dir, base + ".index")
        if os.path.isfile(cand):
            idx = cand
    if not idx:
        idxs = sorted(glob.glob(os.path.join(model_dir, "*.index")))
        idx = idxs[0] if idxs else ""
    return pth, idx


class Engine(object):
    """一个加载好的 RVC 推理引擎（torch + hubert + 权重都在内存里）。"""

    def __init__(self, model_dir, model="", device="cuda", repo="", voice="voicepack"):
        self.model_dir = os.path.abspath(model_dir)
        self.pth, self.index_path = find_model(self.model_dir, model)
        if not self.pth:
            raise RuntimeError("模型包里没有 .pth：%s（语音模型请自行下载后放入该目录）" % self.model_dir)
        self.repo = find_repo(repo)
        if not self.repo:
            raise RuntimeError(
                "没找到 RVC 仓库。请自行获取 RVC 官方仓库，放到 Soul/Models/rvc 或设环境变量 RVC_HOME：\n"
                "  %s"
                % os.path.abspath(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "Models", "rvc"))
            )

        t0 = time.time()
        import torch
        # RVC 仓库内部用相对路径加载资源（i18n/locale、configs/…），必须在仓库根目录里跑。
        os.chdir(self.repo)
        sys.path.insert(0, self.repo)
        self.torch = torch
        self.device = "cuda" if (device == "cuda" and torch.cuda.is_available()) else "cpu"
        try:
            from infer.vc.modules import VC  # 新版（infer/vc/）
        except Exception:
            from infer.modules.vc.modules import VC  # 旧版
        self.VC = VC
        self._load(self.device)
        self.load_ms = int((time.time() - t0) * 1000)

    def _load(self, dev):
        """按设备构造 config 并加载模型（get_vc 会一起把 hubert 拉进内存）。"""
        torch = self.torch
        is_half = dev == "cuda"
        # Pipeline 切片时长参数（秒）：CUDA(half)→(3,10,60,65)；CPU(full)→(1,6,38,41)。
        x_pad, x_query, x_center, x_max = (3, 10, 60, 65) if is_half else (1, 6, 38, 41)
        config = type("C", (), {
            "device": dev,
            "is_half": is_half,
            "gpu_name": torch.cuda.get_device_name(0) if dev == "cuda" else "cpu",
            "x_pad": x_pad, "x_query": x_query, "x_center": x_center, "x_max": x_max,
            "sr_model": None, "n_cpu": min(8, os.cpu_count() or 4),
        })()
        if dev == "cuda":
            # sdp_utils.cpp:555「no available kernel」崩溃：只留 math 后端最稳。
            for fn in ("enable_flash_sdp", "enable_mem_efficient_sdp", "enable_cudnn_sdp"):
                try:
                    getattr(torch.backends.cuda, fn)(False)
                except Exception:
                    pass
        self.vc = self.VC(config)
        os.environ["weight_root"] = os.path.dirname(self.pth) or "."
        os.environ["rmvpe_root"] = os.path.join(self.repo, "assets", "rmvpe")
        sid_name = os.path.basename(self.pth)
        last_err = None
        for sig in [(sid_name, 0.33, 0.33), (sid_name, 0.33), (sid_name,)]:
            try:
                self.vc.get_vc(*sig)
                self.device = dev
                return
            except (TypeError, IndexError) as e:
                last_err = e
                continue
            except Exception as e:
                last_err = e
                break
        raise RuntimeError("模型加载失败（get_vc 不兼容或权重损坏）：%s" % last_err)

    def _trim_silence(self, path, thresh_db=-38, keep_ms=40):
        """裁掉首尾静音：SAPI/源 TTS 常在句尾留 0.8~1 秒空白，发语音消息时显得拖。"""
        try:
            import numpy as np
            import soundfile as sf
            data, sr = sf.read(path, dtype="float32", always_2d=True)
            mono = data.mean(axis=1)
            win = max(1, int(sr * 0.01))
            n = len(mono) // win
            if n < 3:
                return
            rms = np.sqrt(np.mean(mono[: n * win].reshape(n, win) ** 2, axis=1))
            peak = float(rms.max())
            if peak <= 0:
                return
            db = 20 * np.log10(np.maximum(rms / peak, 1e-9))
            voiced = np.where(db > thresh_db)[0]
            if len(voiced) == 0:
                return
            start = max(0, int(voiced[0]) * win - int(sr * keep_ms / 1000))
            end = min(len(mono), (int(voiced[-1]) + 1) * win + int(sr * keep_ms / 1000))
            if start == 0 and end >= len(mono):
                return
            sf.write(path, data[start:end], sr)
        except Exception as e:
            log("裁静音失败（忽略）：%s" % e)

    def convert(self, src, out, pitch=0, protect=0.28):
        """执行一次转换。返回 (ok, err, ms)；ok=True 时 out 已写好。"""
        src = os.path.abspath(src)
        out = os.path.abspath(out)
        os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
        t0 = time.time()
        # 推理前再钉一次核：torch 的线程池可能是第一次推理时才建出来的，
        # 建出来就会继承「进程默认 CPU set」——所以进程默认的那份必须在前面设好。
        self.pin_note = pin_to_performance_cores()
        try:
            status, payload = self.vc.vc_single(
                sid=0,
                input_audio_path=src,
                f0_up_key=int(float(pitch or 0)),
                # f0 提取：pm（Parselmouth，纯离线零额外文件）；想换 rmvpe 就把
                # rmvpe.pt 丢进 Models/rvc/assets/rmvpe/ 再改这里。
                f0_method="pm",
                file_index=self.index_path or "",
                index_rate=0.75,
                resample_sr=0,
                rms_mix_rate=0.25,
                protect=max(0.0, min(0.5, float(protect))),
            )
        except Exception as e:
            return False, "推理失败：%s" % e, int((time.time() - t0) * 1000)
        if not isinstance(payload, (tuple, list)) or len(payload) < 2 or payload[1] is None:
            return False, "推理返回异常：%s" % str(status)[:200], int((time.time() - t0) * 1000)
        t_infer = time.time() - t0
        # 写盘也包在 try 里：盘满/目录被占时不能让异常冲出 serve 循环把常驻 worker 弄崩
        # （崩了 Node 只看到「worker 退出」，下一句再冷启动再崩一次）。
        try:
            import soundfile as sf
            sf.write(out, payload[1], payload[0])
        except Exception as e:
            return False, "写盘失败：%s" % e, int((time.time() - t0) * 1000)
        self._trim_silence(out)
        t_all = time.time() - t0
        self.last_phase = {"infer_ms": int(t_infer * 1000), "write_ms": int((t_all - t_infer) * 1000),
                           "threads": self.torch.get_num_threads()}
        return True, "", int(t_all * 1000)


def serve(a):
    """常驻 worker：stdin 一行一个 JSON 请求，stdout 一行一个 JSON 结果。"""
    # 管道显式 UTF-8：中文 Windows 默认 cp936，路径里有中文时 JSON 会乱码/崩。
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    try:
        eng = Engine(a.model_dir, a.model, a.device, a.repo, a.voice)
    except Exception as e:
        log("worker 启动失败：%s" % e)
        return EXIT_NO_ENV
    sys.stdout.write(json.dumps({"ready": True, "device": eng.device, "loadMs": eng.load_ms,
                                 "threads": eng.torch.get_num_threads(),
                                 "omp": os.environ.get("OMP_NUM_THREADS", "")}) + "\n")
    sys.stdout.flush()
    pin_note = pin_to_performance_cores()
    log("worker 就绪（device=%s，加载 %dms，torch 线程 %d，OMP=%r）；钉核：%s"
        % (eng.device, eng.load_ms, eng.torch.get_num_threads(), os.environ.get("OMP_NUM_THREADS", ""), pin_note))
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            sys.stdout.write(json.dumps({"ok": False, "error": "请求不是合法 JSON"}) + "\n")
            sys.stdout.flush()
            continue
        src, out, pitch = req.get("input"), req.get("output"), req.get("pitch", 0)
        if not src or not out:
            sys.stdout.write(json.dumps({"ok": False, "error": "缺 input/output"}) + "\n")
            sys.stdout.flush()
            continue
        ok, err, ms = eng.convert(src, out, pitch, req.get("protect", 0.28))
        if ok:
            sys.stdout.write(json.dumps({"ok": True, "ms": ms, "device": eng.device,
                                         "phase": getattr(eng, "last_phase", {})}) + "\n")
        else:
            log("转换失败：%s" % err)
            sys.stdout.write(json.dumps({"ok": False, "error": err, "ms": ms, "device": eng.device}) + "\n")
        sys.stdout.flush()
    log("stdin 关闭，worker 退出")
    return EXIT_OK


def main():
    ap = argparse.ArgumentParser(description="RVC voice conversion (custom voice model)")
    ap.add_argument("--input", help="源 wav（系统语音合成的）")
    ap.add_argument("--output", help="输出 wav")
    ap.add_argument("--serve", action="store_true", help="常驻 worker 模式（stdin/stdout JSON 行协议）")
    ap.add_argument("--model-dir", default="Models/voices/voicepack", help="模型包目录")
    ap.add_argument("--voice", default="voicepack", help="声音名（只用于日志与索引匹配）")
    ap.add_argument("--model", default="", help="显式指定 .pth")
    ap.add_argument("--index", default="", help="显式指定 .index")
    ap.add_argument("--device", default="cuda", help="cuda / cpu（worker 默认由调用方给 cpu）")
    ap.add_argument("--pitch", default="0", help="变调（半音），0 = 不变")
    ap.add_argument("--protect", default="0.28", help="音色保护 0~0.5：越小越贴目标音色，越大越保留源声（翻唱调 0.1~0.2 更贴自定义音色）")
    ap.add_argument("--repo", default="", help="显式指定 RVC 仓库根目录")
    a = ap.parse_args()

    if a.serve:
        return serve(a)

    if not a.input or not a.output:
        log("单次模式必须给 --input 与 --output")
        return EXIT_BAD_ARGS
    if not os.path.isfile(a.input):
        log("源音频不存在：%s" % a.input)
        return EXIT_BAD_ARGS

    try:
        import torch  # noqa: F401
    except Exception as e:
        log("本机 Python 没有 torch（%s）。RVC 需要 torch，没装就先用系统语音：pip install torch" % e)
        return EXIT_NO_ENV

    dev = a.device if a.device in ("cuda", "cpu") else "cuda"
    if dev == "cuda":
        try:
            import torch
            if not torch.cuda.is_available():
                log("没有可用的 CUDA，改用 CPU")
                dev = "cpu"
            else:
                # 显存不够就别上 CUDA：8G 卡被 Ollama 常驻占着，RVC 再抢会 OOM。
                # 注意这里只决定「要不要试 CUDA」，真失败还有下面的 CPU 重试。
                free, _ = torch.cuda.mem_get_info()
                if free < 1.0 * (1024 ** 3):
                    log("显存只剩 %.1fGB（<1.0GB），改走 CPU" % (free / 1024.0 ** 3))
                    dev = "cpu"
        except Exception:
            dev = "cpu"

    t0 = time.time()
    try:
        eng = Engine(a.model_dir, a.model, dev, a.repo, a.voice)
    except Exception as e:
        log("加载失败：%s" % e)
        return EXIT_NO_ENV
    log("仓库：%s" % eng.repo)
    log("权重：%s" % os.path.basename(eng.pth))
    log("索引：%s" % (os.path.basename(eng.index_path) if eng.index_path else "（无）"))
    log("加载完成 %dms（device=%s）；钉核：%s" % (eng.load_ms, eng.device, pin_to_performance_cores()))

    ok, err, ms = eng.convert(a.input, a.output, a.pitch, float(a.protect or 0.28))
    if not ok and eng.device == "cuda":
        # CUDA 推理崩了（sdp / OOM）→ 自动用 CPU 重试一次，绝不空手回退 SAPI。
        log("CUDA 推理失败（%s），回退 CPU 重试一次" % str(err)[:160])
        try:
            eng._load("cpu")
            ok, err, ms = eng.convert(a.input, a.output, a.pitch, float(a.protect or 0.28))
        except Exception as e:
            ok, err = False, "CPU 重试也失败：%s" % e
    if not ok:
        log("RVC 最终失败：%s" % str(err)[:200])
        return EXIT_FAIL
    log("完成 → %s（%s，%dms）" % (a.output, eng.device, ms))
    return EXIT_OK


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as e:
        sys.stderr.write("[rvc] 未预期的错误：%s\n" % e)
        sys.exit(EXIT_FAIL)
