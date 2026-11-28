#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
audio_probe.py —— 探一次这台机器的录音能力，JSON 输出到 stdout。

区分三样东西（使用者的规矩不一样）：
  microphones  麦克风，采的是房间里使用者说话的声音 → 私密，要使用者点头
  loopbacks   内录设备（立体声混音之类），采的是系统播出去的声音 → 不用请示
  wasapiLoopback  能不能用 WASAPI 回环抓播放流（不依赖「立体声混音」这个开关）

用法：python audio_probe.py
"""
import json
import sys


def main():
    res = {"ok": False, "microphones": [], "loopbacks": [], "wasapiLoopback": False, "error": None}
    try:
        import sounddevice as sd
    except Exception as e:
        res["error"] = "sounddevice 没装：%s" % e
        print(json.dumps(res, ensure_ascii=False))
        return

    loop_re = r"stereo\s*mix|立体声混音|混音|what u hear|loopback|wave extensible|virtual audio"
    import re

    seen = set()
    try:
        for i, d in enumerate(sd.query_devices()):
            if d.get("max_input_channels", 0) <= 0:
                continue
            name = str(d.get("name", "")).strip()
            # 同一个物理设备会在 MME / DirectSound / WASAPI / WDM-KS 各出现一次，
            # 不去重会列出 18 个「麦克风」，看着像有 18 个麦克风似的
            if name in seen:
                continue
            seen.add(name)
            if re.search(loop_re, name, re.I):
                res["loopbacks"].append({"index": i, "name": name})
            else:
                res["microphones"].append({"index": i, "name": name})
    except Exception as e:
        res["error"] = "枚举设备失败：%s" % e

    # WASAPI 回环：不同 PortAudio 构建差别很大，有的版本 WasapiSettings 根本没有 loopback 参数
    try:
        import inspect
        sig = inspect.signature(sd.WasapiSettings.__init__)
        res["wasapiLoopback"] = "loopback" in sig.parameters
    except Exception:
        res["wasapiLoopback"] = False

    res["ok"] = True
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
