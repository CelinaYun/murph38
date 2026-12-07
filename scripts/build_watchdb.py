#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把 src/power-reserve.js 与 data/watch-db.json 内联进单文件 HTML。

页面里保留一对标记：
    /*__PR_BEGIN__*/ ... 内容 ... /*__PR_END__*/
每次运行会把两者之间的内容整体替换为「算法模块 + 数据库」。

用法：
    python scripts/build_watchdb.py
"""
import io
import json
import os
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HTML = os.path.join(BASE, "hamilton-murph-38-blue-steel.html")
MODULE = os.path.join(BASE, "src", "power-reserve.js")
DB = os.path.join(BASE, "data", "watch-db.json")

BEGIN = "/*__PR_BEGIN__*/"
END = "/*__PR_END__*/"


def main():
    html = io.open(HTML, encoding="utf-8").read()
    begin = html.find(BEGIN)
    end = html.find(END)
    if begin < 0 or end < 0 or end < begin:
        print("未找到内联标记，放弃", file=sys.stderr)
        return 1

    module_src = io.open(MODULE, encoding="utf-8").read().strip()
    db = json.loads(io.open(DB, encoding="utf-8").read())

    # 校验数据库基本结构，避免把坏数据打进页面
    for b in db.get("brands", []):
        assert b.get("brand"), "brand 缺失"
        for m in b.get("models", []):
            assert m.get("model") is not None, "model 缺失"
            if m.get("hasMainspring", True):
                assert isinstance(m.get("tFullHours"), (int, float)) and m["tFullHours"] > 0, \
                    f"{b['brand']} {m['model']} 的 tFullHours 非法"

    db_json = json.dumps(db, ensure_ascii=False, separators=(",", ":"))
    payload = (
        "\n/* ==== 内联：power-reserve.js（构建注入，勿手改） ==== */\n"
        + module_src
        + "\n/* ==== 内联：watch-db.json（构建注入，勿手改） ==== */\n"
        + "window.WATCH_DB_JSON = " + db_json + ";\n"
    )

    new_html = html[: begin + len(BEGIN)] + payload + html[end:]
    io.open(HTML, "w", encoding="utf-8", newline="").write(new_html)

    print(f"内联完成：模块 {len(module_src)/1024:.1f} KB，"
          f"数据库 {len(db_json)/1024:.1f} KB（{sum(len(b.get('models', [])) for b in db['brands'])} 个型号 / "
          f"{len(db.get('calibers', []))} 个机芯）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
