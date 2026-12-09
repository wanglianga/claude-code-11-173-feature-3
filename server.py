"""住宅区域交接台静态发布服务器（173-3 远程检查视图）。

- 直接托管 dist/ 发布目录：/index.html 为 E17 远程封闭检查视图（检查人主操作页），
  /foreman.html 为工长工作台，/inspect.html 为检查视图别名；附件数据 /first.json、
  /corner.json 与题面 fixture 中文件逐字节一致。
- 纯前端状态机 + Canvas 2D 证据预览，无后端写入、无数据库、不接真实门锁。
- 保留附件 lab.py 的演练能力：按 dist/lab.json 的 delay_ms / headers 配置注入链路
  延迟与响应头（本题 lab.json 为空配置，附件即时返回，便于可重复核验）。
- 所有响应带 Cache-Control: no-store，保证 Chromium 验证可复现。
"""
import argparse
import json
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent


def build_handler(root: Path, manifest: dict):
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *a):
            super().__init__(*a, directory=str(root))

        def log_message(self, fmt, *a):
            pass  # 验证脚本在浏览器侧统计请求与字节，避免服务端日志干扰

        def guess_type(self, path):
            mime = super().guess_type(path)
            if mime.startswith("text/") or mime == "application/json":
                return mime + "; charset=utf-8"
            return mime

        def do_GET(self):
            path = self.path.split("?")[0]
            delay = manifest.get("delay_ms", {}).get(path, 0)
            if delay:
                time.sleep(delay / 1000)
            try:
                super().do_GET()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            for name, value in manifest.get("headers", {}).get(self.path.split("?")[0], {}).items():
                self.send_header(name, value)
            super().end_headers()

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("site", nargs="?", default=str(HERE / "dist"))
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()
    root = Path(args.site).resolve()
    manifest = json.loads((root / "lab.json").read_text(encoding="utf-8"))
    server = ThreadingHTTPServer(("0.0.0.0", args.port), build_handler(root, manifest))
    print(f"交接台发布于 http://127.0.0.1:{args.port} （远程检查视图 /index.html；工长工作台 /foreman.html；检查视图别名 /inspect.html）", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    main()
