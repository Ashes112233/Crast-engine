# -*- coding: utf-8 -*-
"""把 QQ 登录链接编码成二维码 PNG，输出纯 base64（无换行）到 stdout。

为什么需要它（2026-11-05 修）：
  NapCat 给的 qrcodeurl 是 https://txz.qq.com/p?k=... —— 它是**二维码里编码的内容**，
  实际访问会 302 跳到 im.qq.com/mobileqq/，根本不是图片。
  旧代码直接把它塞进 <img src="...">，使用者打开 Logs/qq-login-qr.html 只看到碎图，
  于是永远完成不了那「唯一一次扫码」→ 本机始终没有 AI 小号的登录态 → QQ 从第一天起就挂不上。

这里只在本机把链接画成二维码，登录令牌不外传给任何第三方服务。
依赖：qrcode + Pillow（缺了就 exit 2，调用方会退回外链二维码服务）。
"""
import base64
import io
import sys


def main() -> int:
    if len(sys.argv) < 2 or not sys.argv[1]:
        return 2
    url = sys.argv[1]
    try:
        import qrcode  # type: ignore
    except Exception:
        return 2
    try:
        img = qrcode.make(url, box_size=8, border=2)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        sys.stdout.write(base64.b64encode(buf.getvalue()).decode("ascii"))
        return 0
    except Exception:
        return 2


if __name__ == "__main__":
    sys.exit(main())
