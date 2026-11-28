#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把图片缩到最长边 1024（本地小模型读大图很慢），输出 JPEG。用法：python image_shrink.py 输入 输出"""
import sys
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
im = Image.open(src)
im = im.convert("RGB")
w, h = im.size
m = max(w, h)
if m > 1024:
    r = 1024.0 / m
    im = im.resize((int(w * r), int(h * r)), Image.LANCZOS)
im.save(dst, "JPEG", quality=82)
print("ok")
