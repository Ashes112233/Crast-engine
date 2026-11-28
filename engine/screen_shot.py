#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""screen_shot.py —— 截屏（capture.mjs 的第二路兜底）。

用法：python screen_shot.py 输出.jpg
用 Pillow 的 ImageGrab 抓整块虚拟桌面；all_screens=True 时把多块屏拼起来。
"""
import os
import sys


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "screen.jpg"
    try:
        from PIL import ImageGrab
    except Exception as e:
        print("[screen] 没有 Pillow：%s" % e, file=sys.stderr)
        sys.exit(2)
    try:
        img = ImageGrab.grab(all_screens=True)
        img = img.convert("RGB")
        d = os.path.dirname(os.path.abspath(out))
        if d and not os.path.isdir(d):
            os.makedirs(d, exist_ok=True)
        img.save(out, "JPEG", quality=85)
        print(out)
    except Exception as e:
        print("[screen] 截屏失败：%s" % e, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
